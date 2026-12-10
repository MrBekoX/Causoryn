/**
 * Test helpers of the host-side adapter: temporary directories, stub worker bundles (real Node
 * scripts started with the production command line), a spawn recorder and a console.error spy.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnFunction } from "../../src/types.js";

const createdDirs: string[] = [];

/** A fresh temporary directory (resolved through `realpathSync.native`); removed by `removeTempDirs`. */
export function makeTempDir(prefix = "jvm-php-adapter-"): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

/** Removes every directory created by `makeTempDir`. */
export function removeTempDirs(): void {
  for (const dir of createdDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // A leftover temp directory never fails a test.
    }
  }
}

/**
 * Source of a stub worker. `body` runs for the first request line with `req` (the parsed request)
 * and `respond(object)` (writes one response line and exits), `fileNodes(req)` (File nodes with the
 * SHA-256 of each file) and `hash(text)`.
 */
export function stubWorkerSource(body: string): string {
  return `
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";

const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const language = process.argv[process.argv.indexOf("--language") + 1];
const fileNodes = (req) =>
  req.files.map((file) => ({
    kind: "File",
    qualifiedName: file.path,
    language,
    relativePath: file.path,
    attributes: { sourceHash: hash(file.content) },
  }));
const respond = (response) => {
  process.stdout.write(JSON.stringify(response) + "\\n", () => process.exit(0));
};
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const req = JSON.parse(line);
  ${body}
});
`;
}

/** Writes a stub worker bundle named `worker.mjs` into a new temp directory and returns its path. */
export function writeStubWorker(body: string): string {
  const dir = makeTempDir();
  const file = path.join(dir, "worker.mjs");
  writeFileSync(file, stubWorkerSource(body), "utf8");
  return file;
}

/** A ready response with the File nodes of the request. */
export const READY_STUB = `
respond({
  id: req.id,
  protocolVersion: "1",
  status: "ready",
  worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
  capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
  coverageRatio: 1,
  unsupportedConstructs: [],
  warnings: [],
  diagnostics: [],
  nodes: fileNodes(req),
  edges: [],
  evidence: [],
});
`;

/** Aborts on the first request path that is not in `skipPaths` (always, so a restart never recovers). */
export const ALWAYS_ABORT_STUB = `
const skip = new Set(req.skipPaths ?? []);
const target = req.files.map((file) => file.path).find((p) => !skip.has(p));
respond({
  id: req.id,
  protocolVersion: "1",
  status: target === undefined ? "ready" : "partial",
  worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
  capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
  coverageRatio: 1,
  unsupportedConstructs: [],
  warnings: [],
  diagnostics: [
    ...(target === undefined ? [] : [{ relativePath: target, code: "PARSE_ABORTED", message: "stub abort", line: 0 }]),
    ...(req.skipPaths ?? []).map((p) => ({ relativePath: p, code: "FILE_SKIPPED", message: "stub skip", line: 0 })),
  ],
  ...(target === undefined ? {} : { abortedPath: target }),
  nodes: fileNodes(req),
  edges: [],
  evidence: [],
});
`;

/** Aborts only while src/Huge.java is part of the parse set; a restart with it in skipPaths succeeds. */
export const ABORT_ONCE_STUB = `
const skip = new Set(req.skipPaths ?? []);
const aborts = req.files.some((file) => file.path === "src/Huge.java") && !skip.has("src/Huge.java");
respond({
  id: req.id,
  protocolVersion: "1",
  status: aborts || skip.size > 0 ? "partial" : "ready",
  worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
  capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
  coverageRatio: 1,
  unsupportedConstructs: [],
  warnings: [],
  diagnostics: aborts
    ? [{ relativePath: "src/Huge.java", code: "PARSE_ABORTED", message: "stub abort", line: 0 }]
    : [...skip].map((p) => ({ relativePath: p, code: "FILE_SKIPPED", message: "stub skip", line: 0 })),
  ...(aborts ? { abortedPath: "src/Huge.java" } : {}),
  nodes: fileNodes(req),
  edges: [],
  evidence: [],
});
`;

/**
 * Answers `partial` for a request whose first path hit the parse time budget and whose last path
 * hit the request deadline, and says in a warning which `deadlineMs` the request carried.
 */
export const TIME_GUARD_STUB = `
const paths = req.files.map((file) => file.path).sort();
respond({
  id: req.id,
  protocolVersion: "1",
  status: "partial",
  worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
  capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
  coverageRatio: 1,
  unsupportedConstructs: [],
  warnings: ["deadlineMs " + String(req.deadlineMs)],
  diagnostics: [
    { relativePath: paths[0], code: "PARSE_TIME_EXCEEDED", message: "stub time budget", line: 0 },
    { relativePath: paths[paths.length - 1], code: "REQUEST_DEADLINE_EXCEEDED", message: "stub deadline", line: 0 },
  ],
  nodes: fileNodes(req),
  edges: [],
  evidence: [],
});
`;

/** Writes half a line and then waits forever (a hung worker). */
export const HANG_STUB = `process.stdout.write('{"id":"x"'); setInterval(() => {}, 60000);`;

/** Exits with a message on stderr. */
export const CRASH_STUB = `process.stderr.write("stub worker crashed"); process.exit(1);`;

/** Answers with a protocol error line. */
export const ERROR_STUB = `
respond({ id: req.id, protocolVersion: "1", status: "error", error: { code: "LIMIT_EXCEEDED", message: "stub limit" } });
`;

/** One recorded spawn. */
export interface SpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: Parameters<SpawnFunction>[2];
}

/** A spawn function that records every call and starts the real process. */
export function recordingSpawn(): { readonly spawnProcess: SpawnFunction; readonly calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawnProcess: SpawnFunction = (command, args, options): ChildProcess => {
    calls.push({ command, args: [...args], options });
    return spawn(command, [...args], options);
  };
  return { spawnProcess, calls };
}
