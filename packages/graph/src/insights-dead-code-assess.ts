import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import { createDirLookup, type ResolvedEntries } from "./insights-dead-code-entries.js";
import type { DeadCodeLanguageCoverage } from "./insights-dead-code-types.js";
import type { UsageIndex } from "./insights-dead-code-usage.js";
import {
  capConfidence,
  cmp,
  confidenceRank,
  isSourcePath,
  languageOf,
  nodePath,
  ownerPrefix,
  simpleName,
  SYMBOL_KINDS,
  type InsightConfidence,
} from "./insights-graph-shared.js";
import { languageProfile } from "./insights-language-rules.js";

/**
 * Phases 2-3 of dead-code analysis: per-language coverage and the confidence assessor. The
 * assessor is the only place that decides how sure a "no incoming edge" is; every cap and its
 * reason live here, in one ordered list, so the order of caps can be read top to bottom.
 */

export const NO_USAGE_REASON =
  "no incoming usage edge (CALLS, REFERENCES, IMPORTS, INHERITS, IMPLEMENTS, ROUTES_TO, ...) in the graph";
const NO_IMPORTS_REASON = (language: string): string =>
  `no IMPORTS edges for ${language}; file usage is inferred from symbol usage only`;
const NO_REFERENCES_REASON =
  "type, JSX and value references are not represented as graph edges for this language: a symbol used only as a type annotation, a JSX component or a function passed as a value shows no usage edge";
const CSHARP_NO_REFERENCES_REASON =
  "type, parameter, generic-argument and property references are not represented as graph edges for C#: a record/DTO, DI-registered type or property used without a direct call or constructor shows no usage edge";
const IMPORTED_FILE_REASON =
  "the declaring file is imported by another file (incoming IMPORTS) but the graph does not record which names that import uses, so a named import may use the symbol";
const DYNAMIC_LOAD_REASON =
  "this analysis records no IMPORTS edge for a dynamic import() or a require() of a computed path, so a file loaded that way shows no usage";
const CLOSURE_REASON =
  "the file is reachable from a package entry (main, exports, bin or script) via IMPORTS: the symbol may be used through a named import or re-export that the graph does not record";

/** TS/JS and C# analyzers resolve calls but emit no REFERENCES edges, so they are judged per graph, not per language. */
function isReferenceBlind(language: string | undefined, index: UsageIndex): boolean {
  return (
    (language === "typescript" || language === "javascript" || language === "csharp") &&
    !index.referenceLanguages.has(language)
  );
}

function noReferencesReason(language: string | undefined): string {
  return language === "csharp" ? CSHARP_NO_REFERENCES_REASON : NO_REFERENCES_REASON;
}

export interface Coverage {
  readonly rows: DeadCodeLanguageCoverage[];
  readonly evaluatedLanguages: ReadonlySet<string>;
  /** Symbols per declaring file path (used for file-level evidence and the "declares nothing" cap). */
  readonly symbolsByPath: ReadonlyMap<string, readonly GraphNode[]>;
}

export function buildCoverage(snapshot: SnapshotGraph, index: UsageIndex): Coverage {
  const symbolsByPath = new Map<string, GraphNode[]>();
  const counts = new Map<string, { files: number; symbols: number }>();
  const countFor = (language: string): { files: number; symbols: number } => {
    const found = counts.get(language);
    if (found !== undefined) return found;
    const created = { files: 0, symbols: 0 };
    counts.set(language, created);
    return created;
  };
  for (const node of snapshot.nodes) {
    const language = languageOf(node);
    if (node.kind === "File" && isSourcePath(node.qualifiedName) && language !== undefined) {
      countFor(language).files += 1;
    } else if (SYMBOL_KINDS.has(node.kind) && language !== undefined) {
      countFor(language).symbols += 1;
      const path = nodePath(node);
      if (path !== undefined) {
        const list = symbolsByPath.get(path);
        if (list === undefined) symbolsByPath.set(path, [node]);
        else list.push(node);
      }
    }
  }
  const rows: DeadCodeLanguageCoverage[] = [...counts.entries()]
    .map(([language, found]) => {
      const hasUsageEdges = index.usageLanguages.has(language);
      const hasImportEdges = index.importLanguages.has(language);
      const profile = languageProfile(language);
      const notes: string[] = [];
      let maxConfidence: InsightConfidence = hasUsageEdges ? profile.cap : "low";
      if (!hasUsageEdges) notes.push(`no usage edges in the graph for ${language}; dead-code analysis skipped`);
      else {
        if (profile.reason !== undefined) notes.push(profile.reason);
        if (isReferenceBlind(language, index)) {
          maxConfidence = capConfidence(maxConfidence, "medium");
          notes.push(noReferencesReason(language));
        }
        if (!hasImportEdges) notes.push(NO_IMPORTS_REASON(language));
      }
      return {
        language,
        files: found.files,
        symbols: found.symbols,
        hasImportEdges,
        hasUsageEdges,
        evaluated: hasUsageEdges,
        maxConfidence,
        note: notes.join("; "),
      };
    })
    .sort((a, b) => cmp(a.language, b.language));
  return {
    rows,
    evaluatedLanguages: new Set(rows.filter((row) => row.evaluated).map((row) => row.language)),
    symbolsByPath,
  };
}

/** Files reachable (via IMPORTS) from any public, bin or script entry: named imports and re-exports hide symbol use there. */
function entryClosure(index: UsageIndex, entries: ResolvedEntries): Set<string> {
  const closure = new Set<string>();
  const queue: string[] = [];
  for (const group of [entries.public, entries.bin, entries.scripts]) {
    for (const path of group) {
      const file = index.fileByPath.get(path);
      if (file !== undefined && !closure.has(file.id)) {
        closure.add(file.id);
        queue.push(file.id);
      }
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    for (const next of index.importAdjacency.get(queue[head] as string) ?? []) {
      if (!closure.has(next)) {
        closure.add(next);
        queue.push(next);
      }
    }
  }
  return closure;
}

export interface Assessment {
  readonly confidence: InsightConfidence;
  /** The first reason is always NO_USAGE_REASON. */
  readonly reasons: string[];
}

export type Assessor = (node: GraphNode, path: string | undefined, language: string | undefined, isFile: boolean) => Assessment;

export interface AssessorInput {
  readonly index: UsageIndex;
  readonly entries: ResolvedEntries;
  readonly coverage: Coverage;
  readonly hasExplicitEntryPoints: boolean;
}

export function createAssessor(input: AssessorInput): Assessor {
  const { index, entries, coverage } = input;
  const closure = entryClosure(index, entries);
  const npmDirOf = createDirLookup(entries.npmDirs);
  const csprojDirOf = createDirLookup(entries.csprojDirs);
  const executableDirs = new Set(entries.executableProjectDirs);
  const maxByLanguage = new Map<string, InsightConfidence>(coverage.rows.map((row) => [row.language, row.maxConfidence]));

  /** Fallback when no containment edge names the owner: "Owner.member" / "Owner::member" in the same file. */
  const ownerByName = (node: GraphNode, path: string | undefined): string | undefined => {
    const prefix = ownerPrefix(node.qualifiedName);
    if (prefix === undefined) return undefined;
    return index.idsByQualifiedName
      .get(prefix)
      ?.find((id) => index.nodeById.get(id)?.location?.relativePath === path);
  };
  const hasHeritageOwner = (node: GraphNode, path: string | undefined): boolean => {
    const owners = index.ownersOf.get(node.id) ?? [];
    if (owners.some((owner) => index.heritageFrom.has(owner))) return true;
    if (owners.length > 0) return false;
    const byName = ownerByName(node, path);
    return byName !== undefined && index.heritageFrom.has(byName);
  };

  return (node, path, language, isFile) => {
    let level: InsightConfidence = "high";
    const reasons: string[] = [NO_USAGE_REASON];
    /** Applies a cap and records why. A cap equal to the current level is recorded too (all reasons stay visible). */
    const lower = (cap: InsightConfidence, reason: string): void => {
      if (confidenceRank(cap) > confidenceRank(level)) return;
      level = capConfidence(level, cap);
      reasons.push(reason);
    };
    const profile = languageProfile(language);
    const simple = simpleName(node.qualifiedName);

    // 1. How much the language's analysis can prove.
    if (language === "csharp") {
      const dir = path === undefined ? undefined : csprojDirOf(path);
      if (dir === undefined || !executableDirs.has(dir)) {
        lower("low", "C# types in a library (or unknown) project can be public API; the graph carries no visibility, so only a known executable project is judged confidently");
      } else {
        if (isReferenceBlind(language, index)) lower("medium", CSHARP_NO_REFERENCES_REASON);
        if (!isFile) {
          const fileId = path === undefined ? undefined : index.fileByPath.get(path)?.id;
          if (fileId !== undefined && index.importedFileIds.has(fileId)) lower("medium", IMPORTED_FILE_REASON);
        }
      }
    } else if (profile.reason !== undefined) {
      lower(profile.cap, profile.reason);
    }

    // 2. TS/JS: are package entry points known, and can the graph see how names are used?
    if (language === "typescript" || language === "javascript") {
      const dir = path === undefined ? undefined : npmDirOf(path);
      if (dir === undefined && !input.hasExplicitEntryPoints) {
        lower("medium", "package entry points are unknown (no package.json manifest supplied): an exported symbol may be public API");
      } else if (dir !== undefined && entries.unmatchedManifestDirs.has(dir)) {
        lower("medium", "a package entry declared in package.json matched no file in the graph, so the entry-point list may be incomplete");
      }
      if (entries.budgetExceeded) {
        lower("medium", "wildcard entry matching hit its work budget, so the entry-point list may be incomplete");
      }
      if (isFile) {
        // A file can be loaded without an IMPORTS edge: dynamic import(), require() of a computed path.
        if (isReferenceBlind(language, index)) lower("medium", DYNAMIC_LOAD_REASON);
      } else {
        const fileId = path === undefined ? undefined : index.fileByPath.get(path)?.id;
        if (fileId !== undefined && closure.has(fileId)) lower("medium", CLOSURE_REASON);
        if (isReferenceBlind(language, index)) lower("medium", NO_REFERENCES_REASON);
        if (fileId !== undefined && index.importedFileIds.has(fileId)) lower("medium", IMPORTED_FILE_REASON);
      }
    }

    // 3. What the node itself looks like.
    if (isFile) {
      if (language !== undefined && !index.importLanguages.has(language)) lower("low", NO_IMPORTS_REASON(language));
      if ((coverage.symbolsByPath.get(node.qualifiedName)?.length ?? 0) === 0) {
        lower("low", "the file declares no symbols in the graph; it may be a side-effect or script entry");
      }
    } else {
      if (index.dynamicNames.has(simple)) lower("low", `an unresolved call to '${simple}' exists: possible dynamic dispatch`);
      if (node.kind === "Method" && hasHeritageOwner(node, path)) {
        lower("low", "the method belongs to a type with base types or interfaces: it may be an override or interface implementation called through the base");
      }
      if (language === "go" && /^\p{Lu}/u.test(simple)) reasons.push("exported Go identifier: other modules may import it");
    }

    // 4. Never claim more than the language's coverage row promises (files and symbols alike).
    const ceiling = language === undefined ? undefined : maxByLanguage.get(language);
    if (ceiling !== undefined && confidenceRank(ceiling) < confidenceRank(level)) {
      lower(ceiling, `the coverage for ${language ?? "this language"} allows at most ${ceiling} confidence`);
    }
    return { confidence: level, reasons };
  };
}
