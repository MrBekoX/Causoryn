import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { IndexService } from "../src/index.js";
import { adaptersWithTreeSitter, createTreeSitterStubs } from "./helpers/tree-sitter-stubs.js";

/**
 * The synchronous incremental entry takes the same route for Java, Kotlin and PHP as for the other
 * worker-backed languages: a workspace with such a file is never rebuilt from its TypeScript files
 * alone, which would drop the File nodes and the cached file facts of those languages.
 */

const FIXED_NOW = "2026-12-06T00:00:00.000Z";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(files: Readonly<Record<string, string>>): string {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "causoryn-sync-incremental-")));
  roots.push(root);
  for (const [relativePath, content] of Object.entries(files)) writeAt(root, relativePath, content);
  return root;
}

function writeAt(root: string, relativePath: string, content: string): void {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, "utf8");
}

const LANGUAGE_FILES = {
  java: { file: "src/main/java/shop/Orders.java", content: "package shop;\npublic class Orders { }\n" },
  kotlin: { file: "src/main/kotlin/shop/Cart.kt", content: "package shop\nclass Cart\n" },
  php: { file: "src/Checkout.php", content: "<?php\nnamespace Shop;\nclass Checkout {}\n" },
} as const;

describe("runIncrementalIndex after a TypeScript edit in a workspace with a worker-backed language", () => {
  for (const language of ["java", "kotlin", "php"] as const) {
    it(`${language}: keeps the File node and the cached facts and reports the sync-degraded state`, async () => {
      const { file, content } = LANGUAGE_FILES[language];
      const root = makeRoot({ "src/a.ts": "export const a = 1;\n", [file]: content });
      const repository = new InMemoryGraphRepository();
      const service = new IndexService({
        workspaceId: "ws-sync-incremental",
        policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
        repository,
        adapters: adaptersWithTreeSitter(createTreeSitterStubs()),
        clock: () => FIXED_NOW,
        limits: { maxFiles: 100 },
      });

      const full = await service.runIndexAsync(root);
      expect(full.snapshot.nodes.some((node) => node.kind === "File" && node.qualifiedName === file)).toBe(true);
      const factsBefore = repository.listFileFacts("ws-sync-incremental").filter((fact) => fact.language === language);
      expect(factsBefore.map((fact) => fact.relativePath)).toEqual([file]);

      writeAt(root, "src/a.ts", "export const a = 2;\n");
      const incremental = service.runIncrementalIndex(root, ["src/a.ts"]);

      expect(incremental.published).toBe(true);
      expect(incremental.snapshot.nodes.some((node) => node.kind === "File" && node.qualifiedName === file)).toBe(true);
      expect(incremental.state).toBe("partial");
      expect(incremental.snapshot.meta.analyzerFingerprint).toContain(`|${language}state=sync-run-degraded|`);
      const factsAfter = repository.listFileFacts("ws-sync-incremental").filter((fact) => fact.language === language);
      expect(factsAfter.map((fact) => fact.relativePath)).toEqual([file]);
    });
  }
});
