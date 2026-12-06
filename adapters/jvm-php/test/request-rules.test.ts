import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeJavaWorkspace, analyzePhpWorkspace } from "../src/index.js";
import { MAX_FILE_CONTENT_BYTES as HOST_MAX_CONTENT_BYTES, MAX_PATH_BYTES as HOST_MAX_PATH_BYTES, fileRuleViolation } from "../src/request-rules.js";
import { MAX_FILE_CONTENT_BYTES as WORKER_MAX_CONTENT_BYTES } from "../src/worker/limits.js";
import { RequestError, validateRequest } from "../src/worker/validate.js";
import { makeTempDir, removeTempDirs, writeStubWorker } from "./helpers/stub-workers.js";

afterEach(() => {
  removeTempDirs();
  vi.restoreAllMocks();
});

/** Whether the worker accepts a request that holds exactly this file. */
function workerAccepts(filePath: string, content: string): boolean {
  try {
    validateRequest({ id: "x", type: "analyze", language: "java", files: [{ path: filePath, content }] }, "java", true);
    return true;
  } catch (error) {
    if (error instanceof RequestError) return false;
    throw error;
  }
}

const CASES: readonly { readonly name: string; readonly path: string; readonly content: string }[] = [
  { name: "plain path", path: "src/A.java", content: "class A {}" },
  { name: "unicode letters in the path", path: "src/Größe.java", content: "" },
  { name: "zero width space (Cf)", path: "src/A\u200B.java", content: "" },
  { name: "soft hyphen (Cf)", path: "src/Re\u00ADport.java", content: "" },
  { name: "right-to-left mark (Cf)", path: "src/A\u200F.java", content: "" },
  { name: "C1 control character (Cc)", path: "src/A\u0085.java", content: "" },
  { name: "line separator (Zl)", path: "src/A\u2028.java", content: "" },
  { name: "paragraph separator (Zp)", path: "src/A\u2029.java", content: "" },
  { name: "tab (Cc)", path: "src/A\t.java", content: "" },
  { name: "backslash", path: "src\\A.java", content: "" },
  { name: "lone surrogate in the path", path: "src/A\uD800.java", content: "" },
  { name: "lone surrogate in the content", path: "src/A.java", content: "class A { \uDC00 }" },
  { name: "path of 4096 bytes", path: `${"a".repeat(4096 - 5)}.java`, content: "" },
  { name: "path of 4097 bytes", path: `${"a".repeat(4097 - 5)}.java`, content: "" },
  { name: "multi-byte path of 4096 bytes", path: `${"ö".repeat(2045)}.java`, content: "" },
  { name: "multi-byte path of 4098 bytes", path: `${"ö".repeat(2046)}.java`, content: "" },
  { name: "content of exactly the limit", path: "src/Big.java", content: "x".repeat(2_000_000) },
  { name: "content one byte over the limit", path: "src/Big.java", content: "x".repeat(2_000_001) },
  { name: "multi-byte content one byte over the limit", path: "src/Big.java", content: `${"ö".repeat(1_000_000)}x` },
  { name: "empty path", path: "", content: "" },
];

describe("host file rules equal the worker's per-file rules", () => {
  it("pins the two size limits to the worker's constants", () => {
    expect(HOST_MAX_CONTENT_BYTES).toBe(WORKER_MAX_CONTENT_BYTES);
    expect(HOST_MAX_PATH_BYTES).toBe(4096);
  });

  for (const testCase of CASES) {
    it(`${testCase.name}: the host and the worker decide the same`, () => {
      const hostAccepts = fileRuleViolation(testCase.path, testCase.content) === undefined;
      expect(hostAccepts).toBe(workerAccepts(testCase.path, testCase.content));
    });
  }

  it("a violation message names the rule and never quotes the path", () => {
    const message = fileRuleViolation("C:/secret-user/src/A\u200B.java".slice(3), "") ?? "";
    expect(message).toMatch(/control or format characters/);
    expect(message).not.toContain("secret-user");
  });
});

/** A stub that answers like the worker would: a file-level rule break rejects the whole request. */
const STRICT_STUB = `
const forbidden = /[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\\\]/u;
if (req.files.some((file) => forbidden.test(file.path))) {
  respond({ id: req.id, protocolVersion: "1", status: "error", error: { code: "INVALID_ARGUMENT", message: "files[].path must not contain control or format characters or backslashes" } });
} else {
  respond({
    id: req.id,
    protocolVersion: "1",
    status: "ready",
    worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
    capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
    coverageRatio: 1,
    unsupportedConstructs: [],
    warnings: ["sent " + req.files.map((file) => file.path).join("|")],
    diagnostics: [],
    nodes: fileNodes(req),
    edges: [],
    evidence: [],
  });
}
`;

describe("a file that breaks a worker rule is not sent", () => {
  it("keeps its File node with a warning and analyzes the other files", async () => {
    const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: [
        { path: "src/B.java", content: "class B {}\n" },
        { path: "src/Note\u200B.java", content: "class Note {}\n" },
        { path: "src/A.java", content: "class A {}\n" },
      ],
      options: { workerPath: writeStubWorker(STRICT_STUB) },
    });
    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("partial");
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("sent src/A.java|src/B.java");
    expect(warnings).not.toContain("rejected the request");
    expect(warnings).toMatch(/src\/Note\\u200b\.java was not sent to the Java worker: its path must not contain control or format characters or backslashes/);
    expect(warnings).not.toContain("\u200B");
    expect(result.nodes.map((node) => node.relativePath)).toEqual(["src/A.java", "src/B.java", "src/Note\u200B.java"]);
    const skipped = result.nodes.find((node) => node.relativePath === "src/Note\u200B.java");
    expect(skipped?.kind).toBe("File");
    expect(skipped?.language).toBe("java");
    expect(skipped?.attributes?.["sourceHash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(stderr).not.toHaveBeenCalled();
  });

  it("an oversized file is not sent; the warning gives sizes and no path of the machine", async () => {
    const root = makeTempDir();
    const result = await analyzePhpWorkspace({
      workspaceId: "ws",
      workspaceRoot: root,
      files: [
        { path: "src/Big.php", content: `<?php // ${"x".repeat(2_000_000)}` },
        { path: "src/Small.php", content: "<?php class Small {}\n" },
      ],
      options: { workerPath: writeStubWorker(STRICT_STUB) },
    });
    expect(result.workerAvailable).toBe(true);
    const warnings = result.warnings.join("\n");
    expect(warnings).toContain("sent src/Small.php");
    expect(warnings).not.toContain("src/Big.php|");
    expect(warnings).toContain("src/Big.php was not sent to the PHP worker: its content is over 2000000 bytes");
    expect(warnings).not.toContain(path.dirname(root));
    expect(result.nodes.some((node) => node.relativePath === "src/Big.php" && node.kind === "File")).toBe(true);
  });

  it("when no file can be sent no worker runs; every file keeps its File node and a warning", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: [{ path: "src/Note\u200B.java", content: "class Note {}\n" }],
      options: { workerPath: path.join(makeTempDir(), "never-started.mjs") },
    });
    expect(result.state).toBe("partial");
    expect(result.coverageRatio).toBe(0);
    expect(result.nodes.map((node) => node.relativePath)).toEqual(["src/Note\u200B.java"]);
    expect(result.warnings.join("\n")).toContain("was not sent to the Java worker");
  });

  it("a path over the byte limit is quoted cut, not whole", async () => {
    const longPath = `src/${"a".repeat(5000)}.java`;
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: [
        { path: longPath, content: "" },
        { path: "src/A.java", content: "class A {}\n" },
      ],
      options: { workerPath: writeStubWorker(STRICT_STUB) },
    });
    const line =result.warnings.find((text) => text.includes("was not sent")) ?? "";
    expect(line).toContain("its path is over 4096 bytes");
    expect(line.length).toBeLessThan(400);
    expect(result.warnings.join("\n")).toContain("sent src/A.java");
  });

  it("the number of per-file warnings is bounded", async () => {
    const files = Array.from({ length: 60 }, (_, index) => ({
      path: `src/N${String(index).padStart(2, "0")}\u200B.java`,
      content: "",
    }));
    files.push({ path: "src/A.java", content: "class A {}\n" });
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files,
      options: { workerPath: writeStubWorker(STRICT_STUB) },
    });
    const notSent = result.warnings.filter((line) => line.includes("was not sent to the Java worker"));
    expect(notSent.length).toBeLessThanOrEqual(21);
    expect(result.warnings.join("\n")).toMatch(/40 more files were not sent/);
    expect(result.nodes).toHaveLength(61);
  });
});

/** A stub that reports what it received: the paths and the value of the `incomplete` field. */
const ECHO_STUB = `
respond({
  id: req.id,
  protocolVersion: "1",
  status: "ready",
  worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
  capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
  coverageRatio: 1,
  unsupportedConstructs: [],
  warnings: ["incomplete=" + ("incomplete" in req ? JSON.stringify(req.incomplete) : "absent"), "keys=" + Object.keys(req).sort().join(",")],
  diagnostics: [],
  nodes: fileNodes(req),
  edges: [],
  evidence: [],
});
`;

describe("the request says when files were withheld", () => {
  it("sends incomplete: true when at least one file was withheld", async () => {
    const result = await analyzePhpWorkspace({
      workspaceId: "ws",
      files: [
        { path: "src/Shop/helpers​.php", content: "<?php namespace Shop; function format($x) { return $x; }\n" },
        { path: "src/global.php", content: "<?php function format($x) { return 'g'; }\n" },
      ],
      options: { workerPath: writeStubWorker(ECHO_STUB) },
    });
    expect(result.warnings).toContain("incomplete=true");
  });

  it("an oversized file is a withheld file too", async () => {
    const result = await analyzePhpWorkspace({
      workspaceId: "ws",
      files: [
        { path: "src/Big.php", content: `<?php // ${"x".repeat(2_000_000)}` },
        { path: "src/Small.php", content: "<?php class Small {}\n" },
      ],
      options: { workerPath: writeStubWorker(ECHO_STUB) },
    });
    expect(result.warnings).toContain("incomplete=true");
  });

  it("leaves the field out when every file was sent", async () => {
    const result = await analyzePhpWorkspace({
      workspaceId: "ws",
      files: [{ path: "src/Small.php", content: "<?php class Small {}\n" }],
      options: { workerPath: writeStubWorker(ECHO_STUB) },
    });
    expect(result.warnings).toContain("incomplete=absent");
    expect(result.warnings.join("\n")).not.toContain("incomplete,");
  });
});

describe("a withheld file is never reported as an analyzed fact", () => {
  it("adds one diagnostic that names no file, so the language stays out of the per-file cache", async () => {
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: [
        { path: "src/A.java", content: "class A {}\n" },
        { path: "src/Note​.java", content: "class Note {}\n" },
        { path: "src/Other​.java", content: "class Other {}\n" },
      ],
      options: { workerPath: writeStubWorker(STRICT_STUB) },
    });
    expect(result.state).toBe("partial");
    const withheld = result.diagnostics.filter((diagnostic) => diagnostic.code === "FILES_NOT_SENT");
    expect(withheld).toHaveLength(1);
    expect(withheld[0]?.relativePath).toBe("");
    expect(withheld[0]?.message).toContain("2 files were not sent to the Java worker");
    expect(withheld[0]?.message).not.toContain("​");
  });

  it("adds no such diagnostic when every file was sent", async () => {
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws",
      files: [{ path: "src/A.java", content: "class A {}\n" }],
      options: { workerPath: writeStubWorker(STRICT_STUB) },
    });
    expect(result.diagnostics.filter((diagnostic) => diagnostic.code === "FILES_NOT_SENT")).toEqual([]);
  });
});
