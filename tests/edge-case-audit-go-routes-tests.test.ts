/**
 * Spec-grounded edge-case mock project tests for Go HTTP routes
 * (Go 1.22+ ServeMux patterns, gin/echo/chi/gorilla groups & chaining) and
 * Go test discovery (Test/Fuzz/Example/TestMain/subtests/go.mod ignore)
 * (Causoryn 0.6.0 audit).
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
  const binRoot = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-go-rt-bin-"));
  tempRoots.push(binRoot);
  const binPath = path.join(
    binRoot,
    process.platform === "win32" ? "go-worker-audit-rt.exe" : "go-worker-audit-rt",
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
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-audit-go-rt-"));
  tempRoots.push(root);
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = path.join(root, ...relPath.split("/"));
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  const service = new IndexService({
    workspaceId: "ws-audit-go-rt",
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
  fromQn?: string,
  toQn?: string,
): Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> {
  const nodeById = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const matches: Array<{ readonly edge: GraphEdge; readonly from: GraphNode; readonly to: GraphNode }> = [];
  for (const edge of snapshot.edges) {
    if (edge.kind !== kind) continue;
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (fromQn !== undefined && from.qualifiedName !== fromQn) continue;
    if (toQn !== undefined && to.qualifiedName !== toQn) continue;
    matches.push({ edge, from, to });
  }
  return matches;
}

describe.skipIf(!goAvailable)(
  "Go edge-case audit: ServeMux 1.22, router groups, TestMain, Fuzz, Example, subtests",
  { timeout: 300_000 },
  () => {
    beforeAll(() => {
      goWorkerBinary = buildFreshGoWorker();
    }, 300_000);

    /**
     * GO-01a — Go 1.22+ net/http.ServeMux enhanced method & wildcard patterns
     * Spec: https://pkg.go.dev/net/http#hdr-Patterns-ServeMux
     *       https://go.dev/blog/routing-enhancements
     */
    it("GAP: GO-01a models Go 1.22+ ServeMux method/wildcard patterns (`GET /orders/{id}`, `POST /orders`, `GET /{$}`)", async () => {
      const { snapshot, warnings } = await indexGoProject({
        "go.mod": "module example.com/srv\n\ngo 1.25\n",
        "main.go": [
          "package main",
          "",
          'import "net/http"',
          "",
          "func getOrder(w http.ResponseWriter, r *http.Request) {}",
          "func createOrder(w http.ResponseWriter, r *http.Request) {}",
          "func rootIndex(w http.ResponseWriter, r *http.Request) {}",
          "",
          "func main() {",
          "\tmux := http.NewServeMux()",
          '\tmux.HandleFunc("GET /orders/{id}", getOrder)',
          '\thttp.HandleFunc("POST /orders", createOrder)',
          '\tmux.HandleFunc("GET /{$}", rootIndex)',
          "}",
          "",
        ].join("\n"),
      });

      const getRoute = edgesByName(snapshot, "ROUTES_TO", "GET /orders/{id}", "main.getOrder");
      const postRoute = edgesByName(snapshot, "ROUTES_TO", "POST /orders", "main.createOrder");
      const hasWarning = warnings.some((warning) => /ServeMux|pattern|route/i.test(warning));

      expect(
        (getRoute.length === 1 && postRoute.length === 1) || hasWarning,
        "Go 1.22+ ServeMux method-prefixed patterns must emit Endpoint+ROUTES_TO or an explicit warning (not silently drop)",
      ).toBe(true);
    });

    /**
     * GO-01b (extra edge case) — Chained gin/echo Group registration `r.Group("/api").GET("/orders", h)`
     * Spec: Gin RouterGroup.Group / Echo Echo.Group (idiomatic chained registration)
     * Source: native/go-worker/internal/analyze/routes.go:124
     */
    it("GAP: GO-01b models chained gin/echo Group calls (`r.Group('/api').GET('/orders', h)`) or warns explicitly", async () => {
      const { snapshot, warnings } = await indexGoProject({
        "go.mod": "module example.com/api\n\ngo 1.25\n",
        "main.go": [
          "package main",
          "",
          "import (",
          '\t"github.com/gin-gonic/gin"',
          '\t"github.com/labstack/echo/v4"',
          ")",
          "",
          "func listOrders(c *gin.Context) {}",
          "func createItem(c echo.Context) error { return nil }",
          "",
          "func main() {",
          "\tr := gin.New()",
          '\tr.Group("/api").GET("/orders", listOrders)',
          "\te := echo.New()",
          '\te.Group("/v1").POST("/items", createItem)',
          "}",
          "",
        ].join("\n"),
      });

      const ginRoute = edgesByName(snapshot, "ROUTES_TO", "GET /api/orders", "main.listOrders");
      const echoRoute = edgesByName(snapshot, "ROUTES_TO", "POST /v1/items", "main.createItem");
      const hasWarning = warnings.some((warning) => /group|chain|route/i.test(warning));

      expect(
        (ginRoute.length === 1 && echoRoute.length === 1) || hasWarning,
        "Chained r.Group('/api').GET('/orders', h) and e.Group('/v1').POST('/items', h) must emit Endpoint+ROUTES_TO or explicit warning",
      ).toBe(true);
    });

    /**
     * GO-09 (audit A-14) — Go TestMain with `go m.Run()` or `if false && m.Run() == 0`
     * Spec: https://pkg.go.dev/testing#hdr-Main (`TestMain` must unconditionally invoke m.Run)
     * Source: native/go-worker/internal/analyze/testmain.go:175-177, 189-209
     */
    it("GAP: GO-09 caps tests to Function (goTestCandidate) when TestMain uses short-circuited `false && m.Run()` or `go m.Run()`", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/tm\n\ngo 1.25\n",
        "shortcircuit/pkg_test.go": [
          "package shortcircuit",
          "",
          'import "testing"',
          "",
          "func TestMain(m *testing.M) {",
          "\tif false && m.Run() == 0 {",
          "\t}",
          "}",
          "",
          "func TestNeverRuns(t *testing.T) {}",
          "",
        ].join("\n"),
        "goroutine/pkg_test.go": [
          "package goroutine",
          "",
          'import "testing"',
          "",
          "func TestMain(m *testing.M) {",
          "\tgo m.Run()",
          "}",
          "",
          "func TestRacyRun(t *testing.T) {}",
          "",
        ].join("\n"),
      });

      const testNodes = snapshot.nodes
        .filter((node) => node.kind === "Test")
        .map((node) => node.qualifiedName);
      expect(
        testNodes,
        "Neither short-circuited `false && m.Run()` nor `go m.Run()` proves tests execute; both must stay Function with goTestCandidate",
      ).toEqual([]);
    });

    /**
     * GO-10 (regression) — Proven gin/echo/chi/gorilla router groups, helper functions,
     * in-house false-positive rejection, `_test.go` route suppression, and duplicate caps
     * Spec: native/go-worker/PROTOCOL.md §3 Route detection
     */
    it("GO-10 resolves gin/echo/chi/gorilla groups and helpers while rejecting in-house types and test-file routes", async () => {
      const { snapshot, warnings } = await indexGoProject({
        "go.mod": "module example.com/web\n\ngo 1.25\n",
        "server.go": [
          "package main",
          "",
          "import (",
          '\t"net/http"',
          '\t"github.com/gin-gonic/gin"',
          '\t"github.com/go-chi/chi/v5"',
          '\t"github.com/gorilla/mux"',
          '\t"github.com/labstack/echo/v4"',
          ")",
          "",
          "func mw(c *gin.Context) {}",
          "func listUsers(c *gin.Context) {}",
          "func echoPing(c echo.Context) error { return nil }",
          "func chiItems(w http.ResponseWriter, r *http.Request) {}",
          "func gorillaOrder(w http.ResponseWriter, r *http.Request) {}",
          "",
          "type FakeClient struct{}",
          "func (FakeClient) GET(p string, h func(*gin.Context)) {}",
          "",
          "func mountUsers(g *gin.RouterGroup) {",
          '\tg.GET("/users", mw, listUsers)',
          "}",
          "",
          "func setup(client FakeClient) {",
          "\tr := gin.Default()",
          '\tapi := r.Group("/api")',
          "\tmountUsers(api)",
          '\tclient.GET("/not-a-route", listUsers)',
          "",
          "\te := echo.New()",
          '\tv1 := e.Group("/v1")',
          '\tv1.GET("/ping", echoPing)',
          "",
          "\tc := chi.NewRouter()",
          '\tc.Route("/items", func(sub chi.Router) {',
          '\t\tsub.Get("/all", chiItems)',
          "\t})",
          "",
          "\tm := mux.NewRouter()",
          '\tsub := m.PathPrefix("/orders").Subrouter()',
          '\tsub.HandleFunc("/{id}", gorillaOrder).Methods("GET", "DELETE")',
          "}",
          "",
        ].join("\n"),
        "server_test.go": [
          "package main",
          "",
          'import "net/http"',
          "",
          "func registerInTest() {",
          '\thttp.HandleFunc("/test-only", chiItems)',
          "}",
          "",
        ].join("\n"),
      });

      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /api/users", "main.listUsers")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /v1/ping", "main.echoPing")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /items/all", "main.chiItems")[0]?.edge.resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "GET /orders/{id}", "main.gorillaOrder")[0]?.edge
          .resolution,
      ).toBe("verified");
      expect(
        edgesByName(snapshot, "ROUTES_TO", "DELETE /orders/{id}", "main.gorillaOrder")[0]?.edge
          .resolution,
      ).toBe("verified");

      // In-house client and _test.go registration MUST NOT emit Endpoint nodes
      const endpoints = snapshot.nodes
        .filter((node) => node.kind === "Endpoint")
        .map((node) => node.qualifiedName);
      expect(endpoints).not.toContain("GET /not-a-route");
      expect(endpoints).not.toContain("* /test-only");
      expect(warnings.some((warning) => warning.includes("server_test.go"))).toBe(true);
    });

    /**
     * GO-11 (regression) — TestXxx, FuzzXxx, aliased testing import, subtests (`t.Run`),
     * external `_test` package, early-exit TestMain, BenchmarkXxx, and Go 1.25 `go.mod ignore`
     * Spec: https://pkg.go.dev/testing · https://go.dev/ref/mod
     */
    it("GO-11 handles Test/Fuzz/subtests/external test pkg/Benchmark/TestMain early exit and go.mod ignore", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": ["module example.com/math", "", "go 1.25", "", "ignore ./legacy", ""].join("\n"),
        "calc/calc.go": "package calc\n\nfunc Add(a, b int) int { return a + b }\n",
        "calc/calc_test.go": [
          "package calc_test",
          "",
          'import tpkg "testing"',
          'import "example.com/math/calc"',
          "",
          "func TestAdd(t *tpkg.T) {",
          '\tt.Run("positive", func(t *tpkg.T) {',
          "\t\t_ = calc.Add(1, 2)",
          "\t})",
          "}",
          "",
          "func FuzzAdd(f *tpkg.F) {",
          "\t_ = calc.Add(1, 2)",
          "}",
          "",
          "func BenchmarkAdd(b *tpkg.B) {",
          "\t_ = calc.Add(1, 2)",
          "}",
          "",
        ].join("\n"),
        "early/early_test.go": [
          "package early",
          "",
          'import ("os"; "testing")',
          "",
          "func TestMain(m *testing.M) {",
          '\tif os.Getenv("SKIP") != "" { os.Exit(0) }',
          "\tos.Exit(m.Run())",
          "}",
          "",
          "func TestMaybeSkipped(t *testing.T) {}",
          "",
        ].join("\n"),
        "legacy/old_test.go": [
          "package legacy",
          "",
          'import "testing"',
          "",
          "func TestIgnoredByGoMod(t *testing.T) {}",
          "",
        ].join("\n"),
      });

      const testQns = new Set(
        snapshot.nodes.filter((node) => node.kind === "Test").map((node) => node.qualifiedName),
      );
      expect(testQns.has("calc_test.TestAdd")).toBe(true);
      expect(testQns.has("calc_test.FuzzAdd")).toBe(true);
      expect(testQns.has("calc_test.BenchmarkAdd")).toBe(false);
      expect(testQns.has("early.TestMaybeSkipped")).toBe(false);
      expect(testQns.has("legacy.TestIgnoredByGoMod")).toBe(false);

      // Subtest call inside t.Run attributes TESTS edge from calc_test.TestAdd -> calc.Add (verified)
      const subtestEdge = edgesByName(snapshot, "TESTS", "calc_test.TestAdd", "calc.Add");
      expect(subtestEdge).toHaveLength(1);
      expect(subtestEdge[0]?.edge.resolution).toBe("verified");

      // Capped tests retain goTestCandidate attribute on Function nodes
      const earlyFn = snapshot.nodes.find(
        (node) => node.kind === "Function" && node.qualifiedName === "early.TestMaybeSkipped",
      );
      expect(typeof earlyFn?.attributes["goTestCandidate"]).toBe("string");
      const legacyFn = snapshot.nodes.find(
        (node) => node.kind === "Function" && node.qualifiedName === "legacy.TestIgnoredByGoMod",
      );
      expect(typeof legacyFn?.attributes["goTestCandidate"]).toBe("string");
    });

    /**
     * GO-04 — Executable ExampleXxx() with `// Output:` (documented intentional non-goal)
     * Spec: https://pkg.go.dev/testing#hdr-Examples ; Causoryn native/go-worker/PROTOCOL.md:384
     */
    it("NON-GOAL: GO-04 keeps ExampleAdd() as a Function node while preserving its CALLS edge to Add", async () => {
      const { snapshot } = await indexGoProject({
        "go.mod": "module example.com/ex\n\ngo 1.25\n",
        "math.go": "package math\n\nfunc Add(a, b int) int { return a + b }\n",
        "math_test.go": [
          "package math_test",
          "",
          'import ("fmt"; "example.com/ex")',
          "",
          "func ExampleAdd() {",
          "\tfmt.Println(math.Add(1, 2))",
          "\t// Output: 3",
          "}",
          "",
        ].join("\n"),
      });

      const exampleNode = snapshot.nodes.find(
        (node) => node.qualifiedName === "math_test.ExampleAdd",
      );
      expect(exampleNode?.kind).toBe("Function");
      const callToAdd = edgesByName(snapshot, "CALLS", "math_test.ExampleAdd", "math.Add");
      expect(callToAdd).toHaveLength(1);
      expect(callToAdd[0]?.edge.resolution).toBe("verified");
    });
  },
);
