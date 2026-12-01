import path from "node:path";

import { tokenizeBraceSource } from "./brace-tokenizer.js";
import { parseFileFactPayload } from "./file-facts.js";
import type { FileFactRecord } from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";

const TS_RESOLVE_CANDIDATE_EXTS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".d.ts",
];

function resolveRelativeTsSpecifier(
  fromRelativePath: string,
  specifier: string,
  knownPaths: ReadonlySet<string>,
): string | undefined {
  const fromDir = path.posix.dirname(fromRelativePath);
  const rawJoined = path.posix.normalize(
    fromDir === "." ? specifier : `${fromDir}/${specifier}`,
  );
  if (knownPaths.has(rawJoined)) return rawJoined;

  // TS ESM convention: `./foo.js` -> `./foo.ts` / `./foo.tsx`
  const strippedJs = rawJoined.replace(/\.(?:m?js|cjs|jsx)$/i, "");
  for (const ext of TS_RESOLVE_CANDIDATE_EXTS) {
    const candidate = `${strippedJs}${ext}`;
    if (knownPaths.has(candidate)) return candidate;
  }
  for (const ext of TS_RESOLVE_CANDIDATE_EXTS) {
    const indexCandidate = `${rawJoined}/index${ext}`;
    if (knownPaths.has(indexCandidate)) return indexCandidate;
  }
  return undefined;
}

/**
 * Pure O(n) static specifier scanner for TS/JS dirty files so incremental analysis
 * always includes newly added forward relative imports in compiler context.
 */
function scanTsSpecifiers(content: string): {
  readonly relativeSpecifiers: readonly string[];
  readonly hasNonRelativeWorkspaceSpecifier: boolean;
} {
  const tokens = tokenizeBraceSource(content, { isJsTs: true });
  const relativeSpecifiers: string[] = [];
  let hasNonRelativeWorkspaceSpecifier = false;

  const inspectLiteral = (rawLiteral: string): void => {
    if (rawLiteral.length < 2) return;
    const quote = rawLiteral[0];
    if (quote !== '"' && quote !== "'") return;
    const spec = rawLiteral.slice(1, -1);
    if (spec.length === 0) return;
    if (spec.startsWith("./") || spec.startsWith("../")) {
      relativeSpecifiers.push(spec);
    } else if (!spec.startsWith("node:")) {
      hasNonRelativeWorkspaceSpecifier = true;
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === "from" && i + 1 < tokens.length) {
      inspectLiteral(tokens[i + 1]!);
    } else if (
      tok === "import" &&
      i + 1 < tokens.length &&
      (tokens[i + 1]!.startsWith('"') || tokens[i + 1]!.startsWith("'"))
    ) {
      inspectLiteral(tokens[i + 1]!);
    } else if (
      (tok === "require" || tok === "import") &&
      tokens[i + 1] === "(" &&
      i + 2 < tokens.length
    ) {
      inspectLiteral(tokens[i + 2]!);
    }
  }

  return { relativeSpecifiers, hasNonRelativeWorkspaceSpecifier };
}

/**
 * Computes the minimal set of TS/JS files required as compiler context for `dirtyPaths`
 * (dirty files + transitive forward relative imports + any ambient `.d.ts` files).
 */
export function computeTsContextPaths(
  dirtyPaths: readonly string[],
  allTsEntries: readonly InventoryEntry[],
  cachedFactsByPath: ReadonlyMap<string, FileFactRecord>,
  hasTsConfig: boolean,
  hasWorkspacePackageJson: boolean,
): readonly InventoryEntry[] {
  const entryByPath = new Map(allTsEntries.map((e) => [e.relativePath, e]));
  const knownPaths = new Set(entryByPath.keys());
  const contextSet = new Set<string>(dirtyPaths);
  const queue = [...dirtyPaths];

  // Always include ambient `.d.ts` files in compiler context
  for (const entry of allTsEntries) {
    if (entry.relativePath.endsWith(".d.ts")) {
      contextSet.add(entry.relativePath);
    }
  }

  let needsFullWorkspaceContext = false;
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entry = entryByPath.get(current);
    if (entry === undefined) continue;

    // 1) Forward edges from cached fact (if available)
    const cached = cachedFactsByPath.get(current);
    if (cached !== undefined) {
      const parsed = parseFileFactPayload(cached);
      if (parsed !== undefined) {
        for (const dep of parsed.importedPaths) {
          if (knownPaths.has(dep) && !contextSet.has(dep)) {
            contextSet.add(dep);
            queue.push(dep);
          }
        }
      }
    }

    // 2) Live scan of current file's specifiers (captures newly added imports)
    const scanned = scanTsSpecifiers(entry.content);
    for (const spec of scanned.relativeSpecifiers) {
      const resolved = resolveRelativeTsSpecifier(current, spec, knownPaths);
      if (resolved !== undefined && !contextSet.has(resolved)) {
        contextSet.add(resolved);
        queue.push(resolved);
      }
    }
    if (
      scanned.hasNonRelativeWorkspaceSpecifier &&
      (hasTsConfig || hasWorkspacePackageJson)
    ) {
      // Path aliases / workspace packages configured in tsconfig or workspace package.json
      // may resolve to non-relative sibling files; fall back safely to full TS context to avoid losing edges.
      needsFullWorkspaceContext = true;
      break;
    }
  }

  if (needsFullWorkspaceContext) {
    return allTsEntries;
  }

  return allTsEntries.filter((entry) => contextSet.has(entry.relativePath));
}
