/**
 * Test helper: writes the shipped tree-sitter assets (worker bundle stand-in,
 * runtime wasm and the three vendored grammars) into a fake package root, so a
 * fake package passes the doctor's built-in language check. The grammar bytes
 * are the real vendored files; the worker bundle is a one-line placeholder.
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

export const TREE_SITTER_ASSET_NAMES = [
  "web-tree-sitter.wasm",
  "tree-sitter-java.wasm",
  "tree-sitter-kotlin.wasm",
  "tree-sitter-php.wasm",
] as const;

export type TreeSitterAssetName = (typeof TREE_SITTER_ASSET_NAMES)[number];

function sourceOf(name: TreeSitterAssetName): string {
  return name === "web-tree-sitter.wasm"
    ? path.join(REPO_ROOT, "node_modules", "web-tree-sitter", name)
    : path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars", name);
}

export interface WriteTreeSitterAssetsOptions {
  /** Asset names left out of the package. */
  readonly omit?: readonly TreeSitterAssetName[];
  /** Leave out `dist/tree-sitter-worker.mjs`. */
  readonly omitWorkerBundle?: boolean;
}

/** Writes `<root>/dist/tree-sitter-worker.mjs` and `<root>/dist/tree-sitter/*.wasm`. */
export function writeTreeSitterAssets(root: string, options: WriteTreeSitterAssetsOptions = {}): void {
  const assetsDir = path.join(root, "dist", "tree-sitter");
  mkdirSync(assetsDir, { recursive: true });
  if (options.omitWorkerBundle !== true) {
    writeFileSync(path.join(root, "dist", "tree-sitter-worker.mjs"), "// worker bundle\n", "utf8");
  }
  for (const name of TREE_SITTER_ASSET_NAMES) {
    if (options.omit?.includes(name) === true) continue;
    copyFileSync(sourceOf(name), path.join(assetsDir, name));
  }
}
