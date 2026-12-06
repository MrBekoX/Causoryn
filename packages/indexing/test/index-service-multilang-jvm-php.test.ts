import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTreeSitterAdapters } from "@causoryn/adapter-jvm-php";
import { snapshotCanonicalJson, type SnapshotGraph } from "@causoryn/domain";
import type { IndexingAdaptersPort } from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { isCargoAvailable } from "../../../adapters/rust/src/cargo.js";
import { IndexService, buildIndexedAdapters } from "../src/index.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * Java, Kotlin and PHP in the mixed-language index, with the REAL tree-sitter worker.
 *
 * The three languages are analyzed by a worker that ships with Causoryn, so the first block needs
 * no toolchain at all: every sidecar command is pointed at something that does not exist, and the
 * index of a Java + Kotlin + PHP workspace is still `ready`. The second block adds the five older
 * languages (their sidecars need Python, Go, Cargo and .NET) and checks that all eight languages
 * land in ONE snapshot: no dangling edge, every verified edge with evidence, a fingerprint that
 * names every analyzer, and the same canonical export from two independent runs.
 *
 * The fixtures are read only; temporary roots live under the system temp directory and are removed.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const fixture = (name: string): string => path.join(REPO_ROOT, "examples", name);
const FIXED_NOW = "2026-12-06T00:00:00.000Z";
const GO_BINARY = process.env["CAUSORYN_GO_BINARY"]?.trim() || "go";

function copyTree(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const source = path.join(srcDir, entry.name);
    const target = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyTree(source, target);
    else if (entry.isFile()) copyFileSync(source, target);
  }
}

/** Every fixture goes into its own sub directory (the file systems of Windows and macOS ignore case). */
function makeRoot(sub: readonly (readonly [string, string])[]): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "causoryn-jvm-php-mixed-")));
  for (const [dir, name] of sub) copyTree(fixture(name), path.join(root, dir));
  return root;
}

function realTreeSitterAdapters(): IndexingAdaptersPort {
  const base = createTestIndexingAdapters();
  const treeSitter = createTreeSitterAdapters();
  const ports = { ...base, java: treeSitter.java, kotlin: treeSitter.kotlin, php: treeSitter.php };
  return { ...ports, indexedAdapters: buildIndexedAdapters(ports) };
}

interface ServiceConfig {
  readonly missingToolchains?: boolean;
}

function makeService(root: string, repository: InMemoryGraphRepository, config: ServiceConfig = {}): IndexService {
  return new IndexService({
    workspaceId: "jvm-php-mixed",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository,
    adapters: realTreeSitterAdapters(),
    clock: () => FIXED_NOW,
    limits: { maxFiles: 50_000 },
    ...(config.missingToolchains === true
      ? {
          python: { pythonCommand: "causoryn-no-such-python" },
          go: { goBinaryPath: "causoryn-no-such-go" },
          rust: { workerDir: path.join(tmpdir(), "causoryn-no-such-rust-worker-dir") },
          csharp: { dotnetCommand: "causoryn-no-such-dotnet" },
        }
      : { go: { goBinaryPath: GO_BINARY } }),
  });
}

function filesOf(snapshot: SnapshotGraph, language: string): string[] {
  return snapshot.nodes
    .filter((node) => node.kind === "File" && node.language === language)
    .map((node) => node.location?.relativePath ?? "")
    .sort();
}

function namesOf(snapshot: SnapshotGraph): Set<string> {
  return new Set(snapshot.nodes.map((node) => node.qualifiedName));
}

function expectNoDanglingEdges(snapshot: SnapshotGraph): void {
  const nodeIds = new Set(snapshot.nodes.map((node) => node.id));
  const evidenceIds = new Set(snapshot.evidence.map((item) => item.id));
  for (const edge of snapshot.edges) {
    expect(nodeIds.has(edge.from), `dangling from: ${edge.id}`).toBe(true);
    expect(nodeIds.has(edge.to), `dangling to: ${edge.id}`).toBe(true);
    if (edge.resolution === "verified") {
      expect(edge.evidenceIds.length, `verified edge without evidence: ${edge.id}`).toBeGreaterThanOrEqual(1);
    }
    for (const id of edge.evidenceIds) expect(evidenceIds.has(id), `unknown evidence: ${id}`).toBe(true);
  }
}

/** `ROUTES_TO` edges of the Java, Kotlin and PHP endpoints as `Endpoint name -> handler name (resolution)`. */
function routeEdges(snapshot: SnapshotGraph): string[] {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const wanted = new Set(["java", "kotlin", "php"]);
  return snapshot.edges
    .filter((edge) => edge.kind === "ROUTES_TO" && wanted.has(byId.get(edge.from)?.language ?? ""))
    .map((edge) => `${byId.get(edge.from)?.qualifiedName ?? "?"} -> ${byId.get(edge.to)?.qualifiedName ?? "?"} (${edge.resolution})`)
    .sort();
}

function testNodeNames(snapshot: SnapshotGraph, language: string): string[] {
  return snapshot.nodes
    .filter((node) => node.kind === "Test" && node.language === language)
    .map((node) => node.qualifiedName)
    .sort();
}

function endpointNames(snapshot: SnapshotGraph, language: string): string[] {
  return snapshot.nodes
    .filter((node) => node.kind === "Endpoint" && node.language === language)
    .map((node) => node.qualifiedName)
    .sort();
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function expectThreeLanguageLayers(snapshot: SnapshotGraph): void {
  const names = namesOf(snapshot);
  // Java: Spring controller, JUnit 5 tests.
  expect(filesOf(snapshot, "java")).toHaveLength(5);
  expect(names.has("shop.orders.OrdersController.list")).toBe(true);
  expect(testNodeNames(snapshot, "java")).toEqual([
    "shop.orders.OrdersServiceTest.createStoresTheItem",
    "shop.orders.OrdersServiceTest.listReturnsWhatWasCreated",
  ]);
  expect(endpointNames(snapshot, "java")).toEqual(["GET /orders", "POST /orders/create"]);
  // Kotlin: Ktor routes are Endpoint nodes without ROUTES_TO, Kotest tests are Test nodes.
  expect(filesOf(snapshot, "kotlin")).toHaveLength(5);
  expect(filesOf(snapshot, "kotlin").some((file) => file.endsWith(".gradle.kts"))).toBe(false);
  expect(endpointNames(snapshot, "kotlin")).toEqual(["GET /health", "GET /orders", "POST /orders/create"]);
  expect(testNodeNames(snapshot, "kotlin")).toEqual([
    "shop.orders.OrdersServiceTest.create stores the item",
    "shop.orders.OrdersServiceTest.listing > list returns what was created",
  ]);
  // PHP: Laravel routes, PHPUnit tests.
  expect(filesOf(snapshot, "php")).toHaveLength(5);
  expect(endpointNames(snapshot, "php")).toEqual(["GET /admin/orders", "GET /health", "GET /orders", "POST /orders"]);
  expect(testNodeNames(snapshot, "php")).toEqual([
    "Tests\\Unit\\OrdersServiceTest.testCreateStoresTheItem",
    "Tests\\Unit\\OrdersServiceTest.testListReturnsWhatWasCreated",
  ]);

  const routes = routeEdges(snapshot);
  // Java and PHP routes are proven; the three Ktor routes and the closure route have no ROUTES_TO.
  expect(routes).toEqual([
    "GET /admin/orders -> App\\Http\\Controllers\\OrdersController.index (verified)",
    "GET /orders -> App\\Http\\Controllers\\OrdersController.index (verified)",
    "GET /orders -> shop.orders.OrdersController.list (verified)",
    "POST /orders -> App\\Http\\Controllers\\OrdersController.store (verified)",
    "POST /orders/create -> shop.orders.OrdersController.create (verified)",
  ]);

  // The three languages keep their fingerprint blocks, and the derived layers moved on.
  const segments = snapshot.meta.analyzerFingerprint.split("|");
  expect(segments[0]).toBe("fp4");
  for (const language of ["java", "kotlin", "php"] as const) {
    expect(segments, language).toContain(`${language}-worker@0.1.0`);
    expect(segments, language).toContain(`${language}state=ready`);
    expect(
      segments.some((segment) => new RegExp(`^${language}opts=[0-9a-f]{16}$`).test(segment)),
      language,
    ).toBe(true);
  }
  expect(segments.at(-1)).toMatch(/^derive=.*modules2/);

  // The Package layer reads Maven, Gradle and Composer manifests.
  const packages = snapshot.nodes
    .filter((node) => node.kind === "Package")
    .map((node) => `${String(node.attributes["name"])} (${(node.attributes["ecosystems"] as string[]).join(",")})`)
    .sort();
  expect(packages).toEqual(
    expect.arrayContaining([
      "fixture-java-app (maven)",
      "fixture-kotlin-app (gradle)",
      "shop/fixture-php-app (composer)",
    ]),
  );
}

describe("Java, Kotlin and PHP index with no toolchain on the machine", () => {
  let first: Awaited<ReturnType<IndexService["runIndexAsync"]>> | null = null;
  let secondCanonical = "";

  beforeAll(async () => {
    const root = makeRoot([
      ["java", "fixture-java-app"],
      ["kotlin", "fixture-kotlin-app"],
      ["php", "fixture-php-app"],
    ]);
    roots.push(root);
    first = await makeService(root, new InMemoryGraphRepository(), { missingToolchains: true }).runIndexAsync(root);
    const second = await makeService(root, new InMemoryGraphRepository(), { missingToolchains: true }).runIndexAsync(root);
    secondCanonical = snapshotCanonicalJson(second.snapshot);
  }, 240_000);

  it("publishes one ready snapshot although every sidecar command is missing", () => {
    expect(first).not.toBeNull();
    const run = first as NonNullable<typeof first>;
    expect(run.published).toBe(true);
    expect(run.snapshot.meta.state).toBe("ready");
    expect(run.warnings.filter((warning) => /unavailable|fall/i.test(warning))).toEqual([]);
  });

  it("carries the Java, Kotlin and PHP layers (routes, tests, fingerprint, packages) in that snapshot", () => {
    const run = first as NonNullable<typeof first>;
    expectThreeLanguageLayers(run.snapshot);
  });

  it("has no dangling edge and gives every verified edge evidence", () => {
    expectNoDanglingEdges((first as NonNullable<typeof first>).snapshot);
  });

  it("exports the same canonical JSON from two independent runs", () => {
    const canonical = snapshotCanonicalJson((first as NonNullable<typeof first>).snapshot);
    expect(canonical.length).toBeGreaterThan(0);
    expect(secondCanonical).toBe(canonical);
  });
});

/* ------------------------------------------------------------------ */
/* All eight languages: the five older languages need their toolchains */
/* (Python, Go, Cargo and the .NET 10 runtime), the three new ones do  */
/* not.                                                                */
/* ------------------------------------------------------------------ */

const pythonAvailable = spawnSync("python", ["--version"], { encoding: "utf8", shell: false }).status === 0;
const goAvailable = spawnSync(GO_BINARY, ["version"], { encoding: "utf8", shell: false }).status === 0;
const dotnetRuntimes = spawnSync("dotnet", ["--list-runtimes"], { encoding: "utf8", shell: false });
const dotnetAvailable =
  dotnetRuntimes.status === 0 && /^Microsoft\.NETCore\.App 10\./m.test(dotnetRuntimes.stdout ?? "");
const olderToolchainsAvailable = pythonAvailable && goAvailable && dotnetAvailable && isCargoAvailable();
if (!olderToolchainsAvailable) {
  console.error(
    "[index-service-multilang-jvm-php] the eight-language block needs Python, Go, Cargo and the .NET 10 runtime; it is reported as skipped on this machine",
  );
}

describe.skipIf(!olderToolchainsAvailable)("all eight languages in one snapshot", () => {
  let run: Awaited<ReturnType<IndexService["runIndexAsync"]>> | null = null;
  let secondCanonical = "";

  beforeAll(async () => {
    const root = makeRoot([
      ["ts", "fixture-ts-orders"],
      ["cs", "fixture-csharp-orders"],
      ["py", "fixture-python-app"],
      ["go", "fixture-go-app"],
      ["rs", "fixture-rust-app"],
      ["java", "fixture-java-app"],
      ["kotlin", "fixture-kotlin-app"],
      ["php", "fixture-php-app"],
    ]);
    roots.push(root);
    run = await makeService(root, new InMemoryGraphRepository()).runIndexAsync(root);
    const second = await makeService(root, new InMemoryGraphRepository()).runIndexAsync(root);
    secondCanonical = snapshotCanonicalJson(second.snapshot);
  }, 600_000);

  it("holds the layers of all eight languages in one ready snapshot", () => {
    const result = run as NonNullable<typeof run>;
    expect(result.published).toBe(true);
    expect(result.snapshot.meta.state).toBe("ready");
    for (const [language, count] of [
      ["csharp", 4],
      ["python", 3],
      ["go", 3],
      ["rust", 3],
      ["java", 5],
      ["kotlin", 5],
      ["php", 5],
    ] as const) {
      expect(filesOf(result.snapshot, language), language).toHaveLength(count);
    }
    expect(filesOf(result.snapshot, "typescript").length).toBeGreaterThan(0);

    const names = namesOf(result.snapshot);
    expect(names.has("OrdersService.create")).toBe(true);
    expect(names.has("Causoryn.Fixture.Orders.Services.OrdersService.Create")).toBe(true);
    expect(names.has("py.app.get_orders")).toBe(true);
    expect(names.has("main.ordersHandler")).toBe(true);
    expect(names.has("crate::rs::list_orders")).toBe(true);
    expectThreeLanguageLayers(result.snapshot);
  });

  it("names every one of the eight analyzers in the fingerprint", () => {
    const segments = (run as NonNullable<typeof run>).snapshot.meta.analyzerFingerprint.split("|");
    for (const analyzer of [
      "ts-adapter@0.2.0",
      "roslyn-worker@0.2.0",
      "python-worker@0.2.0",
      "go-worker@0.2.0",
      "rust-worker@0.2.0",
      "java-worker@0.1.0",
      "kotlin-worker@0.1.0",
      "php-worker@0.1.0",
    ]) {
      expect(segments, analyzer).toContain(analyzer);
    }
  });

  it("has no dangling edge and gives every verified edge evidence", () => {
    expectNoDanglingEdges((run as NonNullable<typeof run>).snapshot);
  });

  it("exports the same canonical JSON from two independent runs", () => {
    const canonical = snapshotCanonicalJson((run as NonNullable<typeof run>).snapshot);
    expect(canonical.length).toBeGreaterThan(0);
    expect(secondCanonical).toBe(canonical);
  });
});
