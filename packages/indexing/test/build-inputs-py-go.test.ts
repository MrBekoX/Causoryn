import { describe, expect, it } from "vitest";

import { runGoAdapter, runPythonAdapter, type AdapterDispatchContext } from "../src/adapter-dispatch.js";
import {
  goBuildInputs,
  isBuildInputPath,
  isGoBuildInputPath,
  isPythonBuildInputPath,
  pythonBuildInputs,
  selectGoBuildInputPaths,
  selectPythonBuildInputPaths,
} from "../src/build-inputs.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

describe("#40: Python and Go build inputs selection and adapter-dispatch forwarding", () => {
  it("recognizes Python runner config files and go.work as build inputs", () => {
    for (const name of [
      "pytest.ini",
      ".pytest.ini",
      "pytest.toml",
      ".pytest.toml",
      "pyproject.toml",
      "tox.ini",
      "setup.cfg",
    ]) {
      expect(isPythonBuildInputPath(name)).toBe(true);
      expect(isPythonBuildInputPath(`services/api/${name}`)).toBe(true);
      expect(isBuildInputPath(`services/api/${name}`)).toBe(true);
    }
    expect(isPythonBuildInputPath("other.ini")).toBe(false);
    expect(isPythonBuildInputPath("Cargo.toml")).toBe(false);

    expect(isGoBuildInputPath("go.work")).toBe(true);
    expect(isGoBuildInputPath("services/go.work")).toBe(true);
    expect(isBuildInputPath("services/go.work")).toBe(true);
    expect(isGoBuildInputPath("go.mod")).toBe(false);
    expect(isGoBuildInputPath("go.work.sum")).toBe(false);
  });

  it("selects only ancestor-directory Python and Go build inputs and returns empty when no sources exist", () => {
    const candidates = [
      "pyproject.toml",
      "services/api/pytest.ini",
      "services/other/pytest.ini",
      "go.work",
      "services/go-svc/go.work",
      "services/unused/go.work",
    ];
    expect(selectPythonBuildInputPaths(candidates, [])).toEqual([]);
    expect(selectPythonBuildInputPaths(candidates, ["services/api/tests/check_a.py"])).toEqual([
      "pyproject.toml",
      "services/api/pytest.ini",
    ]);

    expect(selectGoBuildInputPaths(candidates, [])).toEqual([]);
    expect(selectGoBuildInputPaths(candidates, ["services/go-svc/cmd/main.go"])).toEqual([
      "go.work",
      "services/go-svc/go.work",
    ]);
  });

  it("filters pythonBuildInputs and goBuildInputs deterministically", () => {
    const mixed = [
      { relativePath: "services/api/pytest.ini", content: "[pytest]\n" },
      { relativePath: "package.json", content: "{}" },
      { relativePath: "pyproject.toml", content: "[tool.pytest.ini_options]\n" },
      { relativePath: "go.work", content: "go 1.22\n" },
      { relativePath: "App.csproj", content: "<Project/>" },
    ];
    expect(pythonBuildInputs(mixed).map((f) => f.relativePath)).toEqual([
      "pyproject.toml",
      "services/api/pytest.ini",
    ]);
    expect(goBuildInputs(mixed).map((f) => f.relativePath)).toEqual(["go.work"]);
  });

  it("forwards ctx.buildInputs to python and go adapters in history mode (including empty []) and omits them in live mode", async () => {
    const baseAdapters = createTestIndexingAdapters();
    const seenPythonBuildInputs: Array<unknown> = [];
    const seenGoBuildInputs: Array<unknown> = [];

    const stubAdapters = {
      ...baseAdapters,
      python: {
        ...baseAdapters.python,
        async analyzeWorkspace(input: Parameters<typeof baseAdapters.python.analyzeWorkspace>[0]) {
          seenPythonBuildInputs.push(input.buildInputs);
          return {
            analyzerId: baseAdapters.python.analyzerId,
            analyzerVersion: baseAdapters.python.version,
            workerAvailable: true,
            state: "ready" as const,
            coverageRatio: 1,
            capabilities: {
              astParse: true,
              symbolResolution: true,
              containsEdges: true,
              callEdges: true,
              importEdges: true,
              routeDetection: "l3",
              frameworkLinkers: true,
            },
            unsupportedConstructs: [],
            warnings: [],
            diagnostics: [],
            nodes: [],
            edges: [],
            evidence: [],
          };
        },
      },
      go: {
        ...baseAdapters.go,
        async analyzeWorkspace(input: Parameters<typeof baseAdapters.go.analyzeWorkspace>[0]) {
          seenGoBuildInputs.push(input.buildInputs);
          return {
            analyzerId: baseAdapters.go.analyzerId,
            analyzerVersion: baseAdapters.go.version,
            workerAvailable: true,
            state: "ready" as const,
            coverageRatio: 1,
            capabilities: {
              astParse: true,
              symbolResolution: false,
              containsEdges: true,
              callEdges: true,
              importEdges: true,
              routeDetection: "l3",
              frameworkLinkers: true,
            },
            unsupportedConstructs: [],
            warnings: [],
            diagnostics: [],
            nodes: [],
            edges: [],
            evidence: [],
          };
        },
      },
    };

    const makeCtx = (buildInputs?: readonly { relativePath: string; content: string }[]): AdapterDispatchContext => ({
      workspaceId: "w",
      adapters: stubAdapters,
      csharpSettings: { dotnetCommand: "dotnet", requestTimeoutMs: 5000, workerDllPath: "" },
      pythonSettings: { pythonCommand: "", requestTimeoutMs: 5000, workerScriptPath: "", responseMaxChars: 1024 },
      goSettings: { goBinaryPath: "go", goWorkerBinaryPath: "", workerDir: "", requestTimeoutMs: 5000 },
      rustSettings: { workerDir: "", workerBinaryName: "", cargoHomeDir: "", requestTimeoutMs: 5000, responseMaxChars: 1024, cargoBuildTimeoutMs: 5000 },
      hasExplicitRustWorkerDir: false,
      javaSettings: { workerPath: "", assetsDir: "", requestTimeoutMs: 5000, responseMaxChars: 1024 },
      kotlinSettings: { workerPath: "", assetsDir: "", requestTimeoutMs: 5000, responseMaxChars: 1024 },
      phpSettings: { workerPath: "", assetsDir: "", requestTimeoutMs: 5000, responseMaxChars: 1024 },
      analyzeCSharpFn: stubAdapters.csharp.analyzeWorkspace,
      ...(buildInputs === undefined ? {} : { buildInputs }),
    });

    const pyEntries = [{ relativePath: "app.py", sizeBytes: 5, contentHash: "h", content: "x = 1" }];
    const goEntries = [{ relativePath: "main.go", sizeBytes: 12, contentHash: "h", content: "package main" }];

    // Live mode: buildInputs must remain undefined so adapters read live disk.
    await runPythonAdapter(makeCtx(undefined), "/repo", pyEntries);
    await runGoAdapter(makeCtx(undefined), "/repo", goEntries, []);
    expect(seenPythonBuildInputs[0]).toBeUndefined();
    expect(seenGoBuildInputs[0]).toBeUndefined();

    // History mode with empty buildInputs: must pass [] (not undefined) so adapters never touch disk.
    await runPythonAdapter(makeCtx([]), "/repo", pyEntries);
    await runGoAdapter(makeCtx([]), "/repo", goEntries, []);
    expect(seenPythonBuildInputs[1]).toEqual([]);
    expect(seenGoBuildInputs[1]).toEqual([]);

    // History mode with mixed buildInputs: must forward only matching language files.
    const mixed = [
      { relativePath: "pytest.ini", content: "[pytest]\n" },
      { relativePath: "go.work", content: "go 1.22\n" },
      { relativePath: "package.json", content: "{}" },
    ];
    await runPythonAdapter(makeCtx(mixed), "/repo", pyEntries);
    await runGoAdapter(makeCtx(mixed), "/repo", goEntries, []);
    expect(seenPythonBuildInputs[2]).toEqual([{ relativePath: "pytest.ini", content: "[pytest]\n" }]);
    expect(seenGoBuildInputs[2]).toEqual([{ relativePath: "go.work", content: "go 1.22\n" }]);
  });
});
