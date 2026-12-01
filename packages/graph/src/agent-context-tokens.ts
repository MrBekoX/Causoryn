import type { GraphNode } from "@causoryn/domain";

import {
  nodeIdentityRelativePath,
  tokenizeSymbolText,
} from "@causoryn/domain/ports";
import {
  isTestSourceNode,
  MAX_FTS_FALLBACK_TOKENS,
  MAX_IDENTIFIER_SCAN_CHARS,
  MAX_QUERY_CONCEPTS,
  PROXIMITY_EXCLUDED_NODE_KINDS,
  roundScore,
  UNKNOWN_EXTERNAL_CALLER_PROPAGATION,
  type Candidate,
  type NodeTokenProfile,
  type QueryConcept,
} from "./agent-context-types.js";

/**
 * Görev metnini arama token kümesine indirir: harf/rakam dışı her karakter
 * ayraçtır; lowercase; distinct ve ilk-görülme sırasında döner.
 */
export function tokenizeTask(task: string): string[] {
  const parts = task.toLowerCase().split(/[^\p{L}\p{N}]+/u);
  return [...new Set(parts.filter((part) => part.length > 0))];
}

function isAsciiUpper(code: number): boolean {
  return code >= 65 && code <= 90;
}

function isAsciiLower(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Pure O(n) exact (unstemmed, non-compound) camelCase/PascalCase/ACRONYM/Unicode
 * identifier splitter with zero regex backtracking.
 */
function splitExactIdentifierTokens(raw: string): string[] {
  const clipped =
    raw.length > MAX_IDENTIFIER_SCAN_CHARS
      ? raw.slice(0, MAX_IDENTIFIER_SCAN_CHARS)
      : raw;
  const runs = clipped.split(/[^\p{L}\p{N}]+/u);
  const out: string[] = [];
  for (const run of runs) {
    if (run.length === 0) continue;
    let start = 0;
    for (let i = 1; i < run.length; i += 1) {
      const prev = run.charCodeAt(i - 1);
      const curr = run.charCodeAt(i);
      const next = i + 1 < run.length ? run.charCodeAt(i + 1) : 0;
      const lowerToUpper =
        (isAsciiLower(prev) || isAsciiDigit(prev)) && isAsciiUpper(curr);
      const acronymSplit =
        isAsciiUpper(prev) && isAsciiUpper(curr) && isAsciiLower(next);
      if (lowerToUpper || acronymSplit) {
        out.push(run.slice(start, i).toLowerCase());
        start = i;
      }
    }
    out.push(run.slice(start).toLowerCase());
  }
  return out;
}

/**
 * Extracts normalized POSIX directory segments and extension-stripped basename
 * from any Windows or POSIX relative file path (never reduces `.ts` files to `"ts"`).
 */
function extractPathParts(rawPath: string): {
  readonly directories: string;
  readonly basename: string;
} {
  const normalized = rawPath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  const directories = lastSlash >= 0 ? normalized.slice(0, lastSlash) : "";
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dotIndex = fileName.lastIndexOf(".");
  const basename = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
  return { directories, basename };
}

/** qualifiedName'in terminal segmenti (non-File semboller): harf/rakam/alt-tire dışına böl, sonuncu. */
function terminalIdentifier(qualifiedName: string): string {
  const parts = qualifiedName
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? qualifiedName;
}

/**
 * Builds deduplicated query concepts from the raw task text using both exact
 * unstemmed tokens and LocAgent stemmed tokens from `tokenizeSymbolText`.
 */
export function buildQueryConcepts(rawTask: string): {
  readonly concepts: readonly QueryConcept[];
  readonly meaningfulCount: number;
  readonly ftsFallbackTokens: readonly string[];
} {
  const rawWords = rawTask
    .split(/[^\p{L}\p{N}]+/u)
    .filter((part) => part.length > 0);
  const concepts: QueryConcept[] = [];
  const seenKeys = new Set<string>();
  let nextId = 0;

  for (const word of rawWords) {
    if (concepts.length >= MAX_QUERY_CONCEPTS) break;
    const exactParts = splitExactIdentifierTokens(word);
    for (const part of exactParts) {
      if (concepts.length >= MAX_QUERY_CONCEPTS) break;
      if (part.length === 0 || seenKeys.has(part)) continue;
      seenKeys.add(part);
      const stemmedMeaningful = tokenizeSymbolText(part, {
        stripStopWords: true,
        includeCompound: false,
      });
      const stemmedAll = tokenizeSymbolText(part, {
        stripStopWords: false,
        includeCompound: false,
      });
      const isStopWord = stemmedMeaningful.length === 0 && stemmedAll.length > 0;
      const meaningful = !isStopWord;
      const stemmedForms = meaningful ? stemmedMeaningful : stemmedAll;
      concepts.push({
        id: nextId,
        meaningful,
        exactForms: [part],
        stemmedForms: stemmedForms.length > 0 ? stemmedForms : [part],
      });
      nextId += 1;
    }
  }

  const meaningfulCount = concepts.reduce(
    (sum, c) => sum + (c.meaningful ? 1 : 0),
    0,
  );
  const ftsFallbackTokens = tokenizeSymbolText(rawTask, {
    stripStopWords: true,
    includeCompound: false,
  }).slice(0, MAX_FTS_FALLBACK_TOKENS);

  return { concepts, meaningfulCount, ftsFallbackTokens };
}

/**
 * Builds the LocAgent token profile for a graph node.
 */
export function buildNodeTokenProfile(node: GraphNode): NodeTokenProfile {
  const relPath = nodeIdentityRelativePath(node);
  if (node.kind === "File") {
    const filePath = relPath ?? node.qualifiedName;
    const { directories, basename } = extractPathParts(filePath);
    const primaryExact = new Set(splitExactIdentifierTokens(basename));
    const primaryStemmed = new Set(
      tokenizeSymbolText(basename, { stripStopWords: false, includeCompound: false }),
    );
    const pathExact = new Set(splitExactIdentifierTokens(directories));
    const pathStemmed = new Set(
      tokenizeSymbolText(directories, { stripStopWords: false, includeCompound: false }),
    );
    return { primaryExact, primaryStemmed, pathExact, pathStemmed };
  }

  const terminal = terminalIdentifier(node.qualifiedName);
  const primaryExact = new Set(splitExactIdentifierTokens(terminal));
  const primaryStemmed = new Set(
    tokenizeSymbolText(terminal, { stripStopWords: false, includeCompound: false }),
  );
  if (relPath === undefined) {
    return {
      primaryExact,
      primaryStemmed,
      pathExact: new Set(),
      pathStemmed: new Set(),
    };
  }
  const { directories, basename } = extractPathParts(relPath);
  const pathText = directories.length > 0 ? `${directories} ${basename}` : basename;
  const pathExact = new Set(splitExactIdentifierTokens(pathText));
  const pathStemmed = new Set(
    tokenizeSymbolText(pathText, { stripStopWords: false, includeCompound: false }),
  );
  return { primaryExact, primaryStemmed, pathExact, pathStemmed };
}

export interface ExactLexicalLegContext {
  readonly sortedNodes: readonly GraphNode[];
  readonly nodesById: ReadonlyMap<string, GraphNode>;
  readonly profilesByNodeId: ReadonlyMap<string, NodeTokenProfile>;
  readonly directContainedByFile: ReadonlyMap<string, readonly string[]>;
  readonly containingFileIdByNodeId: ReadonlyMap<string, string>;
  readonly fileNodeByPath: ReadonlyMap<string, GraphNode>;
  readonly incomingCallsToExternal: ReadonlyMap<string, readonly string[]>;
  readonly concepts: readonly QueryConcept[];
  readonly meaningfulCount: number;
  readonly getCandidate: (node: GraphNode) => Candidate;
}

function matchesAny(
  tokenSet: ReadonlySet<string>,
  forms: readonly string[],
): boolean {
  for (const form of forms) {
    if (tokenSet.has(form)) return true;
  }
  return false;
}

/**
 * Runs the exact-symbol & LocAgent lexical localization leg, including 1-hop
 * File -> Symbol concept rollup and 1-hop reverse-caller propagation from
 * matched UnknownExternal nodes.
 */
export function runExactLexicalLeg(ctx: ExactLexicalLegContext): void {
  const {
    sortedNodes,
    nodesById,
    profilesByNodeId,
    directContainedByFile,
    containingFileIdByNodeId,
    fileNodeByPath,
    incomingCallsToExternal,
    concepts,
    meaningfulCount,
    getCandidate,
  } = ctx;

  if (concepts.length === 0) return;

  const conceptDenominator = meaningfulCount > 0 ? meaningfulCount : concepts.length;
  const matchedConceptWeightsByNodeId = new Map<string, Map<number, number>>();
  const primaryMatchedConceptsByNodeId = new Map<string, Set<number>>();

  interface NodeLexicalEval {
    readonly node: GraphNode;
    readonly exactPrimary: Set<number>;
    readonly exactPath: Set<number>;
    readonly stemmedPrimary: Set<number>;
    readonly stemmedPath: Set<number>;
    readonly meaningfulExactPrimary: number;
    readonly meaningfulExactPath: number;
    readonly meaningfulStemmedPrimary: number;
    readonly meaningfulStemmedPath: number;
  }

  const evals: NodeLexicalEval[] = [];
  let exactSeedCount = 0;

  for (const node of sortedNodes) {
    if (PROXIMITY_EXCLUDED_NODE_KINDS.has(node.kind)) continue;
    const profile = profilesByNodeId.get(node.id);
    if (profile === undefined) continue;

    const exactPrimary = new Set<number>();
    const exactPath = new Set<number>();
    const stemmedPrimary = new Set<number>();
    const stemmedPath = new Set<number>();
    let meaningfulExactPrimary = 0;
    let meaningfulExactPath = 0;
    let meaningfulStemmedPrimary = 0;
    let meaningfulStemmedPath = 0;

    for (const concept of concepts) {
      if (matchesAny(profile.primaryExact, concept.exactForms)) {
        exactPrimary.add(concept.id);
        if (concept.meaningful) meaningfulExactPrimary += 1;
        continue;
      }
      if (matchesAny(profile.pathExact, concept.exactForms)) {
        exactPath.add(concept.id);
        if (concept.meaningful) meaningfulExactPath += 1;
      }
      if (concept.meaningful && matchesAny(profile.primaryStemmed, concept.stemmedForms)) {
        stemmedPrimary.add(concept.id);
        meaningfulStemmedPrimary += 1;
        continue;
      }
      if (
        concept.meaningful &&
        !exactPath.has(concept.id) &&
        matchesAny(profile.pathStemmed, concept.stemmedForms)
      ) {
        stemmedPath.add(concept.id);
        meaningfulStemmedPath += 1;
      }
    }

    const qualifiesExact =
      node.kind === "File"
        ? meaningfulCount > 0
          ? meaningfulExactPrimary + meaningfulExactPath > 0
          : exactPrimary.size + exactPath.size > 0
        : meaningfulCount > 0
          ? meaningfulExactPrimary > 0
          : exactPrimary.size > 0;

    if (qualifiesExact) {
      exactSeedCount += 1;
    }

    evals.push({
      node,
      exactPrimary,
      exactPath,
      stemmedPrimary,
      stemmedPath,
      meaningfulExactPrimary,
      meaningfulExactPath,
      meaningfulStemmedPrimary,
      meaningfulStemmedPath,
    });
  }

  for (const ev of evals) {
    const isFile = ev.node.kind === "File";
    const qualifiesExact = isFile
      ? meaningfulCount > 0
        ? ev.meaningfulExactPrimary + ev.meaningfulExactPath > 0
        : ev.exactPrimary.size + ev.exactPath.size > 0
      : meaningfulCount > 0
        ? ev.meaningfulExactPrimary > 0
        : ev.exactPrimary.size > 0;

    const stemmedPrimaryHits = ev.meaningfulStemmedPrimary;
    const pathHits = ev.meaningfulExactPath + ev.meaningfulStemmedPath;
    const qualifiesStemmed =
      stemmedPrimaryHits >= 2 ||
      (stemmedPrimaryHits >= 1 && pathHits >= 1) ||
      (exactSeedCount === 0 && (stemmedPrimaryHits >= 1 || (isFile && ev.meaningfulStemmedPath >= 1)));

    if (!qualifiesExact && !qualifiesStemmed) continue;

    const weights = new Map<number, number>();
    const primarySet = new Set<number>();

    for (const cid of ev.exactPrimary) {
      weights.set(cid, 1);
      primarySet.add(cid);
    }
    for (const cid of ev.stemmedPrimary) {
      if (!weights.has(cid)) {
        weights.set(cid, 1);
        primarySet.add(cid);
      }
    }

    const allowPathBonus = isFile || primarySet.size > 0;
    if (allowPathBonus) {
      for (const cid of ev.exactPath) {
        if (!weights.has(cid)) {
          weights.set(cid, 0.5);
        }
      }
      for (const cid of ev.stemmedPath) {
        if (!weights.has(cid)) {
          weights.set(cid, 0.5);
        }
      }
    }

    if (weights.size === 0) continue;

    let totalScore = 0;
    let meaningfulMatched = 0;
    for (const [cid, w] of weights) {
      totalScore += w;
      const concept = concepts[cid];
      if (concept !== undefined && (meaningfulCount === 0 || concept.meaningful)) {
        meaningfulMatched += 1;
      }
    }

    matchedConceptWeightsByNodeId.set(ev.node.id, weights);
    primaryMatchedConceptsByNodeId.set(ev.node.id, primarySet);

    const candidate = getCandidate(ev.node);
    candidate.scores.exact = totalScore;
    candidate.identifierOrBasenameBoost = primarySet.size;
    candidate.coverageRatio =
      conceptDenominator > 0 ? meaningfulMatched / conceptDenominator : 0;
    candidate.legs.add("exact-symbol");
  }

  // 1-hop File --CONTAINS--> Symbol concept rollup.
  for (const [fileId, childIds] of directContainedByFile) {
    const fileNode = nodesById.get(fileId);
    if (fileNode === undefined) continue;
    const childPrimaryConcepts = new Set<number>();
    for (const childId of childIds) {
      const childPrimary = primaryMatchedConceptsByNodeId.get(childId);
      if (childPrimary === undefined) continue;
      for (const cid of childPrimary) childPrimaryConcepts.add(cid);
    }
    if (childPrimaryConcepts.size === 0) continue;

    const existingWeights =
      matchedConceptWeightsByNodeId.get(fileId) ?? new Map<number, number>();
    let changed = false;
    for (const cid of childPrimaryConcepts) {
      const prev = existingWeights.get(cid);
      if (prev === undefined) {
        existingWeights.set(cid, 0.5);
        changed = true;
      } else if (prev < 0.75) {
        existingWeights.set(cid, 0.75);
        changed = true;
      }
    }
    if (!changed) continue;

    matchedConceptWeightsByNodeId.set(fileId, existingWeights);
    let totalScore = 0;
    let meaningfulMatched = 0;
    for (const [cid, w] of existingWeights) {
      totalScore += w;
      const concept = concepts[cid];
      if (concept !== undefined && (meaningfulCount === 0 || concept.meaningful)) {
        meaningfulMatched += 1;
      }
    }
    const candidate = getCandidate(fileNode);
    candidate.scores.exact = totalScore;
    candidate.coverageRatio =
      conceptDenominator > 0 ? meaningfulMatched / conceptDenominator : 0;
    candidate.legs.add("exact-symbol");
  }

  // 1-hop reverse-caller propagation from matched UnknownExternal nodes.
  const mergePropagatedWeights = (
    targetNode: GraphNode,
    sourceWeights: ReadonlyMap<number, number>,
  ): void => {
    const existingWeights =
      matchedConceptWeightsByNodeId.get(targetNode.id) ?? new Map<number, number>();
    let changed = false;
    for (const [cid, w] of sourceWeights) {
      const propagated = roundScore(w * UNKNOWN_EXTERNAL_CALLER_PROPAGATION);
      const prev = existingWeights.get(cid);
      if (prev === undefined || prev < propagated) {
        existingWeights.set(cid, propagated);
        changed = true;
      }
    }
    if (!changed) return;

    matchedConceptWeightsByNodeId.set(targetNode.id, existingWeights);
    let totalScore = 0;
    let meaningfulMatched = 0;
    for (const [cid, w] of existingWeights) {
      totalScore += w;
      const concept = concepts[cid];
      if (concept !== undefined && (meaningfulCount === 0 || concept.meaningful)) {
        meaningfulMatched += 1;
      }
    }
    const candidate = getCandidate(targetNode);
    candidate.scores.exact = roundScore(totalScore);
    candidate.coverageRatio =
      conceptDenominator > 0 ? meaningfulMatched / conceptDenominator : 0;
    candidate.legs.add("exact-symbol");
  };

  for (const node of sortedNodes) {
    if (node.kind !== "UnknownExternal") continue;
    const extWeights = matchedConceptWeightsByNodeId.get(node.id);
    if (extWeights === undefined || extWeights.size === 0) continue;
    const callerIds = incomingCallsToExternal.get(node.id);
    if (callerIds === undefined) continue;
    for (const callerId of callerIds) {
      const callerNode = nodesById.get(callerId);
      if (
        callerNode === undefined ||
        PROXIMITY_EXCLUDED_NODE_KINDS.has(callerNode.kind) ||
        callerNode.kind === "UnknownExternal" ||
        isTestSourceNode(callerNode)
      ) {
        continue;
      }
      mergePropagatedWeights(callerNode, extWeights);
      const containingFileId = containingFileIdByNodeId.get(callerNode.id);
      const callerRel = nodeIdentityRelativePath(callerNode);
      const fileNode =
        (containingFileId !== undefined ? nodesById.get(containingFileId) : undefined) ??
        (callerRel !== undefined
          ? fileNodeByPath.get(callerRel.replace(/\\/g, "/"))
          : undefined);
      if (
        fileNode !== undefined &&
        fileNode.id !== callerNode.id &&
        !isTestSourceNode(fileNode)
      ) {
        mergePropagatedWeights(fileNode, extWeights);
      }
    }
  }
}
