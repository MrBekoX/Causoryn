import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DomainError, type TreeSitterLanguage } from "@causoryn/domain";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS,
  JAVA_WORKER_ADAPTER_ID,
  KOTLIN_WORKER_ADAPTER_ID,
  PHP_WORKER_ADAPTER_ID,
  TREE_SITTER_ADAPTER_VERSION,
  WORKER_UNAVAILABLE_CAPABILITIES,
  analyzeJavaWorkspace,
  analyzeKotlinWorkspace,
  analyzePhpWorkspace,
  createTreeSitterAdapters,
} from "../src/index.js";
import {
  ABORT_ONCE_STUB,
  ALWAYS_ABORT_STUB,
  CRASH_STUB,
  ERROR_STUB,
  HANG_STUB,
  READY_STUB,
  TIME_GUARD_STUB,
  makeTempDir,
  recordingSpawn,
  removeTempDirs,
  writeStubWorker,
} from "./helpers/stub-workers.js";

afterEach(() => {
  removeTempDirs();
  vi.restoreAllMocks();
});

const IDS: Record<TreeSitterLanguage, string> = {
  java: JAVA_WORKER_ADAPTER_ID,
  kotlin: KOTLIN_WORKER_ADAPTER_ID,
  php: PHP_WORKER_ADAPTER_ID,
};
const ANALYZE = { java: analyzeJavaWorkspace, kotlin: analyzeKotlinWorkspace, php: analyzePhpWorkspace } as const;
const EXTENSION = { java: "java", kotlin: "kt", php: "php" } as const;
const LANGUAGES: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function files(language: TreeSitterLanguage): { path: string; content: string }[] {
  return [
    { path: `src/B.${EXTENSION[language]}`, content: "class B {}\n" },
    { path: `src/A.${EXTENSION[language]}`, content: "class A {}\n" },
  ];
}

describe("the Java, Kotlin and PHP adapters: L0/L1 fallback", () => {
  for (const language of LANGUAGES) {
    it(`${language}: a missing worker bundle gives L0 File nodes, partial state, zero coverage and an explicit warning`, async () => {
      const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const missing = path.join(makeTempDir(), "missing-worker.mjs");
      const result = await ANALYZE[language]({
        workspaceId: "ws",
        files: files(language),
        options: { workerPath: missing },
      });
      expect(result.workerAvailable).toBe(false);
      expect(result.state).toBe("partial");
      expect(result.coverageRatio).toBe(0);
      expect(result.analyzerId).toBe(IDS[language]);
      expect(result.analyzerVersion).toBe(TREE_SITTER_ADAPTER_VERSION);
      expect(result.capabilities).toEqual(WORKER_UNAVAILABLE_CAPABILITIES);
      expect(result.edges).toEqual([]);
      expect(result.evidence).toEqual([]);
      expect(result.nodes.map((node) => node.relativePath)).toEqual([
        `src/A.${EXTENSION[language]}`,
        `src/B.${EXTENSION[language]}`,
      ]);
      for (const node of result.nodes) {
        expect(node.kind).toBe("File");
        expect(node.language).toBe(language);
        expect(node.qualifiedName).toBe(node.relativePath);
        expect(node.attributes).toEqual({ sourceHash: sha(node.relativePath?.includes("A.") ? "class A {}\n" : "class B {}\n") });
      }
      expect(result.warnings[0]).toMatch(/worker unavailable/);
      expect(result.warnings[0]).toMatch(/fell back to L0\/L1 file-level facts/);
      expect(stderr).toHaveBeenCalledTimes(1);
      expect(String(stderr.mock.calls[0]?.[0])).toContain(`[${language}-adapter]`);
    });
  }

  it("a protocol error response falls back and keeps the code and message in the warnings", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: files("java"),
      options: { workerPath: writeStubWorker(ERROR_STUB) },
    });
    expect(result.workerAvailable).toBe(false);
    expect(result.warnings[0]).toMatch(/rejected the request/);
    expect(result.warnings.join("\n")).toContain("worker error LIMIT_EXCEEDED: stub limit");
  });

  it("a crashing worker falls back and quotes its stderr", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await analyzeKotlinWorkspace({
      workspaceId: "ws",
      files: files("kotlin"),
      options: { workerPath: writeStubWorker(CRASH_STUB) },
    });
    expect(result.workerAvailable).toBe(false);
    expect(result.warnings.join("\n")).toContain("stub worker crashed");
  });

  it("control characters in the worker stderr and error message never reach the warnings", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const noisy = await analyzeKotlinWorkspace({
      workspaceId: "ws",
      files: files("kotlin"),
      options: {
        workerPath: writeStubWorker(String.raw`process.stderr.write("\u001b[31mred\u001b[0m\nline"); process.exit(1);`),
      },
    });
    const rejected = await analyzeKotlinWorkspace({
      workspaceId: "ws",
      files: files("kotlin"),
      options: {
        workerPath: writeStubWorker(
          String.raw`respond({ id: req.id, protocolVersion: "1", status: "error", error: { code: "ADAPTER_INTERNAL", message: "bad\u001b[2Jtext" } });`,
        ),
      },
    });
    for (const result of [noisy, rejected]) {
      expect(result.workerAvailable).toBe(false);
      const text = result.warnings.join(" ");
      expect([...text].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f)).toBe(false);
    }
    expect(noisy.warnings.join(" ")).toContain("red");
    expect(rejected.warnings.join(" ")).toContain("bad");
  });

  it("a hung worker is killed at the explicit request timeout and falls back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const started = Date.now();
    const result = await analyzePhpWorkspace({
      workspaceId: "ws",
      files: files("php"),
      options: { workerPath: writeStubWorker(HANG_STUB), requestTimeoutMs: 700 },
    });
    expect(result.workerAvailable).toBe(false);
    expect(result.warnings[0]).toMatch(/worker unavailable/);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("an assetsDir that is not next to the bundle makes the worker unavailable without starting it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = recordingSpawn();
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: files("java"),
      options: {
        workerPath: writeStubWorker(READY_STUB),
        assetsDir: path.join(makeTempDir(), "tree-sitter"),
        spawnProcess: recorder.spawnProcess,
      },
    });
    expect(result.workerAvailable).toBe(false);
    expect(recorder.calls).toHaveLength(0);
    expect(result.warnings.join("\n")).toMatch(/next to the worker bundle/);
  });
});

describe("the Java, Kotlin and PHP adapters: a healthy worker", () => {
  it("maps the response, sends files sorted by path and echoes no input order", async () => {
    const workerPath = writeStubWorker(`
respond({
  id: req.id, protocolVersion: "1", status: "ready",
  worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
  capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub-routes", frameworkLinkers: false },
  coverageRatio: 1, unsupportedConstructs: ["reflection"],
  warnings: req.files.map((file) => "saw " + file.path), diagnostics: [],
  nodes: fileNodes(req), edges: [], evidence: [],
});`);
    const shuffled = files("java");
    const result = await analyzeJavaWorkspace({ workspaceId: "ws", files: shuffled, options: { workerPath } });
    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("ready");
    expect(result.coverageRatio).toBe(1);
    expect(result.capabilities.routeDetection).toBe("stub-routes");
    expect(result.unsupportedConstructs).toEqual(["reflection"]);
    expect(result.warnings).toEqual(["saw src/A.java", "saw src/B.java"]);
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual(["src/A.java", "src/B.java"]);
    expect(result.analyzerId).toBe("java-worker");
  });

  it("restarts after an abort with the aborted file in skipPaths and reports it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = recordingSpawn();
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: [...files("java"), { path: "src/Huge.java", content: "class Huge {}\n" }],
      options: { workerPath: writeStubWorker(ABORT_ONCE_STUB), spawnProcess: recorder.spawnProcess },
    });
    expect(recorder.calls).toHaveLength(2);
    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("partial");
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["FILE_SKIPPED"]);
    expect(result.warnings.join("\n")).toContain("src/Huge.java");
    expect(result.nodes.map((node) => node.qualifiedName)).toContain("src/Huge.java");
  });

  it("sends the request deadline (the request time minus the reserve) and does not restart for a time guard", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = recordingSpawn();
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: files("java"),
      options: { workerPath: writeStubWorker(TIME_GUARD_STUB), spawnProcess: recorder.spawnProcess, requestTimeoutMs: 12_000 },
    });
    expect(recorder.calls).toHaveLength(1);
    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("partial");
    expect(result.warnings).toContain("deadlineMs 7000");
    expect(result.warnings.join("\n")).not.toMatch(/re-sent|restart/u);
    expect(result.diagnostics).toEqual([
      { relativePath: "src/A.java", code: "PARSE_TIME_EXCEEDED", message: "stub time budget", line: 0 },
      { relativePath: "src/B.java", code: "REQUEST_DEADLINE_EXCEEDED", message: "stub deadline", line: 0 },
    ]);
    expect(result.nodes.map((node) => node.qualifiedName)).toEqual(["src/A.java", "src/B.java"]);
  });

  it("derives the request deadline from the size-scaled request time when no timeout is configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await analyzeKotlinWorkspace({
      workspaceId: "ws",
      files: files("kotlin"),
      options: { workerPath: writeStubWorker(TIME_GUARD_STUB) },
    });
    expect(result.warnings).toContain("deadlineMs 24000");
  });

  it("gives up after 3 restarts and returns the partial result", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const recorder = recordingSpawn();
    const many = Array.from({ length: 6 }, (_, index) => ({ path: `src/F${String(index)}.java`, content: "class F {}\n" }));
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: many,
      options: { workerPath: writeStubWorker(ALWAYS_ABORT_STUB), spawnProcess: recorder.spawnProcess },
    });
    expect(recorder.calls).toHaveLength(4);
    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("partial");
    expect(result.warnings.join("\n")).toMatch(/restart limit/);
  });
});

describe("the Java, Kotlin and PHP adapters: input validation", () => {
  const run = (path: string, workspaceId = "ws"): Promise<unknown> =>
    analyzeJavaWorkspace({ workspaceId, files: [{ path, content: "class A {}" }] });

  it("rejects an empty workspace id", async () => {
    await expect(run("src/A.java", "  ")).rejects.toMatchObject({ code: "adapter/empty-workspace-id" });
  });

  it("rejects absolute paths, drive letters, empty or dot segments and escapes with DomainError", async () => {
    await expect(run("/etc/A.java")).rejects.toMatchObject({ code: "adapter/absolute-source-path" });
    await expect(run("C:/src/A.java")).rejects.toMatchObject({ code: "adapter/absolute-source-path" });
    await expect(run("src//A.java")).rejects.toMatchObject({ code: "adapter/invalid-source-path" });
    await expect(run("./src/A.java")).rejects.toMatchObject({ code: "adapter/invalid-source-path" });
    await expect(run("../A.java")).rejects.toMatchObject({ code: "adapter/source-path-escape" });
    await expect(run("src/../../A.java")).rejects.toBeInstanceOf(DomainError);
  });

  it("rejects the same path twice, also when only the separator differs", async () => {
    await expect(
      analyzeJavaWorkspace({
        workspaceId: "ws",
        files: [
          { path: "src/A.java", content: "a" },
          { path: "src\\A.java", content: "b" },
        ],
      }),
    ).rejects.toMatchObject({ code: "adapter/duplicate-source-path" });
  });
});

describe("createTreeSitterAdapters", () => {
  it("creates one port per language with the shared defaults", () => {
    const adapters = createTreeSitterAdapters();
    expect(Object.keys(adapters).sort()).toEqual(["java", "kotlin", "php"]);
    for (const language of LANGUAGES) {
      const port = adapters[language];
      expect(port.language).toBe(language);
      expect(port.analyzerId).toBe(IDS[language]);
      expect(port.version).toBe(TREE_SITTER_ADAPTER_VERSION);
      expect(port.defaultRequestTimeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS);
      expect(port.defaultResponseMaxChars).toBe(DEFAULT_RESPONSE_MAX_CHARS);
    }
  });

  it("analyzes through the port", async () => {
    const result = await createTreeSitterAdapters().php.analyzeWorkspace({
      workspaceId: "ws",
      files: files("php"),
      options: { workerPath: writeStubWorker(READY_STUB) },
    });
    expect(result.workerAvailable).toBe(true);
    expect(result.analyzerId).toBe("php-worker");
  });
});

describe("an oversized request line", () => {
  it("is reported with the worker's code and message, not as a protocol violation", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: files("java"),
      options: {
        workerPath: writeStubWorker(
          `respond({ id: null, protocolVersion: "1", status: "error", error: { code: "LIMIT_EXCEEDED", message: "the request line is longer than 64000000 bytes" } });`,
        ),
      },
    });
    expect(result.workerAvailable).toBe(false);
    expect(result.warnings[0]).toMatch(/rejected the request/);
    expect(result.warnings.join("\n")).toContain("worker error LIMIT_EXCEEDED: the request line is longer than 64000000 bytes");
    expect(result.warnings.join("\n")).not.toContain("violates the protocol");
    expect(result.warnings.join("\n")).not.toContain("id did not match");
  });
});
