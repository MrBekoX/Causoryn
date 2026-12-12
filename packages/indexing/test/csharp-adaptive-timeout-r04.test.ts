import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { resolveRequestTimeoutMs } from "@causoryn/adapter-csharp-roslyn";
import type {
  AnalyzeCSharpWorkspacePortInput,
  CSharpAdapterPortResult,
  IndexingAdaptersPort,
} from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService, type CsharpIndexOptions } from "../src/index-service.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

const FIXED_NOW = "2026-12-11T00:00:00.000Z";
const tempDirs: string[] = [];

function makeTempCSharpWorkspace(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-r04-")));
  tempDirs.push(root);
  const srcDir = path.join(root, "src");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(
    path.join(srcDir, "Program.cs"),
    "namespace Sample;\npublic class Program { public static void Main() {} }\n",
    "utf8",
  );
  return root;
}

function makeReadyCSharpResult(input: AnalyzeCSharpWorkspacePortInput): CSharpAdapterPortResult {
  return {
    analyzerId: "roslyn-worker",
    analyzerVersion: "0.2.0",
    workerAvailable: true,
    state: "ready",
    coverageRatio: 1,
    capabilities: {
      astParse: true,
      symbolResolution: true,
      containsEdges: true,
      callEdges: true,
      importEdges: true,
      routeDetection: "aspnet-core-route-attributes",
      frameworkLinkers: true,
    },
    unsupportedConstructs: [],
    warnings: [],
    diagnostics: [],
    nodes: input.files.map((file) => ({
      kind: "File" as const,
      qualifiedName: file.path,
      language: "csharp" as const,
      relativePath: file.path,
      attributes: {},
    })),
    edges: [],
    evidence: [],
  };
}

function createServiceWithCapturedCSharp(
  root: string,
  csharp: CsharpIndexOptions | undefined,
  adapters: IndexingAdaptersPort = createTestIndexingAdapters(),
): IndexService {
  return new IndexService({
    workspaceId: "r04-adaptive-timeout",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters,
    clock: () => FIXED_NOW,
    limits: { maxFiles: 100 },
    ...(csharp === undefined ? {} : { csharp }),
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("R-04: IndexService C# adaptive timeout wiring", () => {
  it("omits options.requestTimeoutMs when csharp.requestTimeoutMs is not configured (stub seam)", async () => {
    const root = makeTempCSharpWorkspace();
    const captured: AnalyzeCSharpWorkspacePortInput[] = [];
    const service = createServiceWithCapturedCSharp(root, {
      analyzeCSharp: async (input) => {
        captured.push(input);
        return makeReadyCSharpResult(input);
      },
    });

    const result = await service.runIndexAsync(root);
    expect(result.published).toBe(true);
    expect(captured).toHaveLength(1);
    const options = captured[0]?.options;
    expect(options).toBeDefined();
    expect(options?.requestTimeoutMs).toBeUndefined();
    expect("requestTimeoutMs" in (options ?? {})).toBe(false);
    expect(options?.dotnetCommand).toBe("dotnet");
    expect(typeof options?.workerDllPath).toBe("string");

    // Incremental async re-analysis also omits options.requestTimeoutMs.
    writeFileSync(
      path.join(root, "src", "Program.cs"),
      "namespace Sample;\npublic class Program { public static int Main() => 0; }\n",
      "utf8",
    );
    const incremental = await service.runIncrementalIndexAsync(root, ["src/Program.cs"]);
    expect(incremental.published).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured[1]?.options?.requestTimeoutMs).toBeUndefined();
    expect("requestTimeoutMs" in (captured[1]?.options ?? {})).toBe(false);
  });

  it("omits options.requestTimeoutMs when IndexService receives no csharp options and keeps worker config free of injected timeout", async () => {
    const root = makeTempCSharpWorkspace();
    const baseAdapters = createTestIndexingAdapters();
    const captured: AnalyzeCSharpWorkspacePortInput[] = [];
    const spyAdapters: IndexingAdaptersPort = {
      ...baseAdapters,
      csharp: {
        ...baseAdapters.csharp,
        analyzeWorkspace: async (input) => {
          captured.push(input);
          return makeReadyCSharpResult(input);
        },
      },
    };

    const service = createServiceWithCapturedCSharp(root, undefined, spyAdapters);
    const workerConfig = service.getWorkerConfig();
    expect(workerConfig).toBeDefined();
    expect(workerConfig?.csharp).toBeUndefined();

    const result = await service.runIndexAsync(root);
    expect(result.published).toBe(true);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.options?.requestTimeoutMs).toBeUndefined();
    expect("requestTimeoutMs" in (captured[0]?.options ?? {})).toBe(false);

    // Partial csharp options without requestTimeoutMs also omit it in worker config & dispatch.
    const partialService = createServiceWithCapturedCSharp(
      root,
      { dotnetCommand: "dotnet" },
      spyAdapters,
    );
    const partialWorkerConfig = partialService.getWorkerConfig();
    expect(partialWorkerConfig?.csharp).toEqual({ dotnetCommand: "dotnet" });
    expect("requestTimeoutMs" in (partialWorkerConfig?.csharp ?? {})).toBe(false);

    await partialService.runIndexAsync(root);
    expect(captured).toHaveLength(2);
    expect(captured[1]?.options?.requestTimeoutMs).toBeUndefined();
    expect("requestTimeoutMs" in (captured[1]?.options ?? {})).toBe(false);
  });

  it("forwards explicit csharp.requestTimeoutMs verbatim, including when equal to the 30_000ms default", async () => {
    const root = makeTempCSharpWorkspace();
    const capturedCustom: AnalyzeCSharpWorkspacePortInput[] = [];
    const customService = createServiceWithCapturedCSharp(root, {
      requestTimeoutMs: 12_345,
      analyzeCSharp: async (input) => {
        capturedCustom.push(input);
        return makeReadyCSharpResult(input);
      },
    });

    const customRun = await customService.runIndexAsync(root);
    expect(capturedCustom).toHaveLength(1);
    expect(capturedCustom[0]?.options?.requestTimeoutMs).toBe(12_345);

    const capturedDefaultVal: AnalyzeCSharpWorkspacePortInput[] = [];
    const explicitDefaultService = createServiceWithCapturedCSharp(root, {
      requestTimeoutMs: 30_000,
      analyzeCSharp: async (input) => {
        capturedDefaultVal.push(input);
        return makeReadyCSharpResult(input);
      },
    });

    const explicitDefaultRun = await explicitDefaultService.runIndexAsync(root);
    expect(capturedDefaultVal).toHaveLength(1);
    expect(capturedDefaultVal[0]?.options?.requestTimeoutMs).toBe(30_000);

    // Fingerprint opts= hash remains backward-compatible with the default 30_000 setting.
    const omittedService = createServiceWithCapturedCSharp(root, {
      analyzeCSharp: async (input) => makeReadyCSharpResult(input),
    });
    const omittedRun = await omittedService.runIndexAsync(root);
    const optsSegment = (fp: string): string | undefined =>
      fp.split("|").find((segment) => segment.startsWith("opts="));

    expect(optsSegment(omittedRun.snapshot.meta.analyzerFingerprint)).toBe(
      optsSegment(explicitDefaultRun.snapshot.meta.analyzerFingerprint),
    );
    expect(optsSegment(customRun.snapshot.meta.analyzerFingerprint)).not.toBe(
      optsSegment(omittedRun.snapshot.meta.analyzerFingerprint),
    );

    // Worker config preserves explicit requestTimeoutMs when supplied (no custom stub).
    const workerService = createServiceWithCapturedCSharp(root, { requestTimeoutMs: 12_345 });
    expect(workerService.getWorkerConfig()?.csharp?.requestTimeoutMs).toBe(12_345);
    const workerDefaultValService = createServiceWithCapturedCSharp(root, {
      requestTimeoutMs: 30_000,
    });
    expect(workerDefaultValService.getWorkerConfig()?.csharp?.requestTimeoutMs).toBe(30_000);
  });

  it("scales Roslyn timeout adaptively for large C# repos and honors CAUSORYN_ROSLYN_TIMEOUT_MS", () => {
    expect(resolveRequestTimeoutMs(491, 6, undefined, undefined)).toBe(133_650);
    expect(resolveRequestTimeoutMs(491, 6, undefined, "240000")).toBe(240_000);
    expect(resolveRequestTimeoutMs(491, 6, 30_000, "240000")).toBe(30_000);
  });
});
