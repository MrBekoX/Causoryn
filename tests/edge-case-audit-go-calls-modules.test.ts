/**
 * Spec-grounded edge-case mock project tests for Go calls, packages, modules,
 * go.work, dot imports, generics, build tags/GOOS suffixes, init(), embedding,
 * method sets, and documented non-goals (Causoryn 0.6.0 audit).
 *
 * Drives the real indexing pipeline (`IndexService.runIndexAsync` ->
 * `adapters/go` -> freshly built `native/go-worker` -> `createSnapshot`).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { GraphEdge, GraphNode, SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { IndexService } from "@causoryn/indexing";
import { createDefaultIndexingAdapters } from "@causoryn/mcp-server";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GO_WORKER_DIR = path.join(REPO_ROOT, "native", "go-worker");
const GO_BINARY = process.env["CAUSORYN_GO_BINARY"]?.trim() || "go";
const goAvailable =
  spawnSync(GO_BINARY, ["version"], { encoding: "utf8", shell: false }).status === 0;

const tempRoots: string[] = [];
let goWorkerBinary = "";

afterAll(() => {
  for (const root of tempRoots.splice(0)) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {
      // Windows Defender / OS may briefly hold the temp go-worker.exe handle.
    }
  }
}, 30_000);

function buildFreshGoWorker(): string {
  const binRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-go-bin-"));
  tempRoots.push(binRoot);
  const binPath = path.join(
    binRoot,
    process.platform === "win32" ? "go-worker-audit.exe" : "go-worker-audit",
  );
  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GOTOOLCHAIN: "local",
    GOWORK: "off",
    GOPROXY: "off",
    CGO_ENABLED: "0",
  };
  let build = spawnSync(GO_BINARY, ["build", "-o", binPath, "./cmd/worker"], {
    cwd: GO_WORKER_DIR,
    env: baseEnv,
    encoding: "utf8",
    shell: false,
    timeout: 300_000,
  });
  if (build.status !== 0 && /Access is denied/i.test(build.stderr)) {
    build = spawnSync(GO_BINARY, ["build", "-o", binPath, "./cmd/worker"], {
      cwd: GO_WORKER_DIR,
      env: { ...baseEnv, GOCACHE: path.join(binRoot, "gocache") },
      encoding: "utf8",
      shell: false,
      timeout: 300_000,
    });
  }
  if (build.status !== 0 || !existsSync(binPath)) {
    throw new Error(`Failed to build go-worker: ${build.stderr}`);
  }
  return binPath;
}

async function indexGoProject(
  files: Readonly<Record<string, string>>,
): Promise<{ readonly snapshot: SnapshotGraph; readonly warnings: readonly string[] }> {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-go-cm-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-go-cm",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters: createDefaultIndexingAdapters(),
    clock: () => "2026-12-11T00:00:00.000Z",
    limits: { maxFiles: 2_000 },
    go: { goBinaryPath: GO_BINARY, goWorkerBinaryPath: goWorkerBinary },
  });
  const result = await service.runIndexAsync(root);
  return { snapshot: result.snapshot, warnings: result.warnings };
}

function edgesByName(
  snapshot: SnapshotGraph,
  kind: GraphEdge["kind"],
  fromQn: string,
  toQn?: string,
): Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> {
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const matches: Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== kind) continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (from.qualifiedName !== fromQn) continue;
    if (toQn !== undefined && to.qualifiedName !== toQn) continue;
    matches.push({ edge, from, to });
  }
  return matches;
}

describe.skipIf(!goAvailable)(
  "Go edge-case audit: generics, go.work, dot imports, build tags, embedding, method sets",
  { timeout: 300_000 },
  () => {
    beforeAll(() => {
      goWorkerBinary = buildFreshGoWorker();
    }, 300_000);

    /**
     * GO-02 — Go 1.18+ generic function calls Foo[int](x), Pair[string, int](a, b),
     * and cross-package shared.Map[int, string](xs)
     * Spec: Go Language Specification — Instantiations & Calls
     * https://go.dev/ref/spec#Instantiations · https://go.dev/ref/spec#Calls
     */
    it("GAP: GO-02 resolves explicit Go generic function calls (IndexExpr / IndexListExpr) as verified", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/calc\n\ngo 1.25\n",
        "shared/map.go": [
          "package shared",
          "",
          "func Map[A, B any](v A) B {",
          "\tvar zero B",
          "\treturn zero",
          "}",
          "",
        ].join("\n"),
        "calc.go": [
          "package calc",
          "",
          'import "example.com/calc/shared"',
          "",
          "func Identity[T any](v T) T { return v }",
          "func Pair[A, B any](a A, b B) {}",
          "",
          "func Run() {",
          "\t_ = Identity[int](1)",
          '\tPair[string, int]("a", 2)',
          "\t_ = shared.Map[int, string](1)",
          "}",
          "",
        ].join("\n"),
      });

      const toIdentity = edgesByName(snapshot, "CALLS", "calc.Run", "calc.Identity");
      const toPair = edgesByName(snapshot, "CALLS", "calc.Run", "calc.Pair");
      const toMap = edgesByName(snapshot, "CALLS", "calc.Run", "shared.Map");

      expect(toIdentity, "Identity[int](1) must resolve to calc.Identity").toHaveLength(1);
      expect(toIdentity[0]?.edge.resolution).toBe("verified");
      expect(toPair, "Pair[string, int] must resolve to calc.Pair").toHaveLength(1);
      expect(toPair[0]?.edge.resolution).toBe("verified");
      expect(toMap, "shared.Map[int, string] must resolve to shared.Map").toHaveLength(1);
      expect(toMap[0]?.edge.resolution).toBe("verified");
    });

    /**
     * GO-03a — Dot-imported function calls & dot-imported struct embedding
     * Spec: Go Language Specification — Import Declarations
     * https://go.dev/ref/spec#Import_declarations
     */
    it("GAP: GO-03a resolves bare calls and embedded types brought into file block via dot import", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/app\n\ngo 1.25\n",
        "shared/util.go": [
          "package shared",
          "",
          "type Base struct{}",
          "",
          "func Help() {}",
          "",
        ].join("\n"),
        "cmd/api/main.go": [
          "package main",
          "",
          'import . "example.com/app/shared"',
          "",
          "type Service struct {",
          "\tBase",
          "}",
          "",
          "func main() {",
          "\tHelp()",
          "}",
          "",
        ].join("\n"),
      });

      const dotCall = edgesByName(snapshot, "CALLS", "main.main", "shared.Help");
      expect(
        dotCall,
        'Bare call Help() with `import . "example.com/app/shared"` must resolve to shared.Help (not unresolved)',
      ).toHaveLength(1);
      expect(["verified", "heuristic"]).toContain(dotCall[0]?.edge.resolution);

      const dotEmbed = edgesByName(snapshot, "INHERITS", "main.Service", "shared.Base");
      expect(
        dotEmbed,
        'Embedded Base with `import . "example.com/app/shared"` must emit INHERITS to shared.Base',
      ).toHaveLength(1);
    });

    /**
     * GO-03b — Go Workspaces (`go.work`) `use` + `replace` linking local modules
     * Spec: Go Modules Reference — Workspaces (`go.work`)
     * https://go.dev/ref/mod#workspaces
     */
    it("GAP: GO-03b reads go.work workspace directives (use + replace) for multi-module import resolution", async () => {
      const { snapshot } = await indexGoProject({
        "go.work": [
          "go 1.25",
          "",
          "use (",
          "\t./api",
          "\t./shared",
          ")",
          "",
          "replace example.com/legacy => ./shared",
          "",
        ].join("\n"),
        "shared/go.mod": "module example.com/shared\n\ngo 1.25\n",
        "shared/util.go": "package shared\n\nfunc Help() {}\n",
        "api/go.mod": "module example.com/api\n\ngo 1.25\n",
        "api/main.go": [
          "package main",
          "",
          'import "example.com/legacy"',
          "",
          "func main() {",
          "\tshared.Help()",
          "}",
          "",
        ].join("\n"),
      });

      const workImport = edgesByName(snapshot, "IMPORTS", "api/main.go", "shared/util.go");
      expect(
        workImport,
        "go.work replace `example.com/legacy => ./shared` must resolve api/main.go IMPORTS to shared/util.go",
      ).toHaveLength(1);
      expect(workImport[0]?.edge.resolution).toBe("verified");
    });

    /**
     * GO-06 (extra edge case) — Same-package type conversion MyID(x) misclassified as unresolved CALLS
     * Spec: Go Language Specification — Conversions
     * https://go.dev/ref/spec#Conversions
     */
    it("GAP: GO-06 does not emit unresolved CALLS edges for declared same-package type conversions MyID(x)", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/conv\n\ngo 1.25\n",
        "ids.go": [
          "package conv",
          "",
          "type OrderID string",
          "",
          "func Wrap(raw string) OrderID {",
          "\treturn OrderID(raw)",
          "}",
          "",
        ].join("\n"),
      });

      const fakeCall = edgesByName(snapshot, "CALLS", "conv.Wrap", "OrderID");
      expect(
        fakeCall,
        "OrderID(raw) is a Go type conversion to declared type conv.OrderID, not an unresolved function call",
      ).toEqual([]);
    });

    /**
     * GO-07 (regression) — Multi-directory packages, multi-file package calls,
     * separate `package main` isolation, multiple init(), local shadowing, go.mod replace
     * Spec: Go Language Specification #Packages #Declarations_and_scope
     * https://go.dev/ref/spec#Packages · https://go.dev/ref/spec#Declarations_and_scope
     */
    it("GO-07 handles multi-file packages, separate main dirs, multiple init(), local shadowing, and go.mod replace", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": [
          "module example.com/app",
          "",
          "go 1.25",
          "",
          "replace example.com/lib => ./local-lib",
          "",
        ].join("\n"),
        "local-lib/go.mod": "module example.com/lib\n\ngo 1.25\n",
        "local-lib/lib.go": "package lib\n\nfunc Compute() int { return 1 }\n",
        "cmd/api/main.go": [
          "package main",
          "",
          'import "example.com/lib"',
          "",
          "func init() { helper() }",
          "func init() { _ = lib.Compute() }",
          "",
          "func main() {",
          "\thelper()",
          "\tshadow := func() {}",
          "\tshadow()",
          "}",
          "",
          "func shadow() {}",
          "",
        ].join("\n"),
        "cmd/api/helper.go": "package main\n\nfunc helper() {}\n",
        "cmd/worker/main.go": "package main\n\nfunc main() { helper() }\n",
      });

      // Multi-file same-package call cmd/api/main.go -> cmd/api/helper.go is verified
      const apiCalls = edgesByName(snapshot, "CALLS", "main.main", "main.helper").filter(
        ({ from }) => from.location?.relativePath === "cmd/api/main.go",
      );
      expect(apiCalls).toHaveLength(1);
      expect(apiCalls[0]?.edge.resolution).toBe("verified");

      // Separate `package main` directory cmd/worker MUST NOT resolve to cmd/api/helper.go
      const workerCrossCalls = edgesByName(snapshot, "CALLS", "main.main", "main.helper").filter(
        ({ from }) => from.location?.relativePath === "cmd/worker/main.go",
      );
      expect(workerCrossCalls).toEqual([]);

      // Local variable `shadow := func(){}` hides package-level `func shadow()` -> unresolved
      const shadowPkgCalls = edgesByName(snapshot, "CALLS", "main.main", "main.shadow");
      expect(shadowPkgCalls).toEqual([]);

      // go.mod local replace resolves verified CALLS & IMPORTS
      const libCall = edgesByName(snapshot, "CALLS", "main.init", "lib.Compute");
      expect(libCall).toHaveLength(1);
      expect(libCall[0]?.edge.resolution).toBe("verified");
    });

    /**
     * GO-08 (regression) — Build tags, GOOS suffixes, go1.N narrowing, never-built `_` file,
     * struct/interface embedding (including generic Base[int] and predeclared error), and cyclomatic (XL-01 Go)
     * Spec: https://pkg.go.dev/go/build#hdr-Build_Constraints · https://go.dev/ref/spec#Struct_types
     */
    it("GO-08 handles build constraints, GOOS suffixes, never-built files, struct/interface embedding, and cyclomatic complexity", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/sys\n\ngo 1.25\n",
        "sys_linux.go": [
          "package sys",
          "",
          "func platformHook() {}",
          "func linuxEntry() { platformHook() }",
          "",
        ].join("\n"),
        "sys_windows.go": [
          "package sys",
          "",
          "func platformHook() {}",
          "",
        ].join("\n"),
        "common.go": [
          "//go:build go1.21",
          "",
          "package sys",
          "",
          "type Base[T any] struct{}",
          "type Derived struct {",
          "\t*Base[int]",
          "\terror",
          "}",
          "",
          "func Entry(x int) int {",
          "\tplatformHook()",
          "\tif x > 0 && x < 10 {",
          "\t\tfor i := 0; i < x; i++ {",
          "\t\t\tswitch i {",
          "\t\t\tcase 1, 2:",
          "\t\t\t\treturn i",
          "\t\t\tdefault:",
          "\t\t\t\tcontinue",
          "\t\t\t}",
          "\t\t}",
          "\t}",
          "\treturn 0",
          "}",
          "",
        ].join("\n"),
        "_ignored.go": "package sys\n\nfunc deadCaller() { _ = Entry(1) }\n",
      });

      // Exclusive GOOS suffix: sys_linux.go -> sys_linux.go platformHook stays verified
      const linuxCall = edgesByName(snapshot, "CALLS", "sys.linuxEntry", "sys.platformHook");
      expect(linuxCall).toHaveLength(1);
      expect(linuxCall[0]?.edge.resolution).toBe("verified");

      // Ungated common.go (go1.21 dropped under go 1.25) -> competing linux/windows hooks -> heuristic
      const commonHooks = edgesByName(snapshot, "CALLS", "sys.Entry", "sys.platformHook");
      expect(commonHooks.length).toBeGreaterThanOrEqual(2);
      expect(commonHooks.every(({ edge }) => edge.resolution === "heuristic")).toBe(true);

      // Never-built `_ignored.go`: CALLS from it capped at heuristic
      const ignoredCall = edgesByName(snapshot, "CALLS", "sys.deadCaller", "sys.Entry");
      expect(ignoredCall).toHaveLength(1);
      expect(ignoredCall[0]?.edge.resolution).toBe("heuristic");

      // Struct embedding: Derived -> Base (generic unwrapped, verified) and -> error (heuristic)
      const baseEmbed = edgesByName(snapshot, "INHERITS", "sys.Derived", "sys.Base");
      expect(baseEmbed).toHaveLength(1);
      expect(baseEmbed[0]?.edge.resolution).toBe("verified");
      const errEmbed = edgesByName(snapshot, "INHERITS", "sys.Derived", "error");
      expect(errEmbed).toHaveLength(1);
      expect(errEmbed[0]?.edge.resolution).toBe("heuristic");

      // Cyclomatic complexity of sys.Entry: 1 + if + && + for + case(1,2) = 5 (default does not count)
      const entryNode = snapshot.nodes.find((node) => node.qualifiedName === "sys.Entry");
      expect(entryNode?.attributes["cyclomatic"]).toBe(5);
    });

    /**
     * GO-05 — Documented intentional non-goals: receiver method dispatch (`symbolResolution: false`),
     * unique-method-name heuristic (including stdlib collision hazard), multi-type ambiguity -> unresolved,
     * and no IMPLEMENTS edges without go/types.
     * Spec: https://go.dev/ref/spec#Method_sets ; Causoryn docs/en/language-analyzers.md:24, 157
     */
    it("NON-GOAL: GO-05 keeps receiver method calls heuristic/unresolved and emits no IMPLEMENTS edges", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/cache\n\ngo 1.25\n",
        "cache.go": [
          "package cache",
          "",
          'import "bytes"',
          "",
          "type Runner interface { Run() }",
          "type MyCache struct{}",
          "type WorkerA struct{}",
          "type WorkerB struct{}",
          "",
          "func (c *MyCache) Reset() {}",
          "func (a *WorkerA) Run() {}",
          "func (b *WorkerB) Run() {}",
          "",
          "func Probe(a *WorkerA) {",
          "\tvar buf bytes.Buffer",
          "\tbuf.Reset()",
          "\ta.Run()",
          "}",
          "",
        ].join("\n"),
      });

      // Unique method name heuristic (even on bytes.Buffer) MUST NOT claim verified
      const resetEdge = edgesByName(snapshot, "CALLS", "cache.Probe", "cache.MyCache.Reset");
      expect(resetEdge).toHaveLength(1);
      expect(resetEdge[0]?.edge.resolution).toBe("heuristic");

      // Ambiguous method name across WorkerA and WorkerB -> unresolved with candidates
      const runEdges = edgesByName(snapshot, "CALLS", "cache.Probe", "a.Run");
      expect(runEdges).toHaveLength(1);
      expect(runEdges[0]?.edge.resolution).toBe("unresolved");
      expect(runEdges[0]?.edge.ambiguity?.candidates).toEqual([
        "cache.WorkerA.Run",
        "cache.WorkerB.Run",
      ]);

      // Interface satisfaction (IMPLEMENTS) is a documented non-goal without go/types
      expect(snapshot.edges.filter((edge) => edge.kind === "IMPLEMENTS")).toEqual([]);
    });
  },
);
