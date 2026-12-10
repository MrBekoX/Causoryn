/**
 * Vitest global setup: builds the tree-sitter worker bundles (the production worker and the
 * test-only entry) and their assets into native/tree-sitter-worker/dist before any test runs. The
 * build is skipped when every output is newer than every input, so repeated runs cost a few
 * milliseconds. The output directory is ignored by git.
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

interface BuildModule {
  buildTreeSitterWorker(options: { withTestEntry?: boolean; force?: boolean }): Promise<{ built: boolean; outDir: string }>;
}

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "build-tree-sitter-worker.mjs");

export default async function setup(): Promise<void> {
  const script = (await import(pathToFileURL(SCRIPT).href)) as BuildModule;
  await script.buildTreeSitterWorker({ withTestEntry: true });
}
