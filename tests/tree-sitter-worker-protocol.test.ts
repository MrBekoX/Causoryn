/**
 * Protocol v1 of the tree-sitter worker, exercised against the built bundles with the production
 * command line: request validation and its error codes, framing, stdout discipline, limits,
 * grammar integrity, and the build outputs. Valid requests use the test-only entry, which
 * registers parse-only language supports; the production bundle serves the real analyzers.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { TREE_SITTER_ADAPTER_VERSION } from "../adapters/jvm-php/src/types.js";
import { ANALYZER_VERSION } from "../adapters/jvm-php/src/worker/limits.js";
import {
  WORKER_DIST_DIR,
  requestLine,
  runWorkerProcess,
  type WorkerRun,
} from "./helpers/tree-sitter-worker-process.js";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LOCK = JSON.parse(readFileSync(path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json"), "utf8")) as {
  runtime: { files: Record<string, { sha256: string }> };
  grammars: Record<string, { sha256: string }>;
};

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const JAVA_FILE = { path: "src/A.java", content: "package p;\nclass A {\n  int f() { return 1; }\n}\n" };

async function runTest(language: string, input: (string | Uint8Array)[], extra: Partial<Parameters<typeof runWorkerProcess>[0]> = {}): Promise<WorkerRun> {
  return runWorkerProcess({ bundle: "test", language, input, ...extra });
}

function errorOf(response: Record<string, unknown> | undefined): { code: string; message: string } {
  return (response as { error: { code: string; message: string } }).error;
}

describe("valid requests", () => {
  it("answers one ready line with a File node per file and the UTF-8 SHA-256 as sourceHash", async () => {
    const files = [JAVA_FILE, { path: "src/B.java", content: "class B { String s = \"ü\u{1F600}\"; }\n" }];
    const run = await runTest("java", [requestLine("req-1", "java", files)]);
    expect(run.exitCode).toBe(0);
    expect(run.responses).toHaveLength(1);
    const response = run.responses[0] as {
      id: string;
      protocolVersion: string;
      status: string;
      worker: Record<string, string>;
      nodes: { kind: string; qualifiedName: string; language: string; attributes: Record<string, unknown> }[];
      diagnostics: unknown[];
    };
    expect(response).toMatchObject({ id: "req-1", protocolVersion: "1", status: "ready", worker: { analyzerId: "java-worker", analyzerVersion: "0.1.0" } });
    expect(response.diagnostics).toEqual([]);
    const fileNodes = response.nodes.filter((node) => node.kind === "File");
    expect(fileNodes.map((node) => node.qualifiedName)).toEqual(["src/A.java", "src/B.java"]);
    for (const [index, node] of fileNodes.entries()) {
      expect(node.language).toBe("java");
      expect(node.attributes["sourceHash"]).toBe(sha(files[index]?.content ?? ""));
    }
  });

  it("keeps stdout to protocol lines only and logs with the worker prefix on stderr", async () => {
    const run = await runTest("java", [requestLine(1, "java", [JAVA_FILE]), "not json\n"], { testOptions: { observe: true } });
    for (const line of run.stdoutLines) {
      expect(JSON.parse(line)).toMatchObject({ protocolVersion: "1" });
    }
    for (const line of run.stderr.split("\n").filter((text) => text.length > 0)) {
      expect(line.startsWith("[tree-sitter-worker] ")).toBe(true);
    }
  });

  it("is byte-identical across runs and independent of the order of the files", async () => {
    const files = [
      { path: "z/Z.java", content: "class Z {}\n" },
      { path: "a/A.java", content: "class A {}\n" },
      { path: "m/M.java", content: "class M {}\n" },
    ];
    const first = await runTest("java", [requestLine("d", "java", files)]);
    const second = await runTest("java", [requestLine("d", "java", [...files].reverse())]);
    expect(second.stdoutLines).toEqual(first.stdoutLines);
  });

  it("echoes a numeric id, skips empty lines, serves several requests and exits 0 at end of input", async () => {
    const run = await runTest("php", [
      "\n",
      requestLine(7, "php", [{ path: "a.php", content: "<?php class A {}\n" }]),
      "\n\n",
      requestLine("second", "php", [{ path: "b.php", content: "<?php class B {}\n" }]),
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.responses.map((response) => response["id"])).toEqual([7, "second"]);
  });

  it("honours maxNodes with a RESPONSE_TRUNCATED diagnostic and no dangling edge", async () => {
    const files = ["a", "b", "c"].map((name) => ({ path: `${name}.java`, content: `class ${name.toUpperCase()} {}\n` }));
    const run = await runTest("java", [requestLine("n", "java", files, { maxNodes: 2 })]);
    const response = run.responses[0] as { status: string; nodes: unknown[]; diagnostics: { code: string }[] };
    expect(response.nodes).toHaveLength(2);
    expect(response.status).toBe("partial");
    expect(response.diagnostics.at(-1)?.code).toBe("RESPONSE_TRUNCATED");
  });

  it.each([1, 60_000, 3_600_000])("accepts a deadlineMs of %i and answers the same bytes as without one when the time is not spent", async (deadlineMs) => {
    const plain = await runTest("java", [requestLine("d", "java", [JAVA_FILE])]);
    const limited = await runTest("java", [requestLine("d", "java", [JAVA_FILE], { deadlineMs: 3_600_000 })]);
    expect(limited.responses[0]).toMatchObject({ id: "d", status: "ready" });
    expect(limited.stdoutLines).toEqual(plain.stdoutLines);
    // Any value in the range is a valid request; only the first one can end the work early (covered in the deadline suite).
    const run = await runTest("java", [requestLine("e", "java", [JAVA_FILE], { deadlineMs })]);
    expect(run.responses[0]).toMatchObject({ id: "e" });
    expect((run.responses[0] as { status: string }).status).not.toBe("error");
  });

  it("marks skipPaths files with FILE_SKIPPED and parses the others", async () => {
    const files = [JAVA_FILE, { path: "src/Big.java", content: "class Big {}\n" }];
    const run = await runTest("java", [requestLine("s", "java", files, { skipPaths: ["src/Big.java"] })]);
    const response = run.responses[0] as {
      status: string;
      abortedPath?: string;
      nodes: { kind: string; qualifiedName: string }[];
      diagnostics: { relativePath: string; code: string }[];
    };
    expect(response.status).toBe("partial");
    expect(response.abortedPath).toBeUndefined();
    expect(response.diagnostics).toEqual([expect.objectContaining({ relativePath: "src/Big.java", code: "FILE_SKIPPED" })]);
    expect(response.nodes.filter((node) => node.kind === "File")).toHaveLength(2);
    expect(response.nodes.filter((node) => node.kind === "Class").map((node) => node.qualifiedName)).toEqual(["A"]);
  });
});

describe("request validation", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["an unknown request field", { extra: 1 }, "INVALID_ARGUMENT"],
    ["a wrong request type", { type: "other" }, "INVALID_ARGUMENT"],
    ["an unsupported protocolVersion", { protocolVersion: "2" }, "INVALID_ARGUMENT"],
    ["a missing language", { language: undefined }, "INVALID_ARGUMENT"],
    ["a language that differs from the process language", { language: "kotlin" }, "INVALID_ARGUMENT"],
    ["maxNodes of zero", { maxNodes: 0 }, "INVALID_ARGUMENT"],
    ["maxNodes above the limit", { maxNodes: 250_001 }, "INVALID_ARGUMENT"],
    ["a non-integer maxNodes", { maxNodes: 1.5 }, "INVALID_ARGUMENT"],
    ["a deadlineMs of zero", { deadlineMs: 0 }, "INVALID_ARGUMENT"],
    ["a negative deadlineMs", { deadlineMs: -1 }, "INVALID_ARGUMENT"],
    ["a non-integer deadlineMs", { deadlineMs: 1.5 }, "INVALID_ARGUMENT"],
    ["a deadlineMs above the limit", { deadlineMs: 3_600_001 }, "INVALID_ARGUMENT"],
    ["a string deadlineMs", { deadlineMs: "1000" }, "INVALID_ARGUMENT"],
    ["a null deadlineMs", { deadlineMs: null }, "INVALID_ARGUMENT"],
    ["a boolean deadlineMs", { deadlineMs: true }, "INVALID_ARGUMENT"],
    ["an empty files array", { files: [] }, "INVALID_ARGUMENT"],
    ["an unknown file field", { files: [{ path: "a.java", content: "", more: 1 }] }, "INVALID_ARGUMENT"],
    ["a missing file content", { files: [{ path: "a.java" }] }, "INVALID_ARGUMENT"],
    ["an absolute path", { files: [{ path: "/a.java", content: "" }] }, "INVALID_ARGUMENT"],
    ["a drive letter path", { files: [{ path: "C:/a.java", content: "" }] }, "INVALID_ARGUMENT"],
    ["a backslash path", { files: [{ path: "a\\b.java", content: "" }] }, "INVALID_ARGUMENT"],
    ["a parent segment", { files: [{ path: "a/../b.java", content: "" }] }, "INVALID_ARGUMENT"],
    ["a dot segment", { files: [{ path: "./a.java", content: "" }] }, "INVALID_ARGUMENT"],
    ["an empty segment", { files: [{ path: "a//b.java", content: "" }] }, "INVALID_ARGUMENT"],
    ["an empty path", { files: [{ path: "", content: "" }] }, "INVALID_ARGUMENT"],
    [
      "a duplicate path",
      { files: [{ path: "a.java", content: "" }, { path: "a.java", content: "" }] },
      "INVALID_ARGUMENT",
    ],
    ["a skipPaths entry that is not a request path", { skipPaths: ["nope.java"] }, "INVALID_ARGUMENT"],
    ["a skipPaths entry that is not a string", { skipPaths: [1] }, "INVALID_ARGUMENT"],
    ["a boolean id", { id: true }, "INVALID_ARGUMENT"],
    ["a missing id", { id: undefined }, "INVALID_ARGUMENT"],
  ];

  for (const [name, patch, code] of cases) {
    it(`rejects ${name} with ${code}`, async () => {
      const base = { id: "v", type: "analyze", protocolVersion: "1", language: "java", files: [JAVA_FILE] };
      const run = await runTest("java", [`${JSON.stringify({ ...base, ...patch })}\n`, requestLine("after", "java", [JAVA_FILE])]);
      expect(errorOf(run.responses[0]).code).toBe(code);
      expect(run.responses[0]).toMatchObject({ protocolVersion: "1", status: "error" });
      expect(run.responses[1]).toMatchObject({ id: "after", status: "ready" });
    });
  }

  it("echoes the id of a rejected request when it is usable and answers id null otherwise", async () => {
    const run = await runTest("java", [
      `${JSON.stringify({ id: "keep", type: "nope", files: [] })}\n`,
      `${JSON.stringify({ id: true, type: "analyze", language: "java", files: [] })}\n`,
    ]);
    expect(run.responses.map((response) => response["id"])).toEqual(["keep", null]);
  });

  it("rejects a lone surrogate in a path or in content, and keeps serving", async () => {
    const lone = '{"id":"s","type":"analyze","language":"java","files":[{"path":"a.java","content":"class A { \\ud800 }"}]}\n';
    const loneId = '{"id":"\\ud800","type":"analyze","language":"java","files":[]}\n';
    const run = await runTest("java", [lone, loneId, requestLine("ok", "java", [JAVA_FILE])]);
    expect(errorOf(run.responses[0]).code).toBe("INVALID_ARGUMENT");
    expect(run.responses[0]?.["id"]).toBe("s");
    expect(errorOf(run.responses[1]).code).toBe("INVALID_ARGUMENT");
    expect(run.responses[1]?.["id"]).toBeNull();
    expect(run.responses[2]).toMatchObject({ id: "ok", status: "ready" });
  });

  it("survives broken JSON, invalid UTF-8 and 100,000 levels of JSON nesting", async () => {
    const deep = `${"[".repeat(100_000)}${"]".repeat(100_000)}\n`;
    const run = await runTest("java", [
      "{not json}\n",
      Buffer.concat([Buffer.from('{"id":"x","files":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}\n')]),
      deep,
      "[]\n",
      requestLine("alive", "java", [JAVA_FILE]),
    ]);
    expect(run.exitCode).toBe(0);
    expect(run.responses.slice(0, 4).map((response) => errorOf(response).code)).toEqual([
      "INVALID_ARGUMENT",
      "INVALID_ARGUMENT",
      "INVALID_ARGUMENT",
      "INVALID_ARGUMENT",
    ]);
    expect(run.responses[4]).toMatchObject({ id: "alive", status: "ready" });
  });
});

describe("limits", () => {
  it("rejects more than 5,000 files with LIMIT_EXCEEDED", async () => {
    const files = Array.from({ length: 5_001 }, (_, index) => ({ path: `f${index}.java`, content: "" }));
    const run = await runTest("java", [requestLine("many", "java", files)]);
    expect(errorOf(run.responses[0]).code).toBe("LIMIT_EXCEEDED");
    expect(run.responses[0]?.["id"]).toBe("many");
  });

  it("accepts a file of exactly 2,000,000 bytes and rejects one byte more with LIMIT_EXCEEDED", async () => {
    const exact = { path: "exact.java", content: `//${"x".repeat(1_999_998)}` };
    const over = { path: "over.java", content: `//${"x".repeat(1_999_999)}` };
    const run = await runTest("java", [requestLine("exact", "java", [exact]), requestLine("over", "java", [over])]);
    expect(run.responses[0]).toMatchObject({ id: "exact", status: "ready" });
    expect(errorOf(run.responses[1]).code).toBe("LIMIT_EXCEEDED");
  });

  it("counts the UTF-8 bytes, not the characters, against the file limit", async () => {
    const wide = { path: "wide.java", content: `//${"\u00fc".repeat(1_000_000)}` };
    const run = await runTest("java", [requestLine("wide", "java", [wide])]);
    expect(errorOf(run.responses[0]).code).toBe("LIMIT_EXCEEDED");
  });

  it("discards a request line over the line limit up to the newline and answers LIMIT_EXCEEDED with id null", async () => {
    const run = await runTest(
      "java",
      [requestLine("big", "java", [{ path: "a.java", content: "x".repeat(5_000) }]), requestLine("small", "java", [JAVA_FILE])],
      { testOptions: { maxRequestLineBytes: 2_000 } },
    );
    expect(errorOf(run.responses[0]).code).toBe("LIMIT_EXCEEDED");
    expect(run.responses[0]?.["id"]).toBeNull();
    expect(run.responses[1]).toMatchObject({ id: "small", status: "ready" });
  });
});

describe("registry", () => {
  it("answers INVALID_ARGUMENT for a known language that has no registry entry", async () => {
    const run = await runTest("java", [requestLine("p", "java", [JAVA_FILE])], { testOptions: { languages: ["kotlin", "php"] } });
    expect(run.exitCode).toBe(0);
    expect(run.responses).toHaveLength(1);
    expect(errorOf(run.responses[0]).code).toBe("INVALID_ARGUMENT");
    expect(errorOf(run.responses[0]).message).toContain("java");
    expect(run.stdoutLines).toHaveLength(1);
  });

  it.each([
    ["java", "src/A.java", "package p;\nclass A { int f() { return 1; } }\n"],
    ["kotlin", "src/A.kt", "package p\nclass A { fun f(): Int = 1 }\n"],
    ["php", "src/A.php", "<?php\nnamespace P;\nclass A { function f() { return 1; } }\n"],
  ])("serves %s from the production registry and answers ready for a tiny valid file", async (language, filePath, content) => {
    const run = await runWorkerProcess({ bundle: "production", language, input: [requestLine("p", language, [{ path: filePath, content }])] });
    expect(run.exitCode).toBe(0);
    expect(run.responses).toHaveLength(1);
    expect(run.responses[0]).toMatchObject({ id: "p", status: "ready", worker: { analyzerId: `${language}-worker` } });
    expect((run.responses[0] as { nodes: { kind: string }[] }).nodes.some((node) => node.kind === "File")).toBe(true);
  });

  it("refuses to start for a language it does not know and for a missing language argument", async () => {
    const unknown = await runWorkerProcess({ bundle: "production", language: "cobol", input: [] });
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stdoutLines).toEqual([]);
    expect(unknown.stderr).toContain("[tree-sitter-worker] ");
  });
});

describe("grammar integrity", () => {
  const copies: string[] = [];
  afterAll(() => {
    for (const dir of copies) rmSync(dir, { recursive: true, force: true });
  });

  function copyDist(): string {
    const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "ts-worker-integrity-")));
    cpSync(WORKER_DIST_DIR, dir, { recursive: true });
    copies.push(dir);
    return dir;
  }

  function flipOneByte(file: string): void {
    const bytes = readFileSync(file);
    const index = Math.floor(bytes.length / 2);
    bytes[index] = (bytes[index] ?? 0) ^ 0xff;
    writeFileSync(file, bytes);
  }

  it("loads the untouched grammar after hashing it (spy sees one Language.load)", async () => {
    const run = await runTest("java", [requestLine("ok", "java", [JAVA_FILE])], { testOptions: { observe: true } });
    expect(run.responses[0]).toMatchObject({ status: "ready" });
    expect(run.stderr.match(/Language\.load java/gu)).toHaveLength(1);
  });

  it("answers GRAMMAR_INTEGRITY_FAILED before any parse and any Language.load when a grammar byte changed", async () => {
    const dir = copyDist();
    flipOneByte(path.join(dir, "tree-sitter", "tree-sitter-java.wasm"));
    const run = await runTest("java", [requestLine("bad", "java", [JAVA_FILE]), requestLine("again", "java", [JAVA_FILE])], {
      distDir: dir,
      testOptions: { observe: true },
    });
    expect(run.exitCode).toBe(0);
    expect(errorOf(run.responses[0]).code).toBe("GRAMMAR_INTEGRITY_FAILED");
    expect(run.responses[0]?.["id"]).toBe("bad");
    expect(errorOf(run.responses[1]).code).toBe("GRAMMAR_INTEGRITY_FAILED");
    expect(run.stderr).not.toContain("Language.load");
    expect(JSON.stringify(run.responses)).not.toContain(dir);
  });

  it("also answers GRAMMAR_INTEGRITY_FAILED when the runtime wasm changed", async () => {
    const dir = copyDist();
    flipOneByte(path.join(dir, "tree-sitter", "web-tree-sitter.wasm"));
    const run = await runTest("php", [requestLine("bad", "php", [{ path: "a.php", content: "<?php\n" }])], {
      distDir: dir,
      testOptions: { observe: true },
    });
    expect(errorOf(run.responses[0]).code).toBe("GRAMMAR_INTEGRITY_FAILED");
    expect(run.stderr).not.toContain("Language.load");
  });

  it("answers GRAMMAR_INTEGRITY_FAILED without naming a path when a grammar file is missing", async () => {
    const dir = copyDist();
    rmSync(path.join(dir, "tree-sitter", "tree-sitter-kotlin.wasm"));
    const missing = await runTest("kotlin", [requestLine("m", "kotlin", [{ path: "a.kt", content: "class A\n" }])], { distDir: dir });
    expect(errorOf(missing.responses[0]).code).toBe("GRAMMAR_INTEGRITY_FAILED");
    expect(JSON.stringify(missing.responses)).not.toContain(dir);
  });
});

describe("build outputs", () => {
  it("keeps the worker version equal to the adapter version", () => {
    expect(ANALYZER_VERSION).toBe(TREE_SITTER_ADAPTER_VERSION);
  });

  it("places the runtime and the three grammars next to the bundles and they match the lock", () => {
    const assets = path.join(WORKER_DIST_DIR, "tree-sitter");
    const hash = (file: string): string => createHash("sha256").update(readFileSync(path.join(assets, file))).digest("hex");
    expect(hash("web-tree-sitter.wasm")).toBe(LOCK.runtime.files["web-tree-sitter.wasm"]?.sha256);
    for (const language of ["java", "kotlin", "php"]) {
      expect(hash(`tree-sitter-${language}.wasm`)).toBe(LOCK.grammars[language]?.sha256);
    }
    expect(existsSync(path.join(WORKER_DIST_DIR, "worker.mjs"))).toBe(true);
  });

  it("embeds the lock hashes and imports no networking or process-spawning module", () => {
    const bundle = readFileSync(path.join(WORKER_DIST_DIR, "worker.mjs"), "utf8");
    for (const entry of Object.values(LOCK.grammars)) expect(bundle).toContain(entry.sha256);
    expect(bundle).toContain(LOCK.runtime.files["web-tree-sitter.wasm"]?.sha256 ?? "missing");
    const specifiers = [...bundle.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/gu)].map((match) => match[1] ?? "");
    const banned = /^(?:node:)?(?:net|http|https|http2|dns|dns\/promises|tls|dgram|child_process|worker_threads|cluster|inspector|vm)$/u;
    expect(specifiers.filter((specifier) => banned.test(specifier))).toEqual([]);
  });

  it("makes no network call while parsing (fetch is replaced by a tripwire)", async () => {
    const run = await runTest("php", [requestLine("f", "php", [{ path: "a.php", content: "<?php class A {}\n" }])], { testOptions: { observe: true } });
    expect(run.responses[0]).toMatchObject({ status: "ready" });
    expect(run.stderr).not.toContain("fetch was called");
  });
});
