import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Third-party notices and SBOM for the vendored tree-sitter grammars. The three grammar files are
 * prebuilt WebAssembly binaries from upstream releases, so the package notices must carry their
 * licence text, copyright line, source and SHA-256, and the SBOM must list them as components
 * (the runtime, web-tree-sitter, is a bundled npm package and appears like the other ones).
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(path.dirname(PKG_DIR));
const BUILD_PACKAGE_PATH = path.join(PKG_DIR, "scripts", "build-package.mjs");
const SBOM_SCRIPT_PATH = path.join(REPO_ROOT, "scripts", "generate-sbom.mjs");
const LOCK_PATH = path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json");
const ASSETS_DIR = path.join(REPO_ROOT, "native", "tree-sitter-worker", "dist", "tree-sitter");

interface GrammarLock {
  readonly sha256: string;
  readonly version: string;
  readonly license: string;
  readonly copyright: string;
  readonly repository: string;
  readonly tag: string;
  readonly url: string;
}
interface Lock {
  readonly grammars: Readonly<Record<string, GrammarLock>>;
}
const LOCK = JSON.parse(readFileSync(LOCK_PATH, "utf8")) as Lock;
const LANGUAGES = ["java", "kotlin", "php"] as const;

interface BuildPackageModule {
  readonly renderTreeSitterGrammarNotices: (lock: Lock, assetsDir: string) => string[];
}
interface SbomComponent {
  readonly name: string;
  readonly version: string;
  readonly purl: string;
  readonly licenses: ReadonlyArray<{ readonly license: { readonly id?: string } }>;
  readonly hashes?: ReadonlyArray<{ readonly alg: string; readonly content: string }>;
  readonly externalReferences?: ReadonlyArray<{ readonly type: string; readonly url: string }>;
}
interface SbomModule {
  readonly buildCycloneDxSbom: (options: { readonly repoRoot: string }) => { readonly components: readonly SbomComponent[] };
}

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function loadBuildPackage(): Promise<BuildPackageModule> {
  return (await import(pathToFileURL(BUILD_PACKAGE_PATH).href)) as BuildPackageModule;
}

describe("grammar notices in THIRD-PARTY-NOTICES.md", () => {
  it("has a heading, source, SHA-256, copyright line and the full MIT text for each of the three grammars", async () => {
    const text = (await loadBuildPackage()).renderTreeSitterGrammarNotices(LOCK, ASSETS_DIR).join("\n");
    for (const id of LANGUAGES) {
      const entry = LOCK.grammars[id] as GrammarLock;
      expect(text).toContain(`### tree-sitter-${id} (${entry.version}) — ${entry.license}`);
      expect(text).toContain(entry.sha256);
      expect(text).toContain(entry.url);
      expect(text).toContain(entry.tag);
      for (const copyrightLine of entry.copyright.split("; ")) expect(text).toContain(copyrightLine);
    }
    expect(text.match(/Permission is hereby granted, free of charge/g)).toHaveLength(3);
    expect(text.match(/THE SOFTWARE IS PROVIDED "AS IS"/g)).toHaveLength(3);
  });

  it("is deterministic", async () => {
    const mod = await loadBuildPackage();
    expect(mod.renderTreeSitterGrammarNotices(LOCK, ASSETS_DIR)).toEqual(mod.renderTreeSitterGrammarNotices(LOCK, ASSETS_DIR));
  });

  it("refuses a grammar file that is not the one the lock pins", async () => {
    const dir = makeTempDir("causoryn-notices-ts-");
    for (const id of LANGUAGES) copyFileSync(path.join(ASSETS_DIR, `tree-sitter-${id}.wasm`), path.join(dir, `tree-sitter-${id}.wasm`));
    const tampered = path.join(dir, "tree-sitter-kotlin.wasm");
    const bytes = readFileSync(tampered);
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    writeFileSync(tampered, bytes);
    const mod = await loadBuildPackage();
    expect(() => mod.renderTreeSitterGrammarNotices(LOCK, dir)).toThrow(/tree-sitter-kotlin\.wasm/);
  });

  it("refuses a missing grammar file", async () => {
    const dir = makeTempDir("causoryn-notices-ts-");
    const mod = await loadBuildPackage();
    expect(() => mod.renderTreeSitterGrammarNotices(LOCK, dir)).toThrow(/tree-sitter-java\.wasm/);
  });
});

/** A repository root that holds only what the SBOM generator reads. */
function fakeSbomRoot(noticeLines: readonly string[]): string {
  const root = makeTempDir("causoryn-sbom-ts-");
  const pkgDir = path.join(root, "packages", "causoryn");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "causoryn", version: "1.2.3", license: "MIT" }), "utf8");
  writeFileSync(path.join(pkgDir, "THIRD-PARTY-NOTICES.md"), `${noticeLines.join("\n")}\n`, "utf8");
  const headerDir = path.join(root, "node_modules", "better-sqlite3", "deps", "sqlite3");
  mkdirSync(headerDir, { recursive: true });
  writeFileSync(path.join(headerDir, "sqlite3.h"), '#define SQLITE_VERSION        "3.99.9"\n', "utf8");
  return root;
}

describe("SBOM components for the grammars", () => {
  it("lists the web-tree-sitter runtime and the three grammars with licence MIT, source and SHA-256", async () => {
    const grammarNotices = (await loadBuildPackage()).renderTreeSitterGrammarNotices(LOCK, ASSETS_DIR);
    const root = fakeSbomRoot([
      "## 1. Bundled & Vendored JavaScript / Native Node.js Components",
      "",
      "### web-tree-sitter (0.27.2) — MIT",
      "",
      "## 3. Optional",
      "",
      ...grammarNotices,
    ]);
    const sbom = ((await import(pathToFileURL(SBOM_SCRIPT_PATH).href)) as SbomModule).buildCycloneDxSbom({ repoRoot: root });
    const byName = new Map(sbom.components.map((component) => [component.name, component]));

    expect(byName.get("web-tree-sitter")?.version).toBe("0.27.2");
    expect(byName.get("web-tree-sitter")?.purl).toBe("pkg:npm/web-tree-sitter@0.27.2");
    for (const id of LANGUAGES) {
      const entry = LOCK.grammars[id] as GrammarLock;
      const component = byName.get(`tree-sitter-${id}`);
      expect(component, `component tree-sitter-${id}`).toBeDefined();
      expect(component?.version).toBe(entry.version);
      expect(component?.purl).toContain(`tree-sitter-${id}@${entry.version}`);
      expect(component?.licenses).toEqual([{ license: { id: "MIT" } }]);
      expect(component?.hashes).toEqual([{ alg: "SHA-256", content: entry.sha256 }]);
      expect(component?.externalReferences?.map((reference) => reference.url)).toContain(entry.url);
    }
  });

  it("fails closed when a grammar entry has no SHA-256 line", async () => {
    const root = fakeSbomRoot([
      "## 4. Vendored Tree-sitter Grammars",
      "",
      "### tree-sitter-java (0.23.5) — MIT",
      "",
      "- Release asset: https://example.invalid/tree-sitter-java.wasm",
      "",
    ]);
    const mod = (await import(pathToFileURL(SBOM_SCRIPT_PATH).href)) as SbomModule;
    expect(() => mod.buildCycloneDxSbom({ repoRoot: root })).toThrow(/tree-sitter-java/);
  });
});
