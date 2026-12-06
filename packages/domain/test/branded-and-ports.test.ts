import { describe, expect, it } from "vitest";

import {
  DomainError,
  nodeId,
  evidenceId,
  createEdge,
  type GraphNode,
  type GraphEdge,
  type Evidence,
} from "../src/index.js";
import {
  asCanonicalRootPath,
  asRelativePath,
  asSnapshotId,
  asWorkspaceId,
  isCanonicalRootPath,
  isRelativePath,
  isSnapshotId,
  isWorkspaceId,
  GraphRepositoryError,
  deriveBuildId,
  validateNode,
  validateEdgeShape,
  validateEdgeIdentity,
  validateEvidence,
  finalizeSnapshotGraph,
  buildSymbolFtsDocument,
  buildSafeFts5OrQuery,
  tokenizeSymbolText,
  isContractSpecPath,
  type CanonicalRootPath,
  type RelativePath,
  type SnapshotId,
  type WorkspaceId,
  type GraphRepository,
  type SymbolSearchStore,
  type GitReader,
  type SourceRevisionReader,
  type WikiArtifactWriter,
  type ExecutableResolver,
  type IndexingAdaptersPort,
  type IndexedAdapterInfo,
  type TreeSitterAdapterPort,
  type TreeSitterLanguage,
} from "../src/ports/index.js";

function unavailableTreeSitterPort(language: TreeSitterLanguage): TreeSitterAdapterPort {
  const analyzerId = `${language}-worker`;
  return {
    language,
    analyzerId,
    version: "0.1.0",
    defaultRequestTimeoutMs: 30_000,
    defaultResponseMaxChars: 64 * 1024 * 1024,
    async analyzeWorkspace() {
      return {
        analyzerId,
        analyzerVersion: "0.1.0",
        workerAvailable: false,
        state: "partial",
        coverageRatio: 0,
        capabilities: {
          astParse: false,
          symbolResolution: false,
          containsEdges: false,
          callEdges: false,
          importEdges: false,
          routeDetection: "worker-unavailable",
          frameworkLinkers: false,
        },
        unsupportedConstructs: [],
        warnings: [],
        diagnostics: [],
        nodes: [],
        edges: [],
        evidence: [],
      };
    },
  };
}

function expectDomainErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(DomainError);
    return (err as DomainError).code;
  }
  throw new Error("Expected DomainError to be thrown");
}

function expectGraphRepoErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(GraphRepositoryError);
    return (err as GraphRepositoryError).code;
  }
  throw new Error("Expected GraphRepositoryError to be thrown");
}

describe("Branded types (CanonicalRootPath, RelativePath, SnapshotId, WorkspaceId)", () => {
  it("accepts valid values and provides working type guards", () => {
    const posixRoot = asCanonicalRootPath("/workspace/causoryn");
    const winRoot = asCanonicalRootPath("C:\\Users\\dev\\repo");
    const rel = asRelativePath("packages/domain/src/index.ts");
    const snap = asSnapshotId("snapshot:" + "a".repeat(64));
    const ws = asWorkspaceId("ws-main");

    expect(posixRoot).toBe("/workspace/causoryn");
    expect(winRoot).toBe("C:\\Users\\dev\\repo");
    expect(rel).toBe("packages/domain/src/index.ts");
    expect(snap).toBe("snapshot:" + "a".repeat(64));
    expect(ws).toBe("ws-main");

    expect(isCanonicalRootPath(posixRoot)).toBe(true);
    expect(isCanonicalRootPath(winRoot)).toBe(true);
    expect(isCanonicalRootPath("/")).toBe(true);
    expect(isRelativePath(rel)).toBe(true);
    expect(isRelativePath("README.md")).toBe(true);
    expect(isSnapshotId(snap)).toBe(true);
    expect(isSnapshotId("snapshot:guard-fixture")).toBe(true);
    expect(isWorkspaceId(ws)).toBe(true);
  });

  it("rejects empty and malformed CanonicalRootPath values with DomainError", () => {
    const invalid = [
      "",
      "   ",
      "relative/path",
      "./here",
      "../escape",
      "C:relative",
      "\\\\server\\share",
      "//server/share",
      "\\\\?\\C:\\repo",
      "/workspace/../escape",
      "/workspace/./sub",
      "/workspace\0evil",
    ];
    for (const candidate of invalid) {
      expect(isCanonicalRootPath(candidate)).toBe(false);
      expect(expectDomainErrorCode(() => asCanonicalRootPath(candidate))).toBe(
        "domain/invalid-canonical-root-path",
      );
    }
    expect(isCanonicalRootPath(null)).toBe(false);
    expect(isCanonicalRootPath(42)).toBe(false);
  });

  it("rejects empty and malformed RelativePath values with DomainError", () => {
    const invalid = [
      "",
      "   ",
      "/abs/path.ts",
      "src\\win.ts",
      "C:drive.ts",
      "../escape.ts",
      "a/../b.ts",
      "./current.ts",
      ".",
      "a//b.ts",
      "trailing/",
      "src/\0file.ts",
    ];
    for (const candidate of invalid) {
      expect(isRelativePath(candidate)).toBe(false);
      expect(expectDomainErrorCode(() => asRelativePath(candidate))).toBe(
        "domain/invalid-relative-path",
      );
    }
  });

  it("rejects empty and malformed SnapshotId and WorkspaceId values with DomainError", () => {
    for (const badSnap of ["", "   ", "snapshot:", "not-snapshot", "snapshot:a b", "snapshot:a\0b"]) {
      expect(isSnapshotId(badSnap)).toBe(false);
      expect(expectDomainErrorCode(() => asSnapshotId(badSnap))).toBe("domain/invalid-snapshot-id");
    }
    for (const badWs of ["", "   ", " ws-1", "ws-1 ", "ws\0id", "ws\nid"]) {
      expect(isWorkspaceId(badWs)).toBe(false);
      expect(expectDomainErrorCode(() => asWorkspaceId(badWs))).toBe("domain/invalid-workspace-id");
    }
  });

  it("enforces nominal distinction at compile time", () => {
    const root: CanonicalRootPath = asCanonicalRootPath("/repo");
    const rel: RelativePath = asRelativePath("src/index.ts");
    const snap: SnapshotId = asSnapshotId("snapshot:abc");
    const ws: WorkspaceId = asWorkspaceId("ws-1");

    // Branded types remain assignable to plain string
    const asStrings: string[] = [root, rel, snap, ws];
    expect(asStrings).toHaveLength(4);

    // @ts-expect-error plain string is not assignable to CanonicalRootPath
    const _badRoot: CanonicalRootPath = "/repo";
    // @ts-expect-error RelativePath is not assignable to CanonicalRootPath
    const _badCross1: CanonicalRootPath = rel;
    // @ts-expect-error SnapshotId is not assignable to WorkspaceId
    const _badCross2: WorkspaceId = snap;
    // @ts-expect-error WorkspaceId is not assignable to RelativePath
    const _badCross3: RelativePath = ws;
    void _badRoot;
    void _badCross1;
    void _badCross2;
    void _badCross3;
  });
});

describe("GraphRepositoryError and pure graph helpers", () => {
  it("constructs GraphRepositoryError with code, message, and Error inheritance", () => {
    const err = new GraphRepositoryError("graph/not-found", "Snapshot missing");
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(GraphRepositoryError);
    expect(err.name).toBe("GraphRepositoryError");
    expect(err.code).toBe("graph/not-found");
    expect(err.message).toBe("Snapshot missing");
  });

  it("derives deterministic build IDs that vary by serial and inputs", () => {
    const base = {
      workspaceId: "ws-1",
      revision: { id: "rev-1", sequence: 1 },
      configHash: "cfg-hash",
      analyzerFingerprint: "fp3",
    };
    const b1 = deriveBuildId(base, 1);
    const b1Again = deriveBuildId(base, 1);
    const b2 = deriveBuildId(base, 2);

    expect(b1).toMatch(/^build:[0-9a-f]{64}$/);
    expect(b1).toBe(b1Again);
    expect(b2).not.toBe(b1);
  });

  it("validates nodes, evidence, and edges and rejects invalid shapes or mismatched IDs", () => {
    const ws = "ws-1";
    const span = {
      relativePath: "src/app.ts",
      startLine: 1,
      endLine: 5,
      sourceHash: "hash-app",
    };
    const fileNode: GraphNode = {
      id: nodeId({
        workspaceId: ws,
        kind: "File",
        qualifiedName: "src/app.ts",
        relativePath: "src/app.ts",
      }),
      kind: "File",
      qualifiedName: "src/app.ts",
      language: "typescript",
      location: span,
      attributes: { role: "entry" },
    };
    const fnNode: GraphNode = {
      id: nodeId({
        workspaceId: ws,
        kind: "Function",
        qualifiedName: "main",
        relativePath: "src/app.ts",
      }),
      kind: "Function",
      qualifiedName: "main",
      language: "typescript",
      location: span,
      attributes: {},
    };
    const ev: Evidence = {
      id: evidenceId({
        workspaceId: ws,
        kind: "ast-contains",
        span,
        analyzerId: "ts-adapter",
        analyzerVersion: "0.1.0",
        rationale: "file contains function main",
      }),
      kind: "ast-contains",
      span,
      analyzerId: "ts-adapter",
      analyzerVersion: "0.1.0",
      rationale: "file contains function main",
    };
    const edge: GraphEdge = createEdge({
      workspaceId: ws,
      kind: "CONTAINS",
      from: fileNode.id,
      to: fnNode.id,
      resolution: "verified",
      evidenceIds: [ev.id],
    });

    expect(() => validateNode(ws, fileNode)).not.toThrow();
    expect(() => validateEvidence(ws, ev)).not.toThrow();
    expect(() => validateEdgeShape(edge)).not.toThrow();
    expect(() => validateEdgeIdentity(ws, edge)).not.toThrow();

    expect(
      expectGraphRepoErrorCode(() =>
        validateNode(ws, { ...fileNode, id: "node:tampered" }),
      ),
    ).toBe("graph/node-id-mismatch");

    expect(
      expectGraphRepoErrorCode(() =>
        validateEdgeShape({ ...edge, evidenceIds: [] }),
      ),
    ).toBe("graph/verified-edge-requires-evidence");

    const finalized = finalizeSnapshotGraph(
      {
        workspaceId: ws,
        revision: { id: "rev-1", sequence: 1 },
        configHash: "cfg-1",
        analyzerFingerprint: "fp3",
        createdAt: "2026-12-01T12:00:00.000Z",
        state: "ready",
      },
      {
        nodes: [fnNode, fileNode],
        edges: [edge],
        evidence: [ev],
      },
    );
    expect(finalized.meta.id).toMatch(/^snapshot:[0-9a-f]{64}$/);
    expect(finalized.nodes).toHaveLength(2);
    expect(finalized.edges).toHaveLength(1);
    expect(finalized.evidence).toHaveLength(1);
    expect(Object.isFrozen(finalized)).toBe(true);

    expect(
      expectGraphRepoErrorCode(() =>
        finalizeSnapshotGraph(
          {
            workspaceId: ws,
            revision: { id: "rev-1", sequence: 1 },
            configHash: "cfg-1",
            analyzerFingerprint: "fp3",
            createdAt: "2026-12-01T12:00:00.000Z",
            state: "ready",
          },
          {
            nodes: [fileNode],
            edges: [edge],
            evidence: [ev],
          },
        ),
      ),
    ).toBe("graph/dangling-edge");
  });

  it("tokenizes symbols and builds injection-safe FTS5 OR queries", () => {
    expect(tokenizeSymbolText("MCPServer_v2Handler")).toEqual(
      expect.arrayContaining(["mcp", "server", "v2", "handler"]),
    );
    const doc = buildSymbolFtsDocument("createCausorynMcpServer", "packages/mcp-server/src/server.ts");
    expect(doc).toContain("createCausorynMcpServer");
    expect(doc).toContain("causoryn");
    expect(doc).toContain("mcp");
    expect(doc).toContain("server");

    const query = buildSafeFts5OrQuery('Where is registerTool? NEAR("foo") * : ^');
    expect(query).toBe('"registertool" OR "register" OR "tool" OR "near" OR "foo"');
    expect(buildSafeFts5OrQuery("   !!! ???   ")).toBeNull();
  });
});

describe("contract spec path rule (index relevance)", () => {
  it("accepts spec extensions in any case and POSIX/Windows separators, and rejects lock files and code", () => {
    for (const accepted of [
      "openapi.yaml",
      "api/Spec.YML",
      "db\\001_init.sql",
      "schemas/order.schema.json",
      "contracts/order.proto",
      "api/schema.graphql",
      "api/schema.graphqls",
      "api/queries.gql",
    ]) {
      expect(isContractSpecPath(accepted), accepted).toBe(true);
    }
    for (const rejected of [
      "package-lock.json",
      "apps/web/package-lock.json",
      "npm-shrinkwrap.json",
      "pnpm-lock.yaml",
      "composer.lock",
      "src/app.ts",
      "README.md",
      ".json",
      "Makefile",
    ]) {
      expect(isContractSpecPath(rejected), rejected).toBe(false);
    }
  });
});

describe("Ring 0 port contracts", () => {
  it("allows pure implementations of GitReader, SourceRevisionReader, WikiArtifactWriter, ExecutableResolver, and IndexingAdaptersPort", async () => {
    const gitReader: GitReader = {
      async readGitTree() {
        return [{ mode: "100644", type: "blob", sha: "abc", path: "src/index.ts" }];
      },
      async readGitBlob() {
        return "export const ok = true;\n";
      },
    };
    expect(await gitReader.readGitTree("/repo", "HEAD")).toHaveLength(1);
    expect(await gitReader.readGitBlob("/repo", "HEAD", "src/index.ts")).toContain("ok");

    const sourceRevisionReader: SourceRevisionReader = {
      async resolveSourceRevision() {
        return {
          sourceRevision: { kind: "working-tree", head: "a".repeat(40) },
          limitations: [],
        };
      },
    };
    const rev = await sourceRevisionReader.resolveSourceRevision("/repo");
    expect(rev.sourceRevision?.kind).toBe("working-tree");

    const wikiWriter: WikiArtifactWriter = {
      authorizeDirectory(dirPath) {
        return { allowed: true, canonicalDir: dirPath, canonicalPath: dirPath };
      },
      authorizeFile(dirPath, fileName) {
        return { allowed: true, canonicalDir: dirPath, canonicalPath: `${dirPath}/${fileName}` };
      },
      publishFile() {},
      ensureSubdirectory(parentDir, subDirName) {
        return `${parentDir}/${subDirName}`;
      },
    };
    expect(wikiWriter.ensureSubdirectory("/out", "markdown")).toBe("/out/markdown");

    const execResolver: ExecutableResolver = {
      resolveExecutable(command) {
        return `/usr/bin/${command}`;
      },
      resolveWindowsSystemExecutable(fileName) {
        return `C:\\Windows\\System32\\${fileName}`;
      },
      withoutCwdExecutableSearch(env, platform) {
        return platform === "win32"
          ? { ...env, NoDefaultCurrentDirectoryInExePath: "1" }
          : { ...env };
      },
    };
    expect(execResolver.resolveExecutable("git")).toBe("/usr/bin/git");

    const adapterMeta: IndexedAdapterInfo = {
      language: "typescript",
      analyzerId: "ts-adapter",
      version: "0.1.0",
      levels: { astParse: "L1", symbolResolution: "L2", frameworkLinkers: "express+nextjs" },
      source: "adapters/typescript",
    };

    const adapters: IndexingAdaptersPort = {
      indexedAdapters: [adapterMeta],
      typescript: {
        analyzerId: "ts-adapter",
        version: "0.1.0",
        frameworkLinkers: ["express", "nextjs"],
        analyzeProgram(input) {
          return {
            analyzerId: "ts-adapter",
            analyzerVersion: "0.1.0",
            state: "ready",
            capabilities: {
              astParse: true,
              symbolResolution: true,
              containsEdges: true,
              importEdges: true,
              callEdges: true,
              routeDetection: "http-verb-call-pattern",
              frameworkLinkers: ["express", "nextjs"],
            },
            coverageRatio: 1,
            unsupportedConstructs: [],
            warnings: [],
            diagnostics: [],
            nodes: [{ kind: "Workspace", qualifiedName: input.workspaceId }],
            edges: [],
          };
        },
      },
      csharp: {
        analyzerId: "roslyn-worker",
        version: "0.1.0",
        defaultDotnetCommand: "dotnet",
        defaultRequestTimeoutMs: 30_000,
        workerDllRelativePath: "native/roslyn-worker/Causoryn.RoslynWorker.dll",
        async analyzeWorkspace() {
          return {
            analyzerId: "roslyn-worker",
            analyzerVersion: "0.1.0",
            workerAvailable: false,
            state: "partial",
            coverageRatio: 0,
            capabilities: {
              astParse: false,
              symbolResolution: false,
              containsEdges: false,
              callEdges: false,
              importEdges: false,
              routeDetection: "worker-unavailable",
              frameworkLinkers: false,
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
      python: {
        analyzerId: "python-worker",
        version: "0.1.0",
        defaultPythonCommand: "",
        defaultRequestTimeoutMs: 30_000,
        defaultResponseMaxChars: 64 * 1024 * 1024,
        workerScriptRelativePath: "native/python-worker/worker.py",
        async analyzeWorkspace() {
          return {
            analyzerId: "python-worker",
            analyzerVersion: "0.1.0",
            workerAvailable: true,
            state: "ready",
            coverageRatio: 1,
            capabilities: {
              astParse: true,
              symbolResolution: true,
              containsEdges: true,
              callEdges: true,
              importEdges: true,
              routeDetection: "decorator",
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
        analyzerId: "go-worker",
        version: "0.1.0",
        defaultGoBinaryPath: "go",
        defaultRequestTimeoutMs: 120_000,
        workerDirRelativePath: "native/go-worker",
        async analyzeWorkspace() {
          return {
            analyzerId: "go-worker",
            analyzerVersion: "0.1.0",
            workerAvailable: true,
            state: "ready",
            coverageRatio: 1,
            capabilities: {
              astParse: true,
              symbolResolution: false,
              containsEdges: true,
              callEdges: true,
              importEdges: true,
              routeDetection: "http",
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
      rust: {
        analyzerId: "rust-worker",
        version: "0.1.0",
        workerBinaryName: "causoryn-rust-worker",
        defaultRequestTimeoutMs: 30_000,
        defaultResponseMaxChars: 64 * 1024 * 1024,
        defaultCargoBuildTimeoutMs: 600_000,
        defaultWorkerDir: () => "native/rust-worker/target/debug",
        async analyzeWorkspace() {
          return {
            analyzerId: "rust-worker",
            analyzerVersion: "0.1.0",
            workerAvailable: true,
            state: "ready",
            coverageRatio: 1,
            capabilities: {
              astParse: true,
              symbolResolution: false,
              containsEdges: true,
              callEdges: true,
              importEdges: true,
              routeDetection: "attr",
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
      java: unavailableTreeSitterPort("java"),
      kotlin: unavailableTreeSitterPort("kotlin"),
      php: unavailableTreeSitterPort("php"),
      contracts: {
        analyzerId: "contracts-index",
        version: "0.1.0",
        indexContracts() {
          return {
            analyzerId: "contracts-index",
            analyzerVersion: "0.1.0",
            nodes: [],
            edges: [],
            diagnostics: [],
            notes: [],
            stats: { specFilesParsed: 0, contracts: 0, edges: 0, anchors: 0, truncated: false },
          };
        },
      },
    };

    expect(adapters.indexedAdapters).toHaveLength(1);
    expect(adapters.typescript.analyzeProgram({ workspaceId: "ws-1", rootDir: "/repo", sources: [] }).nodes).toHaveLength(1);
    expect(
      adapters.contracts.indexContracts({ workspaceId: "ws-1", specFiles: [], sourceFiles: [], symbols: [] }).stats
        .truncated,
    ).toBe(false);

    // Ensure GraphRepository and SymbolSearchStore types are exported and usable
    const _repoTypeCheck: GraphRepository | null = null;
    const _ftsTypeCheck: SymbolSearchStore | null = null;
    expect(_repoTypeCheck).toBeNull();
    expect(_ftsTypeCheck).toBeNull();
  });
});
