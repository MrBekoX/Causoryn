import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { snapshotCanonicalJson, type SnapshotGraph } from "@causoryn/domain";
import { SqliteGraphRepository } from "@causoryn/storage-sqlite";

import {
  FIXED_CLOCK_T0,
  FIXED_CLOCK_T1,
  POLYGLOT_8LANG_FILES,
  createPolyglotIndexService,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Polyglot Incremental vs Full Parity Audit (Group 2):
 * Spec sources:
 * - docs/en/architecture.md §Determinism Rules ("Incremental equals full")
 * - CHANGELOG.md [0.6.0] (contracts2+modules2 in all four index pipelines)
 *
 * Proves that edit (body-only early cutoff & signature change), add, delete,
 * rename, manifest change, and contract spec edits across multiple languages
 * yield an incremental graph byte-for-byte equal to a clean full build at the
 * same revision sequence.
 */

const WS = "ws_audit_polyglot_inc";
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function normalizeCreatedAt(snapshot: SnapshotGraph): string {
  return snapshotCanonicalJson({
    ...snapshot,
    meta: { ...snapshot.meta, createdAt: FIXED_CLOCK_T0 },
  });
}

function writeRel(root: string, relativePath: string, content: string): void {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function removeRel(root: string, relativePath: string): void {
  unlinkSync(path.join(root, ...relativePath.split("/")));
}

/**
 * Runs:
 * 1. Base full index (seq 1) on repoInc + repoFull (same workspace directory)
 * 2. Applies `mutate(root)` to workspace
 * 3. Runs `runIncrementalIndexAsync(root, changedPaths)` on repoInc (seq 2)
 * 4. Runs clean `runIndexAsync(root)` on repoFull (seq 2)
 * Asserts byte-for-byte parity on snapshotId, fingerprint, sequence, and canonical JSON.
 */
async function assertIncrementalEqualsFull(
  initialFiles: Readonly<Record<string, string>>,
  mutate: (root: string) => readonly string[],
  options: { readonly expectEarlyCutoff?: boolean } = {},
): Promise<{
  readonly incremental: Awaited<ReturnType<ReturnType<typeof createPolyglotIndexService>["runIncrementalIndexAsync"]>>;
  readonly full: Awaited<ReturnType<ReturnType<typeof createPolyglotIndexService>["runIndexAsync"]>>;
}> {
  const ws = createTempWorkspace("causoryn-audit-inc-ws-", initialFiles);
  const dbs = createTempWorkspace("causoryn-audit-inc-db-", {});
  cleanups.push(ws.cleanup, dbs.cleanup);

  const repoInc = new SqliteGraphRepository(path.join(dbs.root, "inc.sqlite"));
  const repoFull = new SqliteGraphRepository(path.join(dbs.root, "full.sqlite"));
  cleanups.push(() => repoInc.close(), () => repoFull.close());

  let now = FIXED_CLOCK_T0;
  const serviceInc = createPolyglotIndexService({
    workspaceId: WS,
    root: ws.root,
    repository: repoInc,
    clock: () => now,
    disableSidecars: ["rust"],
  });
  const serviceFull = createPolyglotIndexService({
    workspaceId: WS,
    root: ws.root,
    repository: repoFull,
    clock: () => now,
    disableSidecars: ["rust"],
  });

  // Sequence 1 on both repositories with identical initial tree.
  await serviceInc.runIndexAsync(ws.root);
  await serviceFull.runIndexAsync(ws.root);

  // Mutate workspace and run seq 2: incremental vs clean full.
  const changedPaths = mutate(ws.root);
  now = FIXED_CLOCK_T1;
  const incremental = await serviceInc.runIncrementalIndexAsync(ws.root, changedPaths);
  const full = await serviceFull.runIndexAsync(ws.root);

  expect(incremental.published).toBe(true);
  expect(full.published).toBe(true);
  if (options.expectEarlyCutoff !== undefined) {
    expect(incremental.earlyCutoffApplied).toBe(options.expectEarlyCutoff);
  }
  expect(incremental.snapshot.meta.revision.sequence).toBe(full.snapshot.meta.revision.sequence);
  expect(incremental.snapshot.meta.analyzerFingerprint).toBe(full.snapshot.meta.analyzerFingerprint);
  expect(incremental.snapshotId).toBe(full.snapshotId);
  expect(normalizeCreatedAt(incremental.snapshot)).toBe(normalizeCreatedAt(full.snapshot));

  return { incremental, full };
}

/** Trim Rust out of incremental tests so state stays `ready` (Rust is NOT-RUN on this host). */
function sevenLangFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(POLYGLOT_8LANG_FILES)) {
    if (!k.startsWith("services/rs-audit/")) out[k] = v;
  }
  return out;
}

describe("Polyglot incremental vs full parity (early-cutoff, add/edit/delete/rename/contracts)", { timeout: 240_000 }, () => {
  it("body-only edit with cyclomatic change triggers early cutoff in TS and matches clean full build byte-for-byte", async () => {
    const { incremental } = await assertIncrementalEqualsFull(
      sevenLangFiles(),
      (root) => {
        writeRel(
          root,
          "services/ts-gateway/src/core/pricing.ts",
          [
            "// Body and cyclomatic complexity changed; public signature unchanged",
            "export function calcSubtotal(qty: number, unitCents: number): number {",
            "  if (qty <= 0 || unitCents < 0) return 0;",
            "  const total = qty * unitCents;",
            "  return total;",
            "}",
            "",
          ].join("\n"),
        );
        return ["services/ts-gateway/src/core/pricing.ts"];
      },
      { expectEarlyCutoff: true },
    );
    expect(incremental.state).toBe("ready");
  });

  it("multi-language simultaneous edits (TS signature + Python + Go + Java + Kotlin + PHP) equal clean full build byte-for-byte", async () => {
    const { incremental } = await assertIncrementalEqualsFull(sevenLangFiles(), (root) => {
      writeRel(
        root,
        "services/ts-gateway/src/core/pricing.ts",
        [
          "export function calcSubtotal(qty: number, unitCents: number, discount = 0): number {",
          "  return Math.max(0, qty * unitCents - discount);",
          "}",
          "export function calcTax(cents: number): number {",
          "  return Math.round(cents * 0.1);",
          "}",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "py_inv/repo/stock.py",
        [
          "def available_units(sku: str) -> int:",
          "    return 100 if sku else 0",
          "",
          "def reserve_units(sku: str, count: int) -> bool:",
          "    return available_units(sku) >= count",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "services/go-shipping/rates/rates.go",
        [
          "package rates",
          "",
          "func FlatRate(weight int) int {",
          "    if weight <= 0 || weight > 1000 {",
          "        return 0",
          "    }",
          "    return weight * 12",
          "}",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "services/java-orders/src/main/java/com/poly/orders/domain/OrderStore.java",
        [
          "package com.poly.orders.domain;",
          "public class OrderStore {",
          '  public String find(String id) { return id == null ? "none" : id.trim(); }',
          "  public boolean exists(String id) { return id != null; }",
          "}",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "services/php-catalog/app/Domain/CatalogRepo.php",
        [
          "<?php",
          "namespace App\\Domain;",
          "class CatalogRepo {",
          "  public function lookup(string $sku): string { return $sku !== '' ? strtoupper($sku) : 'missing'; }",
          "}",
          "",
        ].join("\n"),
      );
      return [
        "services/ts-gateway/src/core/pricing.ts",
        "py_inv/repo/stock.py",
        "services/go-shipping/rates/rates.go",
        "services/java-orders/src/main/java/com/poly/orders/domain/OrderStore.java",
        "services/php-catalog/app/Domain/CatalogRepo.php",
      ];
    });
    expect(incremental.state).toBe("ready");
  });

  it("adding new source files, a new module directory, and a new package manifest matches clean full build byte-for-byte", async () => {
    const { incremental } = await assertIncrementalEqualsFull(sevenLangFiles(), (root) => {
      writeRel(
        root,
        "services/ts-gateway/src/discounts/promo.ts",
        "export function applyPromo(total: number): number { return total - 50; }\n",
      );
      writeRel(
        root,
        "services/ts-gateway/src/api/routes.ts",
        [
          'import { calcSubtotal } from "../core/pricing.js";',
          'import { applyPromo } from "../discounts/promo.js";',
          "export function quoteOrder(qty: number, unitCents: number): number {",
          "  return applyPromo(calcSubtotal(qty, unitCents));",
          "}",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "services/ts-extra/package.json",
        JSON.stringify({ name: "@poly/ts-extra", version: "1.0.0", type: "module" }),
      );
      writeRel(
        root,
        "services/ts-extra/src/index.ts",
        "export function ping(): string { return 'pong'; }\n",
      );
      return [
        "services/ts-gateway/src/discounts/promo.ts",
        "services/ts-gateway/src/api/routes.ts",
        "services/ts-extra/package.json",
        "services/ts-extra/src/index.ts",
      ];
    });
    expect(incremental.snapshot.nodes.some((n) => n.kind === "Module" && n.qualifiedName === "services/ts-gateway/src/discounts")).toBe(true);
    expect(incremental.snapshot.nodes.some((n) => n.kind === "Package" && n.attributes["name"] === "@poly/ts-extra")).toBe(true);
  });

  it("deleting files (and emptying a module directory) matches clean full build byte-for-byte", async () => {
    const { incremental } = await assertIncrementalEqualsFull(sevenLangFiles(), (root) => {
      removeRel(root, "services/ts-gateway/src/api/routes.test.ts");
      removeRel(root, "services/kt-notify/src/main/kotlin/com/poly/notify/api/Notifier.kt");
      rmSync(path.join(root, "services/kt-notify/src/main/kotlin/com/poly/notify/api"), { recursive: true, force: true });
      return [
        "services/ts-gateway/src/api/routes.test.ts",
        "services/kt-notify/src/main/kotlin/com/poly/notify/api/Notifier.kt",
      ];
    });
    expect(
      incremental.snapshot.nodes.some((n) => n.kind === "Module" && n.qualifiedName === "services/kt-notify/src/main/kotlin/com/poly/notify/api"),
    ).toBe(false);
  });

  it("renaming files across TS and PHP (old deleted + new added + imports updated) matches clean full build byte-for-byte", async () => {
    const { incremental } = await assertIncrementalEqualsFull(sevenLangFiles(), (root) => {
      removeRel(root, "services/ts-gateway/src/core/pricing.ts");
      writeRel(
        root,
        "services/ts-gateway/src/core/quote-engine.ts",
        "export function calcSubtotal(qty: number, unitCents: number): number { return qty * unitCents; }\n",
      );
      writeRel(
        root,
        "services/ts-gateway/src/api/routes.ts",
        [
          'import { calcSubtotal } from "../core/quote-engine.js";',
          "export function quoteOrder(qty: number, unitCents: number): number {",
          "  return calcSubtotal(qty, unitCents);",
          "}",
          "",
        ].join("\n"),
      );
      removeRel(root, "services/php-catalog/app/Domain/CatalogRepo.php");
      writeRel(
        root,
        "services/php-catalog/app/Domain/ItemRepo.php",
        [
          "<?php",
          "namespace App\\Domain;",
          "class ItemRepo {",
          "  public function lookup(string $sku): string { return $sku; }",
          "}",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "services/php-catalog/app/Http/CatalogController.php",
        [
          "<?php",
          "namespace App\\Http;",
          "use App\\Domain\\ItemRepo;",
          "class CatalogController {",
          "  public function __construct(private ItemRepo $repo) {}",
          "  public function show(string $sku): string { return $this->repo->lookup($sku); }",
          "}",
          "",
        ].join("\n"),
      );
      return [
        "services/ts-gateway/src/core/pricing.ts",
        "services/ts-gateway/src/core/quote-engine.ts",
        "services/ts-gateway/src/api/routes.ts",
        "services/php-catalog/app/Domain/CatalogRepo.php",
        "services/php-catalog/app/Domain/ItemRepo.php",
        "services/php-catalog/app/Http/CatalogController.php",
      ];
    });
    expect(incremental.state).toBe("ready");
  });

  it("editing OpenAPI contract spec and Java Spring route path keeps incremental contracts2 graph byte-identical to clean full build", async () => {
    const { incremental } = await assertIncrementalEqualsFull(sevenLangFiles(), (root) => {
      writeRel(
        root,
        "contracts/openapi.yaml",
        [
          'openapi: "3.1.0"',
          "info:",
          "  title: Polyglot Orders API",
          '  version: "1.1.0"',
          "paths:",
          "  /v2/orders/{id}:",
          "    get:",
          "      operationId: getOrderV2",
          "      responses:",
          '        "200":',
          "          description: ok",
          "          content:",
          "            application/json:",
          "              schema:",
          "                type: object",
          "                required: [id]",
          "                properties:",
          "                  id:",
          "                    type: string",
          "",
        ].join("\n"),
      );
      writeRel(
        root,
        "services/java-orders/src/main/java/com/poly/orders/web/OrderController.java",
        [
          "package com.poly.orders.web;",
          "import com.poly.orders.domain.OrderStore;",
          "import org.springframework.web.bind.annotation.GetMapping;",
          "import org.springframework.web.bind.annotation.RestController;",
          "@RestController",
          "public class OrderController {",
          "  private final OrderStore store = new OrderStore();",
          '  @GetMapping("/v2/orders/{id}")',
          "  public String getOrder(String id) { return store.find(id); }",
          "}",
          "",
        ].join("\n"),
      );
      return [
        "contracts/openapi.yaml",
        "services/java-orders/src/main/java/com/poly/orders/web/OrderController.java",
      ];
    });
    const apiNames = incremental.snapshot.nodes
      .filter((n) => n.kind === "ApiContract")
      .map((n) => n.qualifiedName);
    expect(apiNames).toContain("getOrderV2");
  });
});
