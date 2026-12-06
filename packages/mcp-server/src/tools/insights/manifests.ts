import path from "node:path";

import type { ManifestFile } from "@causoryn/graph";
import { readOptionalBoundedTextFile } from "@causoryn/workspace/io";

import { throwIfCallCancelled } from "../../call-scope.js";
import type { ServiceDeps } from "../shared/service-deps.js";

/**
 * Manifest reading for the graph insights (dead-code entry points, manifest vs usage).
 *
 * The graph libraries do no file I/O: this is the one place a workspace file is opened
 * for them. Candidates come from the published inventory (never from the caller), each
 * path is re-checked by the workspace policy and read through the descriptor-based
 * bounded reader that refuses symbolic-link components. Counts and bytes are capped;
 * whatever is skipped is counted, so the result says what it did not read.
 */

/** The libraries accept at most this many manifests (`MAX_MANIFEST_FILES`). */
export const MAX_MANIFESTS = 200;
/** The libraries accept at most this much text per manifest. */
export const MAX_MANIFEST_FILE_BYTES = 1_048_576;
/**
 * The libraries accept manifest paths of at most this many characters (`ManifestFileSchema`);
 * a longer one would fail the whole call, so it is skipped and counted instead. Pinned by a
 * test against the real library.
 */
export const MAX_MANIFEST_PATH_CHARS = 1024;
/** Total text handed to one analysis. */
export const MAX_MANIFEST_BYTES_TOTAL = 8 * 1024 * 1024;

export interface ManifestSkips {
  /** Missing, not a regular file, reached through a link, or denied by the workspace policy. */
  readonly unreadable: number;
  readonly tooLarge: number;
  readonly overLimit: number;
  readonly overBudget: number;
  /** A relative path longer than {@link MAX_MANIFEST_PATH_CHARS} characters. */
  readonly pathTooLong: number;
}

export interface ManifestRead {
  readonly manifests: readonly ManifestFile[];
  /** Supported manifests in the published inventory. */
  readonly found: number;
  readonly skipped: ManifestSkips;
  readonly warnings: readonly string[];
}

const EXACT_NAMES: ReadonlySet<string> = new Set(["package.json", "pyproject.toml", "go.mod", "Cargo.toml"]);

/** Same file names the graph library's manifest parser understands (matched without RegExp). */
function isManifestName(baseName: string): boolean {
  if (EXACT_NAMES.has(baseName)) return true;
  const lower = baseName.toLowerCase();
  if (lower.endsWith(".csproj")) return true;
  if (!lower.endsWith(".txt")) return false;
  return lower.startsWith("requirements") || lower.endsWith("-requirements.txt");
}

function depthOf(relativePath: string): number {
  let depth = 0;
  for (let index = 0; index < relativePath.length; index += 1) {
    if (relativePath.charCodeAt(index) === 47) depth += 1;
  }
  return depth;
}

function compareManifestPaths(a: string, b: string): number {
  const byDepth = depthOf(a) - depthOf(b);
  if (byDepth !== 0) return byDepth;
  return a < b ? -1 : a > b ? 1 : 0;
}

function selectManifestPaths(deps: Pick<ServiceDeps, "repository">, workspaceId: string): string[] {
  const unique = new Set<string>();
  for (const file of deps.repository.listFiles(workspaceId)) {
    const relativePath = file.relativePath.split("\\").join("/");
    const baseName = relativePath.slice(relativePath.lastIndexOf("/") + 1);
    if (isManifestName(baseName)) unique.add(relativePath);
  }
  return [...unique].sort(compareManifestPaths);
}

function warningsOf(skipped: ManifestSkips): string[] {
  const warnings: string[] = [];
  if (skipped.unreadable > 0) {
    warnings.push(
      `${String(skipped.unreadable)} manifest(s) could not be read (missing, not a regular file, reached through a link, or denied by the workspace policy) and were skipped`,
    );
  }
  if (skipped.tooLarge > 0) {
    warnings.push(`${String(skipped.tooLarge)} manifest(s) larger than ${String(MAX_MANIFEST_FILE_BYTES)} bytes were skipped`);
  }
  if (skipped.overLimit > 0) {
    warnings.push(
      `only the first ${String(MAX_MANIFESTS)} manifests (shallowest first) were read; ${String(skipped.overLimit)} more were skipped`,
    );
  }
  if (skipped.overBudget > 0) {
    warnings.push(
      `the manifests read reached the ${String(MAX_MANIFEST_BYTES_TOTAL)}-byte budget; ${String(skipped.overBudget)} more were skipped`,
    );
  }
  if (skipped.pathTooLong > 0) {
    warnings.push(
      `${String(skipped.pathTooLong)} manifest(s) with a path longer than ${String(MAX_MANIFEST_PATH_CHARS)} characters were skipped (the analysis cannot take longer paths)`,
    );
  }
  return warnings;
}

export async function readWorkspaceManifests(
  deps: Pick<ServiceDeps, "policy" | "repository">,
  canonicalRoot: string,
  workspaceId: string,
): Promise<ManifestRead> {
  const candidates = selectManifestPaths(deps, workspaceId);
  const manifests: ManifestFile[] = [];
  const skipped = { unreadable: 0, tooLarge: 0, overLimit: 0, overBudget: 0, pathTooLong: 0 };
  let totalBytes = 0;
  for (const candidate of candidates) {
    throwIfCallCancelled();
    // Workspace content is untrusted: a path the libraries would refuse must not fail the whole call.
    if (candidate.length > MAX_MANIFEST_PATH_CHARS) {
      skipped.pathTooLong += 1;
      continue;
    }
    if (manifests.length >= MAX_MANIFESTS) {
      skipped.overLimit += 1;
      continue;
    }
    const decision = deps.policy.checkPath(canonicalRoot, candidate);
    if (!decision.allowed) {
      skipped.unreadable += 1;
      continue;
    }
    if (decision.relativePath.length > MAX_MANIFEST_PATH_CHARS) {
      skipped.pathTooLong += 1;
      continue;
    }
    const absolute = path.join(canonicalRoot, ...decision.relativePath.split("/"));
    const read = await readOptionalBoundedTextFile(absolute, MAX_MANIFEST_FILE_BYTES, { root: canonicalRoot });
    if (read.status === "missing") {
      skipped.unreadable += 1;
    } else if (read.status === "too-large") {
      skipped.tooLarge += 1;
    } else {
      const bytes = Buffer.byteLength(read.text, "utf8");
      if (totalBytes + bytes > MAX_MANIFEST_BYTES_TOTAL) {
        skipped.overBudget += 1;
      } else {
        totalBytes += bytes;
        manifests.push({ relativePath: decision.relativePath, content: read.text });
      }
    }
  }
  return { manifests, found: candidates.length, skipped, warnings: warningsOf(skipped) };
}
