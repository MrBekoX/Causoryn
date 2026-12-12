import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { inspectBuiltInLanguages } from "../src/doctor-tree-sitter.js";
import { BUILT_IN_LANGUAGE_IDS } from "../src/index.js";
import { writeTreeSitterAssets } from "./helpers/tree-sitter-assets.js";

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const tempDirs: string[] = [];

function createTempRoot(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `causoryn-a10-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("A-10: inspectBuiltInLanguages verifies dist/tree-sitter-worker.mjs integrity", () => {
  it("rejects a 0-byte dist/tree-sitter-worker.mjs even when dist/bundle-manifest.json is absent", () => {
    const root = createTempRoot("empty-worker");
    const distDir = path.join(root, "dist");
    mkdirSync(path.join(distDir, "tree-sitter"), { recursive: true });
    cpSync(
      path.join(REPO_ROOT, "packages", "causoryn", "dist", "tree-sitter"),
      path.join(distDir, "tree-sitter"),
      { recursive: true },
    );
    writeFileSync(path.join(distDir, "tree-sitter-worker.mjs"), "", "utf8");

    const status = inspectBuiltInLanguages(root, null);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(status[id].status, id).toBe("warn");
      expect(status[id].mode, id).toBe("l0-l1-fallback");
      expect(status[id].problems.some((p) => p.includes("tree-sitter-worker.mjs"))).toBe(true);
    }
  });

  it("passes when dist/bundle-manifest.json pins tree-sitter-worker.mjs and the SHA-256 matches", () => {
    const root = createTempRoot("valid-manifest");
    writeTreeSitterAssets(root);
    const workerContent = "// verified tree-sitter worker bundle\nexport const ok = true;\n";
    writeFileSync(path.join(root, "dist", "tree-sitter-worker.mjs"), workerContent, "utf8");
    writeFileSync(
      path.join(root, "dist", "bundle-manifest.json"),
      JSON.stringify({ files: { "tree-sitter-worker.mjs": sha256Of(workerContent) } }, null, 2),
      "utf8",
    );

    const status = inspectBuiltInLanguages(root, null);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(status[id].status, id).toBe("ok");
      expect(status[id].problems, id).toEqual([]);
    }
  });

  it("rejects a non-empty tampered dist/tree-sitter-worker.mjs when its SHA-256 differs from dist/bundle-manifest.json", () => {
    const root = createTempRoot("tampered-worker");
    writeTreeSitterAssets(root);
    const original = "// original worker bundle\nexport const version = 1;\n";
    const tampered = "// tampered worker bundle\nexport const version = 2;\n";
    writeFileSync(path.join(root, "dist", "tree-sitter-worker.mjs"), tampered, "utf8");
    writeFileSync(
      path.join(root, "dist", "bundle-manifest.json"),
      JSON.stringify({ files: { "tree-sitter-worker.mjs": sha256Of(original) } }, null, 2),
      "utf8",
    );

    const status = inspectBuiltInLanguages(root, null);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(status[id].status, id).toBe("warn");
      expect(status[id].mode, id).toBe("l0-l1-fallback");
      expect(
        status[id].problems.some((p) => p.includes("tree-sitter-worker.mjs") && p.includes("SHA-256")),
        `${id}: ${JSON.stringify(status[id].problems)}`,
      ).toBe(true);
    }
    expect(JSON.stringify(status)).not.toContain(root);
  });

  it("rejects a corrupt dist/bundle-manifest.json fail-closed", () => {
    const root = createTempRoot("corrupt-manifest");
    writeTreeSitterAssets(root);
    writeFileSync(path.join(root, "dist", "bundle-manifest.json"), "{ invalid json", "utf8");

    const status = inspectBuiltInLanguages(root, null);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(status[id].status, id).toBe("warn");
      expect(status[id].problems.some((p) => p.includes("bundle-manifest.json"))).toBe(true);
    }
  });

  it("rejects a symlink in place of dist/tree-sitter-worker.mjs without leaking paths", () => {
    const root = createTempRoot("symlink-worker");
    writeTreeSitterAssets(root);
    const target = path.join(root, "dist", "tree-sitter-worker.mjs");
    const external = path.join(root, "outside-worker.mjs");
    writeFileSync(external, "// outside\n", "utf8");
    unlinkSync(target);
    try {
      symlinkSync(external, target, "file");
    } catch {
      return; // Symlink creation not permitted in this environment.
    }

    const status = inspectBuiltInLanguages(root, null);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(status[id].status, id).toBe("warn");
      expect(status[id].problems).toContain("tree-sitter-worker.mjs is not a regular file");
    }
    expect(JSON.stringify(status)).not.toContain(root);
  });
});
