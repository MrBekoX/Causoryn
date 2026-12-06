/**
 * A file that is not analyzed must never come back from the per-file fact cache as an analyzed
 * fact. Two ways a Java, Kotlin or PHP file stays unanalyzed while the language still runs: the
 * host withholds it (its path or size breaks a per-file rule of the worker), or the worker skips
 * it after an abort (restart). In both cases an async incremental run that changes only another
 * language must report the gap again.
 *
 * The adapter is the real host adapter. The worker is a stub that rejects a path with format
 * characters like the real one does (withheld case), or aborts and then skips a file (restart
 * case). The graph repository is in memory.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import type { IndexingAdaptersPort } from "@causoryn/domain/ports";
import { createTreeSitterAdapters } from "../adapters/jvm-php/src/index.js";
import { removeTempDirs, writeStubWorker } from "../adapters/jvm-php/test/helpers/stub-workers.js";
import { IndexService } from "../packages/indexing/src/index.js";
import { createTestIndexingAdapters } from "../packages/indexing/test/helpers/default-adapters.js";

const NOW = "2026-12-07T00:00:00.000Z";
const WITHHELD_PATH = "src/main/java/app/Note​.java";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  removeTempDirs();
});

function makeRoot(files: Readonly<Record<string, string>>): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "causoryn-host-withheld-")));
  roots.push(root);
  for (const [relativePath, content] of Object.entries(files)) writeAt(root, relativePath, content);
  return root;
}

function writeAt(root: string, relativePath: string, content: string): void {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function serviceFor(root: string, workerPath: string): IndexService {
  const adapters: IndexingAdaptersPort = { ...createTestIndexingAdapters(), ...createTreeSitterAdapters() };
  return new IndexService({
    workspaceId: "ws-host-withheld",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters,
    clock: () => NOW,
    limits: { maxFiles: 500 },
    java: { workerPath },
  });
}

/** Answers like the worker: a path with control or format characters rejects the whole request. */
const STRICT_STUB = `
if (req.files.some((file) => /[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\\\]/u.test(file.path))) {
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
    warnings: [],
    diagnostics: [],
    nodes: fileNodes(req),
    edges: [],
    evidence: [],
  });
}
`;

const TS_FILE = "export const a = 1;\n";
const A_JAVA = "package app;\npublic class A { }\n";

describe("a withheld file is not cached as an analyzed fact", () => {
  it("an async incremental run that changes only a TypeScript file still reports the Java gap", async () => {
    const root = makeRoot({
      "src/a.ts": TS_FILE,
      "src/main/java/app/A.java": A_JAVA,
      [WITHHELD_PATH]: "package app;\npublic class Note { }\n",
    });
    const service = serviceFor(root, writeStubWorker(STRICT_STUB));

    const first = await service.runIndexAsync(root);
    expect(first.state).toBe("partial");
    expect(first.warnings.join("\n")).toContain("was not sent to the Java worker");

    writeAt(root, "src/a.ts", `${TS_FILE}export const b = 2;\n`);
    const second = await service.runIncrementalIndexAsync(root, ["src/a.ts"]);
    expect(second.outcome).toBe("published");
    expect(second.state).toBe("partial");
    expect(second.warnings.join("\n")).toContain("was not sent to the Java worker");
    expect(second.snapshot.nodes.some((node) => node.kind === "File" && node.qualifiedName === WITHHELD_PATH)).toBe(true);
  });
});

describe("a file the worker skipped after an abort is not cached as an analyzed fact", () => {
  /** Aborts on B.java; a restart with B.java in skipPaths answers ready with a FILE_SKIPPED diagnostic. */
  const ABORT_AND_SKIP_STUB = `
const aborted = "src/main/java/app/B.java";
const skip = Array.isArray(req.skipPaths) ? req.skipPaths : [];
if (!skip.includes(aborted)) {
  respond({ id: req.id, protocolVersion: "1", status: "partial", abortedPath: aborted, nodes: [], edges: [] });
} else {
  respond({
    id: req.id,
    protocolVersion: "1",
    status: "ready",
    worker: { analyzerId: language + "-worker", analyzerVersion: "0.1.0" },
    capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "stub", frameworkLinkers: false },
    coverageRatio: 1,
    unsupportedConstructs: [],
    warnings: [],
    diagnostics: skip.map((path) => ({ relativePath: path, code: "FILE_SKIPPED", message: "the file was listed in skipPaths and was not parsed", line: 0 })),
    nodes: fileNodes(req),
    edges: [],
    evidence: [],
  });
}
`;

  it("an async incremental run that changes only a TypeScript file analyzes the skipped file again", async () => {
    const root = makeRoot({
      "src/a.ts": TS_FILE,
      "src/main/java/app/A.java": A_JAVA,
      "src/main/java/app/B.java": "package app;\npublic class B { }\n",
    });
    const service = serviceFor(root, writeStubWorker(ABORT_AND_SKIP_STUB));

    const first = await service.runIndexAsync(root);
    expect(first.diagnostics.map((diagnostic) => diagnostic.code)).toContain("FILE_SKIPPED");
    expect(first.warnings.join("\n")).toContain("the worker aborted on src/main/java/app/B.java");

    writeAt(root, "src/a.ts", `${TS_FILE}export const b = 2;\n`);
    const second = await service.runIncrementalIndexAsync(root, ["src/a.ts"]);
    expect(second.outcome).toBe("published");
    expect(second.diagnostics.map((diagnostic) => diagnostic.code)).toContain("FILE_SKIPPED");
    expect(second.warnings.join("\n")).toContain("the worker aborted on src/main/java/app/B.java");
    expect(second.state).toBe("partial");
  });
});
