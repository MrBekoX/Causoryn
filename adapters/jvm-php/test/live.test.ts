/**
 * Live tests: the adapter against the real built worker (real runtime, real grammars), through the
 * test-only bundle for every language and through the production bundle for the languages that are
 * registered in it. A language that is not registered yet is reported as skipped.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TreeSitterLanguage } from "@causoryn/domain";
import { LANGUAGE_V8_FLAGS, analyzeTreeSitterWorkspace } from "../src/index.js";
import { LANGUAGES } from "../src/worker/languages.js";
import { parseOnlyLanguages } from "../../../tests/helpers/parse-only-language.js";
import { WORKER_DIST_DIR } from "../../../tests/helpers/tree-sitter-worker-process.js";
import { EXTENSIONS, generateSmallFiles } from "./helpers/generated-sources.js";
import { makeTempDir, removeTempDirs } from "./helpers/stub-workers.js";
import { BUNDLES, PRODUCTION_BUNDLE } from "./helpers/worker-bundles.js";

afterEach(() => {
  removeTempDirs();
  vi.restoreAllMocks();
});

const ALL: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

function sampleFiles(language: TreeSitterLanguage): { path: string; content: string }[] {
  return generateSmallFiles(language, 12);
}

/** Copies a bundle and its assets directory into a fresh temp directory. */
function copyWorker(bundlePath: string, options: { readonly withAssets: boolean }): string {
  const dir = makeTempDir();
  const target = path.join(dir, path.basename(bundlePath));
  copyFileSync(bundlePath, target);
  if (options.withAssets) {
    mkdirSync(path.join(dir, "tree-sitter"));
    for (const name of ["web-tree-sitter.wasm", ...ALL.map((language) => `tree-sitter-${language}.wasm`)]) {
      copyFileSync(path.join(WORKER_DIST_DIR, "tree-sitter", name), path.join(dir, "tree-sitter", name));
    }
  }
  return target;
}

function shuffled<T>(items: readonly T[]): T[] {
  const copy = [...items];
  // A fixed permutation (reverse, then swap neighbours) keeps the test deterministic.
  copy.reverse();
  for (let index = 0; index + 1 < copy.length; index += 2) {
    const first = copy[index] as T;
    copy[index] = copy[index + 1] as T;
    copy[index + 1] = first;
  }
  return copy;
}

describe("the host-side adapter has the V8 flags of the worker's language supports", () => {
  it("matches the flags of the parse-only supports (the shape every registered language has)", () => {
    for (const [language, support] of Object.entries(parseOnlyLanguages())) {
      expect(LANGUAGE_V8_FLAGS[language as TreeSitterLanguage]).toEqual(support?.v8Flags);
    }
  });

  for (const language of ALL) {
    it.skipIf(LANGUAGES[language] === undefined)(`matches the flags of the registered ${language} support`, () => {
      expect(LANGUAGE_V8_FLAGS[language]).toEqual(LANGUAGES[language]?.v8Flags);
    });
  }
});

for (const bundle of BUNDLES) {
  describe(`live adapter runs: ${bundle.name}`, () => {
    for (const language of ALL) {
      const registered = bundle.languages.has(language);
      const label = registered ? language : `${language} (NOT RUN: not registered in the ${bundle.name})`;
      const analyze = (files: { path: string; content: string }[], workerPath = bundle.workerPath) =>
        analyzeTreeSitterWorkspace(language, { workspaceId: "live", files, options: { workerPath } });

      describe(label, () => {
        it.skipIf(!registered)("runs the real worker: ready, File nodes with the content hashes, language set", async () => {
          const files = sampleFiles(language);
          const result = await analyze(files);
          expect(result.workerAvailable).toBe(true);
          expect(result.warnings).toEqual([]);
          const fileNodes = result.nodes.filter((node) => node.kind === "File");
          expect(fileNodes.map((node) => node.relativePath)).toEqual(files.map((file) => file.path).sort());
          for (const node of fileNodes) {
            expect(node.language).toBe(language);
            expect(String(node.attributes?.["sourceHash"])).toMatch(/^[0-9a-f]{64}$/u);
          }
          expect(result.analyzerId).toBe(`${language}-worker`);
        });

        it.skipIf(!registered)("is deterministic: two runs and a shuffled file order give identical results", async () => {
          const files = sampleFiles(language);
          const first = JSON.stringify(await analyze(files));
          const second = JSON.stringify(await analyze(files));
          const reordered = JSON.stringify(await analyze(shuffled(files)));
          expect(second).toBe(first);
          expect(reordered).toBe(first);
        });

        it.skipIf(!registered)("a corrupted grammar copy makes the worker unavailable and gives L0 File nodes", async () => {
          vi.spyOn(console, "error").mockImplementation(() => undefined);
          const workerPath = copyWorker(bundle.workerPath, { withAssets: true });
          const grammar = path.join(path.dirname(workerPath), "tree-sitter", `tree-sitter-${language}.wasm`);
          const bytes = readFileSync(grammar);
          bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0xff;
          writeFileSync(grammar, bytes);
          const files = sampleFiles(language);
          const result = await analyze(files, workerPath);
          expect(result.workerAvailable).toBe(false);
          expect(result.state).toBe("partial");
          expect(result.coverageRatio).toBe(0);
          expect(result.warnings.join("\n")).toContain("GRAMMAR_INTEGRITY_FAILED");
          expect(result.nodes.map((node) => node.kind)).toEqual(files.map(() => "File"));
          expect(result.edges).toEqual([]);
        });

        it.skipIf(!registered)("a bundle copy without its assets directory is unavailable and gives L0 File nodes", async () => {
          vi.spyOn(console, "error").mockImplementation(() => undefined);
          const result = await analyze(sampleFiles(language), copyWorker(bundle.workerPath, { withAssets: false }));
          expect(result.workerAvailable).toBe(false);
          expect(result.warnings.join("\n")).toContain("GRAMMAR_INTEGRITY_FAILED");
          expect(result.nodes.every((node) => node.kind === "File")).toBe(true);
        });
      });
    }

    it("a missing worker bundle makes every language unavailable with L0 File nodes", async () => {
      vi.spyOn(console, "error").mockImplementation(() => undefined);
      for (const language of ALL) {
        const files = [{ path: `src/A.${EXTENSIONS[language]}`, content: "x" }];
        const result = await analyzeTreeSitterWorkspace(language, {
          workspaceId: "live",
          files,
          options: { workerPath: path.join(makeTempDir(), "gone", "worker.mjs") },
        });
        expect(result.workerAvailable).toBe(false);
        expect(result.state).toBe("partial");
        expect(result.coverageRatio).toBe(0);
        expect(result.nodes).toHaveLength(1);
        expect(result.nodes[0]?.kind).toBe("File");
        expect(result.warnings[0]).toMatch(/worker unavailable/);
      }
    });
  });
}

describe("the production bundle and the language registry", () => {
  for (const language of ALL) {
    it.skipIf(PRODUCTION_BUNDLE.languages.has(language))(
      `${language} is not registered yet: the worker rejects the request and the adapter falls back to L0`,
      async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const result = await analyzeTreeSitterWorkspace(language, {
          workspaceId: "live",
          files: sampleFiles(language),
          options: { workerPath: PRODUCTION_BUNDLE.workerPath },
        });
        expect(result.workerAvailable).toBe(false);
        expect(result.warnings.join("\n")).toContain("INVALID_ARGUMENT");
      },
    );
  }
});
