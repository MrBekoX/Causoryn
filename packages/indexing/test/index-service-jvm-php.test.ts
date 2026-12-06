import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { SnapshotGraph } from "@causoryn/domain";
import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { IndexService, buildIndexedAdapters } from "../src/index.js";
import { l0LanguageAnalyzerId, l0LanguageAnalyzerVersion } from "../src/adapter-dispatch.js";
import { NO_ANALYZABLE_SOURCES_WARNING } from "../src/empty-language-run.js";
import {
  adaptersWithTreeSitter,
  createTreeSitterStubs,
  type TreeSitterStubs,
} from "./helpers/tree-sitter-stubs.js";
import { createTestIndexingAdapters } from "./helpers/default-adapters.js";

/**
 * The pipelines with the three tree-sitter languages: file sets, the sync bridge (L0 File nodes),
 * the async merge into ONE build, the fingerprint of a real run and incremental re-analysis. The
 * ports are test doubles; no parser runs.
 */

const FIXED_NOW = "2026-12-06T00:00:00.000Z";

const JAVA = "package shop;\npublic class Orders { }\n";
const KOTLIN = "package shop\nclass Cart\n";
const PHP = "<?php\nnamespace Shop;\nclass Checkout {}\n";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(files: Readonly<Record<string, string>>): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "causoryn-jvm-php-index-")));
  roots.push(root);
  for (const [relativePath, content] of Object.entries(files)) writeAt(root, relativePath, content);
  return root;
}

function writeAt(root: string, relativePath: string, content: string): void {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

function polyglotFiles(): Record<string, string> {
  return {
    "src/main/java/shop/Orders.java": JAVA,
    "src/main/kotlin/shop/Cart.kt": KOTLIN,
    "src/Checkout.php": PHP,
    "build.gradle.kts": 'plugins { kotlin("jvm") }\n',
    "README.md": "# shop\n",
  };
}

function serviceFor(root: string, stubs: TreeSitterStubs, repository = new InMemoryGraphRepository()): IndexService {
  return new IndexService({
    workspaceId: "ws-jvm-php",
    policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
    repository,
    adapters: adaptersWithTreeSitter(stubs),
    clock: () => FIXED_NOW,
    limits: { maxFiles: 500 },
  });
}

function nodesOf(snapshot: SnapshotGraph, language: string, kind: string): string[] {
  return snapshot.nodes
    .filter((node) => node.language === language && node.kind === kind)
    .map((node) => node.qualifiedName)
    .sort();
}

describe("the async pipeline merges Java, Kotlin and PHP into one build", () => {
  it("hands each language only its own files, in sorted order, once", async () => {
    const root = makeRoot(polyglotFiles());
    const stubs = createTreeSitterStubs();
    await serviceFor(root, stubs).runIndexAsync(root);
    expect(stubs.java.calls).toEqual([["src/main/java/shop/Orders.java"]]);
    expect(stubs.kotlin.calls).toEqual([["src/main/kotlin/shop/Cart.kt"]]);
    expect(stubs.php.calls).toEqual([["src/Checkout.php"]]);
  });

  it("publishes the nodes of the three languages in one ready snapshot", async () => {
    const root = makeRoot(polyglotFiles());
    const result = await serviceFor(root, createTreeSitterStubs()).runIndexAsync(root);
    expect(result.state).toBe("ready");
    expect(nodesOf(result.snapshot, "java", "File")).toEqual(["src/main/java/shop/Orders.java"]);
    expect(nodesOf(result.snapshot, "java", "Class")).toEqual(["java.Orders"]);
    expect(nodesOf(result.snapshot, "kotlin", "File")).toEqual(["src/main/kotlin/shop/Cart.kt"]);
    expect(nodesOf(result.snapshot, "kotlin", "Class")).toEqual(["kotlin.Cart"]);
    expect(nodesOf(result.snapshot, "php", "File")).toEqual(["src/Checkout.php"]);
    expect(nodesOf(result.snapshot, "php", "Class")).toEqual(["php.Checkout"]);
    // The Gradle build script is a manifest, not Kotlin source: it is no File node of any language.
    expect(result.snapshot.nodes.some((node) => node.qualifiedName === "build.gradle.kts" && node.kind === "File")).toBe(false);
    expect(result.reanalyzedFiles).toBe(3);
  });

  it("writes the language blocks of a real run into the analyzer fingerprint", async () => {
    const root = makeRoot(polyglotFiles());
    const result = await serviceFor(root, createTreeSitterStubs()).runIndexAsync(root);
    const fingerprint = result.snapshot.meta.analyzerFingerprint;
    expect(fingerprint).toMatch(/\|java-worker@0\.1\.0\|javastate=ready\|javaopts=[0-9a-f]{16}\|/u);
    expect(fingerprint).toMatch(/\|kotlin-worker@0\.1\.0\|kotlinstate=ready\|kotlinopts=[0-9a-f]{16}\|/u);
    expect(fingerprint).toMatch(/\|php-worker@0\.1\.0\|phpstate=ready\|phpopts=[0-9a-f]{16}\|/u);
    expect(fingerprint.endsWith("|derive=contracts2+modules2")).toBe(true);
  });

  it("writes a block only for a language the workspace has files of", async () => {
    const root = makeRoot({ "src/A.java": JAVA, "README.md": "x\n" });
    const stubs = createTreeSitterStubs();
    const result = await serviceFor(root, stubs).runIndexAsync(root);
    const fingerprint = result.snapshot.meta.analyzerFingerprint;
    expect(fingerprint).toContain("|java-worker@0.1.0|javastate=ready|");
    expect(fingerprint).not.toMatch(/kotlin|php/u);
    expect(stubs.kotlin.calls).toEqual([]);
    expect(stubs.php.calls).toEqual([]);
  });

  it("passes the explicit settings of a language to its port and nothing else", async () => {
    const root = makeRoot({ "src/A.java": JAVA });
    const stubs = createTreeSitterStubs();
    await serviceFor(root, stubs).runIndexAsync(root);
    expect(stubs.java.options).toEqual([{ requestTimeoutMs: 30_000, responseMaxChars: 64 * 1024 * 1024 }]);

    const explicit = createTreeSitterStubs();
    const service = new IndexService({
      workspaceId: "ws-jvm-php-explicit",
      policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
      repository: new InMemoryGraphRepository(),
      adapters: adaptersWithTreeSitter(explicit),
      clock: () => FIXED_NOW,
      limits: { maxFiles: 500 },
      java: { workerPath: "/custom/worker.mjs", assetsDir: "/custom/assets", requestTimeoutMs: 9_000 },
    });
    await service.runIndexAsync(root);
    expect(explicit.java.options).toEqual([
      {
        workerPath: "/custom/worker.mjs",
        assetsDir: "/custom/assets",
        requestTimeoutMs: 9_000,
        responseMaxChars: 64 * 1024 * 1024,
      },
    ]);
  });

  it("keeps the other languages and publishes a partial build when a worker is unavailable", async () => {
    const root = makeRoot(polyglotFiles());
    const stubs: TreeSitterStubs = {
      ...createTreeSitterStubs(),
      kotlin: createTreeSitterStubs({ workerAvailable: false }).kotlin,
    };
    const result = await serviceFor(root, stubs).runIndexAsync(root);
    expect(result.state).toBe("partial");
    expect(nodesOf(result.snapshot, "java", "Class")).toEqual(["java.Orders"]);
    expect(nodesOf(result.snapshot, "php", "Class")).toEqual(["php.Checkout"]);
    expect(result.snapshot.meta.analyzerFingerprint).toContain("|kotlinstate=worker-unavailable|");
    expect(result.snapshot.meta.analyzerFingerprint).toContain("|javastate=ready|");
    expect(result.warnings.some((warning) => warning.includes("kotlin worker unavailable"))).toBe(true);
  });
});

describe("the sync pipeline represents the three languages at L0", () => {
  it("publishes a File node per file for each language without starting a worker", () => {
    const root = makeRoot(polyglotFiles());
    const stubs = createTreeSitterStubs();
    const result = serviceFor(root, stubs).runIndex(root);
    expect(nodesOf(result.snapshot, "java", "File")).toEqual(["src/main/java/shop/Orders.java"]);
    expect(nodesOf(result.snapshot, "kotlin", "File")).toEqual(["src/main/kotlin/shop/Cart.kt"]);
    expect(nodesOf(result.snapshot, "php", "File")).toEqual(["src/Checkout.php"]);
    expect(nodesOf(result.snapshot, "java", "Class")).toEqual([]);
    expect(stubs.java.calls).toEqual([]);
    expect(stubs.kotlin.calls).toEqual([]);
    expect(stubs.php.calls).toEqual([]);
  });

  it("says so in explicit warnings, a partial state and the sync-run-degraded markers", () => {
    const root = makeRoot(polyglotFiles());
    const result = serviceFor(root, createTreeSitterStubs()).runIndex(root);
    expect(result.state).toBe("partial");
    for (const label of ["Java", "Kotlin", "PHP"]) {
      expect(
        result.warnings.some((warning) => warning.startsWith(`synchronous run cannot perform deep ${label} symbol analysis`)),
        label,
      ).toBe(true);
    }
    const fingerprint = result.snapshot.meta.analyzerFingerprint;
    expect(fingerprint).toContain("|javastate=sync-run-degraded|");
    expect(fingerprint).toContain("|kotlinstate=sync-run-degraded|");
    expect(fingerprint).toContain("|phpstate=sync-run-degraded|");
  });

  it("names the registered adapter as the provenance of the L0 File nodes", () => {
    const adapters = createTestIndexingAdapters();
    for (const language of ["java", "kotlin", "php"]) {
      expect(l0LanguageAnalyzerId(language, adapters), language).toBe(`${language}-worker`);
      expect(l0LanguageAnalyzerVersion(language, adapters), language).toBe("0.1.0");
    }
  });
});

describe("a workspace without any analyzable source", () => {
  it("names all eight languages in the warning (sync and async)", async () => {
    const root = makeRoot({ "README.md": "# nothing\n", "src/view.phtml": "<p></p>\n", "src/legacy.inc": "x\n" });
    const syncResult = serviceFor(root, createTreeSitterStubs()).runIndex(root);
    const asyncResult = await serviceFor(root, createTreeSitterStubs()).runIndexAsync(root);
    for (const warnings of [syncResult.warnings, asyncResult.warnings]) {
      const warning = warnings.find((text) => text === NO_ANALYZABLE_SOURCES_WARNING);
      expect(warning).toBeDefined();
      for (const language of ["TypeScript", "C#", "Python", "Go", "Rust", "Java", "Kotlin", "PHP"]) {
        expect(warning, language).toContain(language);
      }
    }
    expect(syncResult.state).toBe("partial");
    expect(asyncResult.state).toBe("partial");
  });
});

describe("incremental runs", () => {
  async function fullRun(root: string, stubs: TreeSitterStubs) {
    const repository = new InMemoryGraphRepository();
    const service = serviceFor(root, stubs, repository);
    const first = await service.runIndexAsync(root);
    expect(first.outcome).toBe("published");
    return { service, first };
  }

  it("re-analyzes only the language whose file changed", async () => {
    const root = makeRoot(polyglotFiles());
    const stubs = createTreeSitterStubs();
    const { service } = await fullRun(root, stubs);

    writeAt(root, "src/main/java/shop/Orders.java", `${JAVA}// changed\n`);
    const result = await service.runIncrementalIndexAsync(root, ["src/main/java/shop/Orders.java"]);
    expect(result.outcome).toBe("published");
    expect(stubs.java.calls).toHaveLength(2);
    expect(stubs.kotlin.calls).toHaveLength(1);
    expect(stubs.php.calls).toHaveLength(1);
    expect(result.reanalyzedFiles).toBe(1);
    expect(nodesOf(result.snapshot, "kotlin", "Class")).toEqual(["kotlin.Cart"]);
    expect(nodesOf(result.snapshot, "php", "Class")).toEqual(["php.Checkout"]);
  });

  it("re-analyzes a changed Kotlin or PHP file the same way", async () => {
    const root = makeRoot(polyglotFiles());
    const stubs = createTreeSitterStubs();
    const { service } = await fullRun(root, stubs);

    writeAt(root, "src/main/kotlin/shop/Cart.kt", `${KOTLIN}// changed\n`);
    await service.runIncrementalIndexAsync(root, ["src/main/kotlin/shop/Cart.kt"]);
    expect([stubs.java.calls.length, stubs.kotlin.calls.length, stubs.php.calls.length]).toEqual([1, 2, 1]);

    writeAt(root, "src/Checkout.php", `${PHP}// changed\n`);
    await service.runIncrementalIndexAsync(root, ["src/Checkout.php"]);
    expect([stubs.java.calls.length, stubs.kotlin.calls.length, stubs.php.calls.length]).toEqual([1, 2, 2]);
  });

  it("republishes for a changed manifest without asking any language again", async () => {
    const root = makeRoot({ ...polyglotFiles(), "pom.xml": "<project><artifactId>shop</artifactId></project>\n" });
    const stubs = createTreeSitterStubs();
    const { service } = await fullRun(root, stubs);

    writeAt(root, "pom.xml", "<project><artifactId>shop-renamed</artifactId></project>\n");
    const result = await service.runIncrementalIndexAsync(root, ["pom.xml"]);
    expect(result.outcome).toBe("published");
    expect(result.reanalyzedFiles).toBe(0);
    expect([stubs.java.calls.length, stubs.kotlin.calls.length, stubs.php.calls.length]).toEqual([1, 1, 1]);
  });

  it("keeps the snapshot for a change that no language or manifest cares about", async () => {
    const root = makeRoot(polyglotFiles());
    const stubs = createTreeSitterStubs();
    const { service, first } = await fullRun(root, stubs);

    writeAt(root, "README.md", "# changed\n");
    const result = await service.runIncrementalIndexAsync(root, ["README.md"]);
    expect(result.outcome).toBe("unchanged");
    expect(result.snapshotId).toBe(first.snapshotId);
    expect([stubs.java.calls.length, stubs.kotlin.calls.length, stubs.php.calls.length]).toEqual([1, 1, 1]);
  });

  it("falls back to a full run when a language appears or disappears", async () => {
    const root = makeRoot({ "src/A.java": JAVA, "README.md": "x\n" });
    const stubs = createTreeSitterStubs();
    const { service } = await fullRun(root, stubs);

    writeAt(root, "src/Checkout.php", PHP);
    const result = await service.runIncrementalIndexAsync(root, ["src/Checkout.php"]);
    expect(result.outcome).toBe("published");
    expect(stubs.php.calls).toEqual([["src/Checkout.php"]]);
    expect(nodesOf(result.snapshot, "php", "Class")).toEqual(["php.Checkout"]);
    expect(result.snapshot.meta.analyzerFingerprint).toContain("|php-worker@0.1.0|");
  });
});

describe("the indexed adapter rows", () => {
  it("lists eight adapters in the documented order, the new three at symbolResolution L2", () => {
    const rows = buildIndexedAdapters(createTestIndexingAdapters());
    expect(rows.map((row) => row.language)).toEqual([
      "typescript",
      "csharp",
      "python",
      "go",
      "rust",
      "java",
      "kotlin",
      "php",
    ]);
    for (const row of rows.slice(5)) {
      expect(row.levels.astParse, row.language).toBe("L1");
      expect(row.levels.symbolResolution, row.language).toBe("L2");
      expect(row.analyzerId).toBe(`${row.language}-worker`);
      expect(row.source).toBe("adapters/jvm-php");
      expect(row.levels.frameworkLinkers.length).toBeGreaterThan(0);
    }
    expect(rows[5]?.levels.frameworkLinkers).toBe("spring-jaxrs-route-annotations (L3)");
    expect(rows[6]?.levels.frameworkLinkers).toBe("spring-route-annotations (L3)");
    expect(rows[7]?.levels.frameworkLinkers).toBe("laravel-symfony-route-pattern (L3)");
  });

  it("exposes the same rows through the adapter set the tests inject", () => {
    expect(createTestIndexingAdapters().indexedAdapters.map((row) => row.language)).toHaveLength(8);
  });
});
