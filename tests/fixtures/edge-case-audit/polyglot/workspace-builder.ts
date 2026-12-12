import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { IndexService } from "@causoryn/indexing";
import { createDefaultIndexingAdapters } from "@causoryn/mcp-server";
import type { GraphRepository } from "@causoryn/domain/ports";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

/**
 * Shared builder for a realistic 8-language polyglot workspace (TypeScript/JS,
 * C#, Python, Go, Rust, Java, Kotlin, PHP) with manifests for all 8 ecosystems,
 * cross-module imports/calls, framework routes, tests, and an OpenAPI 3.1 spec.
 */

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);

/** Freshly built 0.6.0 Release Roslyn worker DLL (avoids stale Debug DLL). */
export const RELEASE_ROSLYN_DLL = path.join(
  REPO_ROOT,
  "packages",
  "causoryn",
  "native",
  "roslyn-worker",
  "Causoryn.RoslynWorker.dll",
);

export const BUILT_CAUSORYN_CLI = path.join(
  REPO_ROOT,
  "packages",
  "causoryn",
  "scripts",
  "causoryn.mjs",
);

export const BUILT_MCP_BUNDLE = path.join(
  REPO_ROOT,
  "packages",
  "causoryn",
  "dist",
  "mcp-server.mjs",
);

export const FIXED_CLOCK_T0 = "2026-12-11T10:00:00.000Z";
export const FIXED_CLOCK_T1 = "2026-12-11T10:05:00.000Z";

export const POLYGLOT_8LANG_FILES: Readonly<Record<string, string>> = {
  // 1. TypeScript + JavaScript (npm manifest, 2 modules with cross-module edge)
  "services/ts-gateway/package.json": JSON.stringify(
    { name: "@poly/ts-gateway", version: "1.0.0", type: "module", main: "src/api/routes.ts" },
    null,
    2,
  ),
  "services/ts-gateway/src/core/pricing.ts": [
    "export function calcSubtotal(qty: number, unitCents: number): number {",
    "  if (qty <= 0) return 0;",
    "  return qty * unitCents;",
    "}",
    "",
  ].join("\n"),
  "services/ts-gateway/src/api/routes.ts": [
    'import { calcSubtotal } from "../core/pricing.js";',
    "export function quoteOrder(qty: number, unitCents: number): number {",
    "  return calcSubtotal(qty, unitCents);",
    "}",
    "",
  ].join("\n"),
  "services/ts-gateway/src/api/routes.test.ts": [
    'import { quoteOrder } from "./routes.js";',
    "declare function describe(name: string, fn: () => void): void;",
    "declare function it(name: string, fn: () => void): void;",
    'describe("quoteOrder", () => {',
    '  it("computes positive totals", () => {',
    "    if (quoteOrder(2, 500) !== 1000) throw new Error('mismatch');",
    "  });",
    "});",
    "",
  ].join("\n"),

  // 2. C# (.NET SDK project, 2 directories with cross-module edge)
  "services/cs-billing/Billing.csproj": [
    '<Project Sdk="Microsoft.NET.Sdk">',
    "  <PropertyGroup>",
    "    <TargetFramework>net10.0</TargetFramework>",
    "    <ImplicitUsings>enable</ImplicitUsings>",
    "  </PropertyGroup>",
    "</Project>",
    "",
  ].join("\n"),
  "services/cs-billing/Domain/Ledger.cs": [
    "namespace Poly.Billing.Domain;",
    "public class Ledger {",
    "  public int Balance(int debit, int credit) {",
    "    return credit > debit ? credit - debit : 0;",
    "  }",
    "}",
    "",
  ].join("\n"),
  "services/cs-billing/Api/BillingService.cs": [
    "using Poly.Billing.Domain;",
    "namespace Poly.Billing.Api;",
    "public class BillingService {",
    "  private readonly Ledger _ledger = new Ledger();",
    "  public int Check(int d, int c) => _ledger.Balance(d, c);",
    "}",
    "",
  ].join("\n"),

  // 3. Python (pyproject.toml, cross-module import from workspace root)
  "pyproject.toml": ['[project]', 'name = "poly-inventory"', 'version = "0.1.0"', ""].join("\n"),
  "py_inv/repo/stock.py": [
    "def available_units(sku: str) -> int:",
    "    if not sku:",
    "        return 0",
    "    return 42",
    "",
  ].join("\n"),
  "py_inv/api/handler.py": [
    "from py_inv.repo.stock import available_units",
    "",
    "def check_stock(sku: str) -> int:",
    "    return available_units(sku)",
    "",
  ].join("\n"),

  // 4. Go (go.mod, 2 packages with cross-module import)
  "services/go-shipping/go.mod": "module example.com/poly/shipping\n\ngo 1.24\n",
  "services/go-shipping/rates/rates.go": [
    "package rates",
    "",
    "func FlatRate(weight int) int {",
    "    if weight <= 0 {",
    "        return 0",
    "    }",
    "    return weight * 10",
    "}",
    "",
  ].join("\n"),
  "services/go-shipping/cmd/main.go": [
    "package main",
    "",
    'import "example.com/poly/shipping/rates"',
    "",
    "func QuoteShipping(weight int) int {",
    "    return rates.FlatRate(weight)",
    "}",
    "",
  ].join("\n"),

  // 5. Rust (Cargo.toml, crate root + submodule)
  "services/rs-audit/Cargo.toml": [
    "[package]",
    'name = "poly-audit"',
    'version = "0.1.0"',
    'edition = "2021"',
    "",
  ].join("\n"),
  "services/rs-audit/src/hash.rs": [
    "pub fn checksum(n: u32) -> u32 {",
    "    if n == 0 { 1 } else { n.wrapping_mul(31) }",
    "}",
    "",
  ].join("\n"),
  "services/rs-audit/src/lib.rs": [
    "pub mod hash;",
    "pub fn audit_id(n: u32) -> u32 {",
    "    hash::checksum(n)",
    "}",
    "",
  ].join("\n"),

  // 6. Java (Maven pom.xml, Spring controller + service in 2 dirs)
  "services/java-orders/pom.xml": [
    "<project>",
    "  <modelVersion>4.0.0</modelVersion>",
    "  <groupId>com.poly</groupId>",
    "  <artifactId>java-orders</artifactId>",
    "  <version>1.0.0</version>",
    "</project>",
    "",
  ].join("\n"),
  "services/java-orders/src/main/java/com/poly/orders/domain/OrderStore.java": [
    "package com.poly.orders.domain;",
    "public class OrderStore {",
    "  public String find(String id) {",
    '    return id == null ? "" : id;',
    "  }",
    "}",
    "",
  ].join("\n"),
  "services/java-orders/src/main/java/com/poly/orders/web/OrderController.java": [
    "package com.poly.orders.web;",
    "import com.poly.orders.domain.OrderStore;",
    "import org.springframework.web.bind.annotation.GetMapping;",
    "import org.springframework.web.bind.annotation.RestController;",
    "@RestController",
    "public class OrderController {",
    "  private final OrderStore store = new OrderStore();",
    '  @GetMapping("/orders/{id}")',
    "  public String getOrder(String id) {",
    "    return store.find(id);",
    "  }",
    "}",
    "",
  ].join("\n"),

  // 7. Kotlin (Gradle settings.gradle.kts + build.gradle.kts, Ktor + service)
  "services/kt-notify/settings.gradle.kts": 'rootProject.name = "kt-notify"\n',
  "services/kt-notify/build.gradle.kts": "// build script (manifest, not Kotlin source)\n",
  "services/kt-notify/src/main/kotlin/com/poly/notify/core/Formatter.kt": [
    "package com.poly.notify.core",
    "class Formatter {",
    '  fun render(msg: String): String = if (msg.isEmpty()) "empty" else msg',
    "}",
    "",
  ].join("\n"),
  "services/kt-notify/src/main/kotlin/com/poly/notify/api/Notifier.kt": [
    "package com.poly.notify.api",
    "import com.poly.notify.core.Formatter",
    "class Notifier(private val fmt: Formatter) {",
    "  fun send(msg: String): String = fmt.render(msg)",
    "}",
    "",
  ].join("\n"),

  // 8. PHP (Composer composer.json, Laravel route + controller + service)
  "services/php-catalog/composer.json": JSON.stringify(
    { name: "poly/php-catalog", type: "project" },
    null,
    2,
  ),
  "services/php-catalog/app/Domain/CatalogRepo.php": [
    "<?php",
    "namespace App\\Domain;",
    "class CatalogRepo {",
    "  public function lookup(string $sku): string {",
    "    return $sku !== '' ? $sku : 'missing';",
    "  }",
    "}",
    "",
  ].join("\n"),
  "services/php-catalog/app/Http/CatalogController.php": [
    "<?php",
    "namespace App\\Http;",
    "use App\\Domain\\CatalogRepo;",
    "class CatalogController {",
    "  public function __construct(private CatalogRepo $repo) {}",
    "  public function show(string $sku): string {",
    "    return $this->repo->lookup($sku);",
    "  }",
    "}",
    "",
  ].join("\n"),
  "services/php-catalog/routes/web.php": [
    "<?php",
    "use App\\Http\\CatalogController;",
    "use Illuminate\\Support\\Facades\\Route;",
    "Route::get('/catalog/{sku}', [CatalogController::class, 'show']);",
    "",
  ].join("\n"),

  // Shared OpenAPI 3.1 contract
  "contracts/openapi.yaml": [
    'openapi: "3.1.0"',
    "info:",
    "  title: Polyglot Orders API",
    '  version: "1.0.0"',
    "paths:",
    "  /orders/{id}:",
    "    get:",
    "      operationId: getOrder",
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
    "  /catalog/{sku}:",
    "    get:",
    "      operationId: getCatalogItem",
    "      responses:",
    '        "200":',
    "          description: ok",
    "          content:",
    "            application/json:",
    "              schema:",
    "                type: object",
    "                required: [sku]",
    "                properties:",
    "                  sku:",
    "                    type: string",
    "",
  ].join("\n"),
};

export function createTempWorkspace(
  prefix: string,
  files: Readonly<Record<string, string>>,
): { readonly root: string; readonly cleanup: () => void } {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, "utf8");
  }
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

export interface PolyglotServiceOptions {
  readonly workspaceId: string;
  readonly root: string;
  readonly repository: GraphRepository;
  readonly clock?: () => string;
  readonly disableSidecars?: readonly ("csharp" | "python" | "go" | "rust")[];
}

export function createPolyglotIndexService(options: PolyglotServiceOptions): IndexService {
  const disabled = new Set(options.disableSidecars ?? []);
  const missingRustDir = path.join(os.tmpdir(), "causoryn-audit-no-such-rust-worker");
  return new IndexService({
    workspaceId: options.workspaceId,
    policy: WorkspaceAccessPolicy.create({ allowRoots: [options.root] }),
    repository: options.repository,
    adapters: createDefaultIndexingAdapters(),
    clock: options.clock ?? (() => FIXED_CLOCK_T0),
    limits: { maxFiles: 10_000 },
    csharp: disabled.has("csharp")
      ? { dotnetCommand: "causoryn-no-such-dotnet" }
      : { workerDllPath: RELEASE_ROSLYN_DLL },
    python: disabled.has("python") ? { pythonCommand: "causoryn-no-such-python" } : {},
    go: disabled.has("go") ? { goBinaryPath: "causoryn-no-such-go" } : {},
    rust: { workerDir: missingRustDir },
  });
}
