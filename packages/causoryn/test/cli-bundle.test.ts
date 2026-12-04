import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BUILD_PACKAGE_PATH = path.join(PKG_DIR, "scripts", "build-package.mjs");

interface BuildPackageModule {
  readonly bundleCausorynCliEntry: (
    pkgDir?: string,
    options?: { readonly outfile?: string },
  ) => string;
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("causoryn CLI standalone bundling (ADR-014 Wave 1)", () => {
  it("keeps runtime dependencies empty and declares @causoryn/workspace only in devDependencies", () => {
    const pkgJson = JSON.parse(
      readFileSync(path.join(PKG_DIR, "package.json"), "utf8"),
    ) as {
      readonly dependencies?: Record<string, string>;
      readonly devDependencies?: Record<string, string>;
    };
    expect(pkgJson.dependencies).toEqual({});
    expect(pkgJson.devDependencies?.["@causoryn/workspace"]).toBe("0.5.3");
  });

  it("bundles src/index.ts into a self-contained ESM module with zero @causoryn/* runtime imports", async () => {
    const mod = (await import(pathToFileURL(BUILD_PACKAGE_PATH).href)) as BuildPackageModule;
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-cli-bundle-"));
    tempDirs.push(tempDir);
    writeFileSync(path.join(tempDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");
    const outfile = path.join(tempDir, "index.js");

    const written = mod.bundleCausorynCliEntry(PKG_DIR, { outfile });
    expect(written).toBe(outfile);

    const bundleText = readFileSync(outfile, "utf8");
    expect(/\bfrom\s+["']@causoryn\//.test(bundleText)).toBe(false);
    expect(/\bimport\s+["']@causoryn\//.test(bundleText)).toBe(false);
    expect(/\bimport\s*\(\s*["']@causoryn\//.test(bundleText)).toBe(false);
    expect(/\brequire\s*\(\s*["']@causoryn\//.test(bundleText)).toBe(false);
    expect(/(\/\/|\/\*)\s*eslint-(disable|enable)\b/.test(bundleText)).toBe(false);

    // Every runtime static import in the bundled CLI must be a node:* built-in.
    for (const match of bundleText.matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
      expect(match[1]).toMatch(/^node:/);
    }

    // Dynamically import from os.tmpdir() (outside repo node_modules) to prove zero runtime deps.
    const bundled = (await import(pathToFileURL(outfile).href)) as {
      readonly runCli?: unknown;
      readonly runDoctor?: unknown;
      readonly runSetup?: unknown;
    };
    expect(typeof bundled.runCli).toBe("function");
    expect(typeof bundled.runDoctor).toBe("function");
    expect(typeof bundled.runSetup).toBe("function");
  });
});
