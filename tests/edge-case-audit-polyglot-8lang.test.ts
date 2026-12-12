import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { snapshotCanonicalJson, type SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import {
  coverageOf,
  createCausorynContext,
  findSymbols,
  mapSystem,
} from "@causoryn/mcp-server";
import { SqliteGraphRepository } from "@causoryn/storage-sqlite";

import { coverageFromSummaryMeta } from "../packages/mcp-server/src/tools/shared/coverage.js";
import {
  FIXED_CLOCK_T0,
  POLYGLOT_8LANG_FILES,
  createPolyglotIndexService,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Polyglot 8-Language Edge-Case Audit (Group 1):
 * Spec sources:
 * - docs/en/architecture.md (Module / Package layer, Determinism Rules)
 * - docs/en/language-analyzers.md (Capability Matrix, coverage.byLanguage honesty)
 * - docs/en/tool-contracts.md (Standard Envelope, causoryn_map_system, causoryn_find_symbols)
 *
 * Host caveat: cargo cannot rebuild native/rust-worker here (Windows Schannel TLS +
 * missing offline serde 1.0.230; stale 2026-11-24 debug exe). Rust files & Cargo.toml
 * are included in the 8-language workspace with rust-worker disabled so the suite proves
 * honest L0 degradation for Rust without hiding it behind the 7 healthy languages.
 */

const WS = "ws_audit_polyglot_8lang";

let workspace: { readonly root: string; readonly cleanup: () => void };
let dbDir: { readonly root: string; readonly cleanup: () => void };
let run1Snapshot: SnapshotGraph;
let run1Id: string;
let run2Snapshot: SnapshotGraph;
let run2Id: string;
let sqliteMeta: ReturnType<SqliteGraphRepository["getLatestWorkspaceSummaryMeta"]>;
let memoryMeta: ReturnType<InMemoryGraphRepository["getLatestWorkspaceSummaryMeta"]>;

beforeAll(async () => {
  workspace = createTempWorkspace("causoryn-audit-8lang-", POLYGLOT_8LANG_FILES);
  dbDir = createTempWorkspace("causoryn-audit-8lang-db-", {});

  const sqliteRepo = new SqliteGraphRepository(path.join(dbDir.root, "run1.sqlite"));
  const memRepo = new InMemoryGraphRepository();
  try {
    const r1 = await createPolyglotIndexService({
      workspaceId: WS,
      root: workspace.root,
      repository: sqliteRepo,
      clock: () => FIXED_CLOCK_T0,
      disableSidecars: ["rust"],
    }).runIndexAsync(workspace.root);
    run1Snapshot = r1.snapshot;
    run1Id = r1.snapshotId;
    sqliteMeta = sqliteRepo.getLatestWorkspaceSummaryMeta(WS);

    const r2 = await createPolyglotIndexService({
      workspaceId: WS,
      root: workspace.root,
      repository: memRepo,
      clock: () => FIXED_CLOCK_T0,
      disableSidecars: ["rust"],
    }).runIndexAsync(workspace.root);
    run2Snapshot = r2.snapshot;
    run2Id = r2.snapshotId;
    memoryMeta = memRepo.getLatestWorkspaceSummaryMeta(WS);
  } finally {
    sqliteRepo.close();
  }
}, 240_000);

afterAll(() => {
  workspace?.cleanup();
  dbDir?.cleanup();
});

describe("Polyglot 8-language project: Package/Module layer, DEPENDS_ON, coverage honesty, determinism", () => {
  it("indexes files from all 8 languages and omits *.gradle.kts build scripts from Kotlin File nodes", () => {
    const filesByLang = new Map<string, string[]>();
    for (const node of run1Snapshot.nodes) {
      if (node.kind !== "File" || node.language === undefined) continue;
      const list = filesByLang.get(node.language) ?? [];
      list.push(node.location?.relativePath ?? node.qualifiedName);
      filesByLang.set(node.language, list);
    }
    for (const lang of ["typescript", "csharp", "python", "go", "rust", "java", "kotlin", "php"]) {
      expect(filesByLang.get(lang)?.length ?? 0, `expected File nodes for ${lang}`).toBeGreaterThanOrEqual(2);
    }
    const ktFiles = filesByLang.get("kotlin") ?? [];
    expect(ktFiles.some((f) => f.endsWith(".gradle.kts"))).toBe(false);
  });

  it("derives Package nodes for all 8 manifest ecosystems and Module nodes for source directories", () => {
    const packages = run1Snapshot.nodes.filter((n) => n.kind === "Package");
    const ecosystems = new Set(
      packages.flatMap((p) => (Array.isArray(p.attributes["ecosystems"]) ? (p.attributes["ecosystems"] as string[]) : [])),
    );
    expect([...ecosystems].sort()).toEqual([
      "cargo",
      "composer",
      "dotnet",
      "go",
      "gradle",
      "maven",
      "npm",
      "python",
    ]);

    const moduleNames = new Set(
      run1Snapshot.nodes.filter((n) => n.kind === "Module").map((n) => n.qualifiedName),
    );
    expect(moduleNames.has("services/ts-gateway/src/api")).toBe(true);
    expect(moduleNames.has("services/ts-gateway/src/core")).toBe(true);
    expect(moduleNames.has("services/cs-billing/Api")).toBe(true);
    expect(moduleNames.has("services/cs-billing/Domain")).toBe(true);
    expect(moduleNames.has("py_inv/api")).toBe(true);
    expect(moduleNames.has("py_inv/repo")).toBe(true);
    expect(moduleNames.has("services/go-shipping/cmd")).toBe(true);
    expect(moduleNames.has("services/go-shipping/rates")).toBe(true);
    expect(moduleNames.has("services/rs-audit/src")).toBe(true);
    expect(moduleNames.has("services/java-orders/src/main/java/com/poly/orders/web")).toBe(true);
    expect(moduleNames.has("services/kt-notify/src/main/kotlin/com/poly/notify/api")).toBe(true);
    expect(moduleNames.has("services/php-catalog/app/Http")).toBe(true);
  });

  it("derives Module -> Module DEPENDS_ON edges with module-layer:* derivation record as first evidence item", () => {
    const byId = new Map(run1Snapshot.nodes.map((n) => [n.id, n]));
    const evById = new Map(run1Snapshot.evidence.map((e) => [e.id, e]));
    const dependsPairs = new Map<string, { resolution: string; firstEvidenceKind: string | undefined }>();
    for (const edge of run1Snapshot.edges) {
      if (edge.kind !== "DEPENDS_ON") continue;
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (from?.kind !== "Module" || to?.kind !== "Module") continue;
      const firstEv = edge.evidenceIds[0] !== undefined ? evById.get(edge.evidenceIds[0]) : undefined;
      dependsPairs.set(`${from.qualifiedName} -> ${to.qualifiedName}`, {
        resolution: edge.resolution,
        firstEvidenceKind: firstEv?.kind,
      });
    }

    const expectedDeps = [
      "services/ts-gateway/src/api -> services/ts-gateway/src/core",
      "services/cs-billing/Api -> services/cs-billing/Domain",
      "py_inv/api -> py_inv/repo",
      "services/go-shipping/cmd -> services/go-shipping/rates",
      "services/java-orders/src/main/java/com/poly/orders/web -> services/java-orders/src/main/java/com/poly/orders/domain",
      "services/kt-notify/src/main/kotlin/com/poly/notify/api -> services/kt-notify/src/main/kotlin/com/poly/notify/core",
      "services/php-catalog/app/Http -> services/php-catalog/app/Domain",
    ];
    for (const dep of expectedDeps) {
      const entry = dependsPairs.get(dep);
      expect(entry, `missing DEPENDS_ON edge: ${dep}`).toBeDefined();
      expect(entry?.firstEvidenceKind, `derivation record missing for ${dep}`).toMatch(/^module-layer:(CALLS|IMPORTS)/);
    }
    // Contract nodes must never create cross-language Module DEPENDS_ON edges.
    expect(dependsPairs.has("services/java-orders/src/main/java/com/poly/orders/web -> contracts")).toBe(false);
  });

  it("reports coverage.byLanguage honestly: healthy L2/L1 languages never hide Rust L0 fallback", () => {
    const cov = coverageOf(run1Snapshot);
    expect(cov.byLanguage).toBeDefined();
    const byLang = cov.byLanguage ?? {};
    expect(Object.keys(byLang)).toEqual([...Object.keys(byLang)].sort());

    // 6 L2 languages + Go L1 + Rust L0 fallback
    expect(byLang["typescript"]?.tier).toBe("L2");
    expect(byLang["csharp"]?.tier).toBe("L2");
    expect(byLang["python"]?.tier).toBe("L2");
    expect(byLang["java"]?.tier).toBe("L2");
    expect(byLang["kotlin"]?.tier).toBe("L2");
    expect(byLang["php"]?.tier).toBe("L2");
    expect(byLang["go"]?.tier).toBe("L1");
    expect(byLang["rust"]?.tier).toBe("L0");
    expect(byLang["rust"]?.files).toBe(2);

    // SQLite summary meta, in-memory summary meta, and full-snapshot coverageOf agree bit-for-bit.
    expect(sqliteMeta).toBeDefined();
    expect(sqliteMeta).toEqual(memoryMeta);
    if (sqliteMeta !== undefined) {
      expect(coverageFromSummaryMeta(sqliteMeta)).toEqual(cov);
    }
  });

  it("reports L0 fallback honestly per language when multiple sidecars are unavailable alongside healthy L2 adapters", async () => {
    const degradedRepo = new InMemoryGraphRepository();
    const result = await createPolyglotIndexService({
      workspaceId: `${WS}_degraded`,
      root: workspace.root,
      repository: degradedRepo,
      clock: () => FIXED_CLOCK_T0,
      disableSidecars: ["csharp", "python", "go", "rust"],
    }).runIndexAsync(workspace.root);

    expect(result.snapshot.meta.state).toBe("partial");
    const byLang = coverageOf(result.snapshot).byLanguage ?? {};
    // Built-in TS + Java/Kotlin/PHP stay L2.
    for (const healthy of ["typescript", "java", "kotlin", "php"]) {
      expect(byLang[healthy]?.tier, `${healthy} must stay L2`).toBe("L2");
    }
    // Missing toolchains MUST surface as L0 rather than being masked by headline L2 tier.
    for (const fallback of ["csharp", "python", "go", "rust"]) {
      expect(byLang[fallback]?.tier, `${fallback} must honestly report L0`).toBe("L0");
    }
  }, 120_000);

  it("produces deterministic snapshotId and byte-identical canonical JSON across repeated independent runs", () => {
    expect(run1Id).toBe(run2Id);
    expect(snapshotCanonicalJson(run1Snapshot)).toBe(snapshotCanonicalJson(run2Snapshot));
  });

  it("keeps Package/Module layer visible in map_system (Package before Module before File) and excluded from default find_symbols", () => {
    const repo = new InMemoryGraphRepository();
    const ctx = createCausorynContext(
      { workspaceId: WS, allowRoots: [workspace.root], autoIndex: false },
      { repository: repo, logger: () => {} },
    );
    try {
      // Seed snapshot into context repository by running the same build or injecting via a fresh repo:
      // Use run1Snapshot directly via an in-memory repository clone by re-using the existing repo?
      // Better: build a context directly backed by a SqliteGraphRepository pointing to run1.sqlite!
      const readRepo = new SqliteGraphRepository(path.join(dbDir.root, "run1.sqlite"));
      const readCtx = createCausorynContext(
        { workspaceId: WS, allowRoots: [workspace.root], autoIndex: false },
        { repository: readRepo, logger: () => {} },
      );
      try {
        const l1 = mapSystem(readCtx, "req-l1", { level: "L1", maxNodes: 25 });
        const l1Data = l1.data as { nodes: Array<{ kind: string }> };
        const kinds = l1Data.nodes.map((n) => n.kind);
        const firstModule = kinds.indexOf("Module");
        const firstFile = kinds.indexOf("File");
        const lastPackage = kinds.lastIndexOf("Package");
        expect(lastPackage).toBeGreaterThanOrEqual(0);
        if (firstModule >= 0) expect(lastPackage).toBeLessThan(firstModule);
        if (firstFile >= 0 && firstModule >= 0) expect(firstModule).toBeLessThan(firstFile);

        // Name search without `kind` must NOT return Package or Module nodes.
        const nameSearch = findSymbols(readCtx, "req-search-1", { query: "services/ts-gateway/src/api" });
        const nameData = nameSearch.data as { hits: Array<{ kind: string }> };
        expect(nameData.hits.some((i) => i.kind === "Module" || i.kind === "Package")).toBe(false);

        // Explicit `kind: "Module"` returns derived Module nodes.
        const modSearch = findSymbols(readCtx, "req-search-2", { query: "services/ts-gateway/src/api", kind: "Module" });
        const modData = modSearch.data as { hits: Array<{ kind: string }> };
        expect(modData.hits.some((i) => i.kind === "Module")).toBe(true);
      } finally {
        readCtx.close();
        readRepo.close();
      }
    } finally {
      ctx.close();
    }
  });
});
