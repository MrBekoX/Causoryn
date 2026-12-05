import type { InventoryEntry } from "@causoryn/indexing";

import { compareStrings } from "./findings-order.js";

/**
 * Picks the package manifests (the input of the dead-code entry points and of the
 * dependency insight) out of the inventory the indexer already read through the
 * workspace access policy. Nothing here touches the file system.
 */

/** Same ceilings as the graph insights' `ManifestFilesSchema`. */
export const MAX_MANIFESTS = 200;
export const MAX_MANIFEST_CHARS = 1_048_576;

const MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "pyproject.toml",
  "requirements.txt",
  "go.mod",
  "cargo.toml",
]);

export interface ManifestSelection {
  readonly manifests: readonly { readonly relativePath: string; readonly content: string }[];
  /** Manifests left out because of the count or size ceilings. */
  readonly skipped: number;
}

function isManifestPath(relativePath: string): boolean {
  const slash = relativePath.lastIndexOf("/");
  const base = (slash === -1 ? relativePath : relativePath.slice(slash + 1)).toLowerCase();
  return MANIFEST_NAMES.has(base) || base.endsWith(".csproj");
}

export function selectManifests(entries: readonly InventoryEntry[]): ManifestSelection {
  const manifests: { relativePath: string; content: string }[] = [];
  let skipped = 0;
  for (const entry of entries) {
    if (!isManifestPath(entry.relativePath)) continue;
    if (entry.content.length > MAX_MANIFEST_CHARS || manifests.length >= MAX_MANIFESTS) {
      skipped += 1;
      continue;
    }
    manifests.push({ relativePath: entry.relativePath, content: entry.content });
  }
  manifests.sort((a, b) => compareStrings(a.relativePath, b.relativePath));
  return { manifests, skipped };
}
