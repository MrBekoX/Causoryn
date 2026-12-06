import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";

/**
 * Shared build helper: stages TypeScript's default library declarations
 * (`lib*.d.ts`) next to a bundle so the TypeScript adapter can resolve the
 * default lib (Array, Map, Promise, ...) outside the monorepo, where there is
 * no `node_modules/typescript/lib` to walk up to.
 *
 * Used by `packages/causoryn/scripts/build-package.mjs` (npm package,
 * `dist/typescript-lib/`) and `packages/mcp-server/scripts/build-bundle.mjs`
 * (bare bundle, `dist/typescript-lib/` and the staged Antigravity `scripts/`
 * copy). The directory name and the `lib.es2022.full.d.ts` marker file must stay
 * in step with `resolveTypeScriptLibDir` in `adapters/typescript/src/ts-lib-dir.ts`.
 *
 * The source is validated once; every destination is then built in a sibling
 * temporary directory and swapped in with a rename, so a reader never sees a
 * half-copied lib directory and a stale file from an older TypeScript version
 * can never survive a rebuild. The copy is deterministic (sorted names,
 * byte-for-byte, no timestamps).
 */

/** Directory name `resolveTypeScriptLibDir` probes next to the bundle. */
export const TYPESCRIPT_LIB_DIR_NAME = "typescript-lib";

const LIB_FILE_PATTERN = /^lib(\..+)?\.d\.ts$/;
const MARKER_FILE = "lib.es2022.full.d.ts";

/**
 * @param {object} options
 * @param {string} options.repoRoot repository root that holds `node_modules/typescript`
 * @param {string[]} options.destDirs destination directories (each replaced)
 * @param {string} [options.label] error-message prefix, e.g. `[build:package]`
 * @returns {string[]} staged file names, sorted
 */
export function stageTypeScriptLib({ repoRoot, destDirs, label = "[stage-typescript-lib]" }) {
  const sourceDir = path.join(repoRoot, "node_modules", "typescript", "lib");
  if (!existsSync(sourceDir)) {
    throw new Error(`${label} TypeScript lib directory not found: ${sourceDir}`);
  }
  const names = readdirSync(sourceDir)
    .filter((name) => LIB_FILE_PATTERN.test(name))
    .sort();
  if (!names.includes(MARKER_FILE)) {
    throw new Error(`${label} ${MARKER_FILE} not found`);
  }
  for (const destDir of destDirs) {
    const parent = path.dirname(destDir);
    mkdirSync(parent, { recursive: true });
    const staging = mkdtempSync(path.join(parent, `${path.basename(destDir)}.tmp-`));
    try {
      for (const name of names) {
        copyFileSync(path.join(sourceDir, name), path.join(staging, name));
      }
      rmSync(destDir, { recursive: true, force: true });
      renameSync(staging, destDir);
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }
  return names;
}
