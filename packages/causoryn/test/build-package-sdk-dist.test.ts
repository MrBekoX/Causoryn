import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BUILD_PACKAGE_SCRIPT = path.join(PKG_DIR, "scripts", "build-package.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-a15-2-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("A-15(2): build-package.mjs SDK dist matcher supports nested dist/<subdir>/*.mjs", () => {
  it("matches flat and nested @modelcontextprotocol dist/*.mjs paths while rejecting non-mjs paths", () => {
    const src = readFileSync(BUILD_PACKAGE_SCRIPT, "utf8");
    const line = src.split(/\r?\n/).find((l) => l.includes("node_modules\\/@modelcontextprotocol"));
    expect(line).toBeDefined();
    const match = /if \(!\/(.+)\/\.test\(inputKey\)\)/.exec(line ?? "");
    expect(match?.[1]).toBeDefined();
    const pattern = new RegExp(match?.[1] ?? "");

    expect(pattern.test("node_modules/@modelcontextprotocol/server/dist/stdio.mjs")).toBe(true);
    expect(pattern.test("node_modules/@modelcontextprotocol/server/dist/esm/server.mjs")).toBe(true);
    expect(
      pattern.test("../../node_modules/@modelcontextprotocol/core/dist/esm/shared/protocol.mjs"),
    ).toBe(true);

    expect(pattern.test("node_modules/@modelcontextprotocol/server/dist/esm/server.js")).toBe(false);
    expect(pattern.test("node_modules/@modelcontextprotocol/server/dist/esm/server.d.mts")).toBe(false);
    expect(pattern.test("node_modules/@modelcontextprotocol/server/dist//server.mjs")).toBe(false);
    expect(pattern.test("node_modules/other-pkg/dist/esm/server.mjs")).toBe(false);
  });

  it("discovers inlined third-party packages inside nested @modelcontextprotocol dist/<subdir>/*.mjs inputs", async () => {
    const root = makeTempDir("nested-sdk");
    const mcpServerPkgDir = path.join(root, "packages", "mcp-server");
    const nestedRel = "node_modules/@modelcontextprotocol/server/dist/esm/server.mjs";
    const nestedAbs = path.join(mcpServerPkgDir, ...nestedRel.split("/"));
    mkdirSync(path.dirname(nestedAbs), { recursive: true });
    writeFileSync(
      nestedAbs,
      [
        "//#region ../../node_modules/.pnpm/content-type@1.0.5/node_modules/content-type/index.js",
        "export const ct = true;",
        "//#endregion",
        "",
      ].join("\n"),
      "utf8",
    );

    const mod = (await import(pathToFileURL(BUILD_PACKAGE_SCRIPT).href)) as {
      resolveSdkInlinedPackages?: (
        repoRoot: string,
        mcpServerDir: string,
        metafile: {
          inputs: Record<string, unknown>;
          outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }>;
        },
      ) => Array<{ name: string; version: string; license: string }>;
    };
    expect(typeof mod.resolveSdkInlinedPackages).toBe("function");

    const components = mod.resolveSdkInlinedPackages!(root, mcpServerPkgDir, {
      inputs: { [nestedRel]: {} },
      outputs: { "dist/mcp-server.mjs": { inputs: { [nestedRel]: { bytesInOutput: 128 } } } },
    });
    expect(components).toHaveLength(1);
    expect(components[0]).toMatchObject({
      name: "content-type",
      version: "1.0.5",
      license: "MIT",
    });
  }, 60_000);
});
