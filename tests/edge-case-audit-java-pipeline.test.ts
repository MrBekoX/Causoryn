/**
 * End-to-end IndexService pipeline test for realistic Java (Maven + Spring + JUnit 5),
 * Kotlin (Gradle + Ktor + Kotest), and PHP (Composer + Symfony + PHPUnit) mock projects
 * running through the real built-in tree-sitter worker with zero external toolchains.
 *
 * Also checks the `GAP-A12` all-withheld diagnostic bug at the full IndexService layer
 * and verifies that Package/Module/DEPENDS_ON, evidence integrity, and deterministic
 * canonical JSON hold across repeated runs.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createTreeSitterAdapters } from "@causoryn/adapter-jvm-php";
import { snapshotCanonicalJson, type SnapshotGraph } from "@causoryn/domain";
import type { IndexingAdaptersPort } from "@causoryn/domain/ports";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { IndexService, buildIndexedAdapters } from "../packages/indexing/src/index.js";
import { createTestIndexingAdapters } from "../packages/indexing/test/helpers/default-adapters.js";

const FIXED_NOW = "2026-12-11T00:00:00.000Z";
const tempRoots: string[] = [];

afterAll(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeWorkspace(files: Readonly<Record<string, string>>): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "causoryn-audit-jvm-php-")));
  tempRoots.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const full = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

function createService(root: string): IndexService {
  const base = createTestIndexingAdapters();
  const ts = createTreeSitterAdapters();
  const ports = { ...base, java: ts.java, kotlin: ts.kotlin, php: ts.php };
  const adapters: IndexingAdaptersPort = { ...ports, indexedAdapters: buildIndexedAdapters(ports) };
  return new IndexService({
    workspaceId: "ws-audit-jvm-php-pipeline",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository: new InMemoryGraphRepository(),
    adapters,
    clock: () => FIXED_NOW,
    limits: { maxFiles: 1_000 },
    python: { pythonCommand: "causoryn-missing-python" },
    go: { goBinaryPath: "causoryn-missing-go" },
    rust: { workerDir: path.join(tmpdir(), "causoryn-missing-rust") },
    csharp: { dotnetCommand: "causoryn-missing-dotnet" },
  });
}

function assertSnapshotIntegrity(snapshot: SnapshotGraph): void {
  const nodeIds = new Set(snapshot.nodes.map((node) => node.id));
  const evidenceIds = new Set(snapshot.evidence.map((ev) => ev.id));
  for (const edge of snapshot.edges) {
    expect(nodeIds.has(edge.from), `dangling from: ${edge.id}`).toBe(true);
    expect(nodeIds.has(edge.to), `dangling to: ${edge.id}`).toBe(true);
    if (edge.resolution === "verified") {
      expect(edge.evidenceIds.length, `verified edge lacks evidence: ${edge.id}`).toBeGreaterThanOrEqual(1);
    }
    for (const id of edge.evidenceIds) expect(evidenceIds.has(id), `missing evidence: ${id}`).toBe(true);
  }
}

describe("JVM + PHP realistic multi-file IndexService pipeline (zero external toolchains)", () => {
  it("indexes Maven Java + Gradle Kotlin + Composer PHP into one deterministic, evidence-backed ready snapshot", async () => {
    const root = makeWorkspace({
      "java-svc/pom.xml": "<project><artifactId>orders-java</artifactId></project>\n",
      "java-svc/src/main/java/app/model/Order.java": "package app.model;\npublic record Order(int id) {}\n",
      "java-svc/src/main/java/app/web/OrderController.java": [
        "package app.web;",
        "import app.model.Order;",
        "import org.springframework.web.bind.annotation.*;",
        "@RestController",
        "public class OrderController {",
        "  @GetMapping(\"/java/orders\") public Order list() { return new Order(1); }",
        "}",
      ].join("\n"),
      "java-svc/src/test/java/app/web/OrderControllerTest.java": [
        "package app.web;",
        "import org.junit.jupiter.api.Test;",
        "class OrderControllerTest {",
        "  @Test void lists() { new OrderController().list(); }",
        "}",
      ].join("\n"),
      "kotlin-svc/settings.gradle.kts": "rootProject.name = \"orders-kotlin\"\n",
      "kotlin-svc/src/main/kotlin/app/Api.kt": [
        "package app",
        "import io.ktor.server.application.Application",
        "import io.ktor.server.routing.*",
        "fun Application.module() { routing { get(\"/kt/health\") { } } }",
      ].join("\n"),
      "kotlin-svc/src/test/kotlin/app/ApiSpec.kt": [
        "package app",
        "import io.kotest.core.spec.style.StringSpec",
        "class ApiSpec : StringSpec({ \"boots\" { } })",
      ].join("\n"),
      "php-svc/composer.json": "{\"name\": \"acme/orders-php\"}\n",
      "php-svc/src/Controller/HealthController.php": [
        "<?php",
        "namespace App\\Controller;",
        "use Symfony\\Component\\Routing\\Attribute\\Route;",
        "class HealthController {",
        "  #[Route('/php/health', methods: ['GET'])] public function check(): void {}",
        "}",
      ].join("\n"),
      "php-svc/tests/HealthTest.php": [
        "<?php",
        "use PHPUnit\\Framework\\TestCase;",
        "final class HealthTest extends TestCase { public function testOk(): void {} }",
      ].join("\n"),
    });

    const first = await createService(root).runIndexAsync(root);
    const second = await createService(root).runIndexAsync(root);

    expect(first.published).toBe(true);
    expect(first.snapshot.meta.state).toBe("ready");
    assertSnapshotIntegrity(first.snapshot);
    expect(snapshotCanonicalJson(second.snapshot)).toBe(snapshotCanonicalJson(first.snapshot));

    // Gradle .gradle.kts build scripts must not appear as Kotlin source File nodes.
    const ktFiles = first.snapshot.nodes.filter((n) => n.kind === "File" && n.language === "kotlin");
    expect(ktFiles.some((n) => (n.location?.relativePath ?? "").endsWith(".gradle.kts"))).toBe(false);

    // Package layer recognizes Maven, Gradle and Composer manifests.
    const pkgNames = first.snapshot.nodes
      .filter((n) => n.kind === "Package")
      .map((n) => String(n.attributes["name"]))
      .sort();
    expect(pkgNames).toEqual(["acme/orders-php", "orders-java", "orders-kotlin"]);

    // Cross-module DEPENDS_ON derived from Java IMPORTS (app/web -> app/model).
    const nodeById = new Map(first.snapshot.nodes.map((n) => [n.id, n]));
    const moduleDeps = first.snapshot.edges
      .filter((e) => e.kind === "DEPENDS_ON")
      .map((e) => `${nodeById.get(e.from)?.qualifiedName ?? ""} -> ${nodeById.get(e.to)?.qualifiedName ?? ""}`);
    expect(moduleDeps).toContain("java-svc/src/main/java/app/web -> java-svc/src/main/java/app/model");

    // Endpoints and Tests from all three languages land in the unified graph.
    const endpoints = first.snapshot.nodes.filter((n) => n.kind === "Endpoint").map((n) => n.qualifiedName).sort();
    expect(endpoints).toEqual(["GET /java/orders", "GET /kt/health", "GET /php/health"]);

    const tests = first.snapshot.nodes.filter((n) => n.kind === "Test").map((n) => n.qualifiedName).sort();
    expect(tests).toEqual(["HealthTest.testOk", "app.ApiSpec.boots", "app.web.OrderControllerTest.lists"]);
  }, 60_000);
});
