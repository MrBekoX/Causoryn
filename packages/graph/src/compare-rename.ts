import type { NodeKind } from "@causoryn/domain";

import {
  COMPARE_WARNING_RENAME_MATCHING_SKIPPED,
  RENAME_MATCHING_BUDGET,
  type CompareNodeIdentity,
  type DiffContentSetsOptions,
  type RenameComponents,
  type RenameConfidence,
  type RenameMatch,
  type UncertainMatch,
  type ValidatedNode,
} from "./compare-types.js";

/** Rename güven bantları (belgeli eşikler). */
const RENAME_THRESHOLD_HIGH = 0.75;
const RENAME_THRESHOLD_MEDIUM = 0.55;
const RENAME_THRESHOLD_LOW = 0.3;
const RENAME_THRESHOLD_UNCERTAIN = 0.15;

/** Ağırlıklı skor bileşenleri; toplam ağırlık 1.0'dır. */
const RENAME_WEIGHT_BASE_NAME = 0.4;
const RENAME_WEIGHT_SIGNATURE = 0.35;
const RENAME_WEIGHT_PATH = 0.25;

function isAsciiUpper(code: number): boolean {
  return code >= 0x41 && code <= 0x5a;
}

function isAsciiLower(code: number): boolean {
  return code >= 0x61 && code <= 0x7a;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/**
 * Camel-case word boundary before index `i` (> 0): an ASCII uppercase letter
 * that follows a lowercase letter or digit ("createPurchase" → create|Purchase),
 * or that ends an uppercase run and is followed by a lowercase letter
 * ("HTTPServer" → HTTP|Server). `charCodeAt` past the end is NaN (no match).
 */
function isCamelCaseBoundary(text: string, i: number): boolean {
  if (!isAsciiUpper(text.charCodeAt(i))) return false;
  const previous = text.charCodeAt(i - 1);
  return (
    isAsciiLower(previous) ||
    isAsciiDigit(previous) ||
    (isAsciiUpper(previous) && isAsciiLower(text.charCodeAt(i + 1)))
  );
}

/** Appends the runs of ASCII lowercase letters and digits in `lowered`. */
function collectAsciiWords(lowered: string, tokens: string[]): void {
  let start = -1;
  for (let i = 0; i < lowered.length; i += 1) {
    const code = lowered.charCodeAt(i);
    if (isAsciiLower(code) || isAsciiDigit(code)) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      tokens.push(lowered.slice(start, i));
      start = -1;
    }
  }
  if (start >= 0) tokens.push(lowered.slice(start));
}

/**
 * Camel-case aware tokenizer: one linear scan, no regular expression
 * (security scan F25, CWE-1333).
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  let pieceStart = 0;
  for (let i = 1; i <= text.length; i += 1) {
    if (i < text.length && !isCamelCaseBoundary(text, i)) continue;
    collectAsciiWords(text.slice(pieceStart, i).toLowerCase(), tokens);
    pieceStart = i;
  }
  return tokens;
}

/**
 * Jaccard similarity of two interned token sets; 1 when both are empty.
 */
function jaccard(a: ReadonlySet<number>, b: ReadonlySet<number>): number {
  if (a.size === 0 && b.size === 0) return 1;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

/** qualifiedName'in taban adı: son '/' ve son '.' sonrası bölüm. */
function baseNameOf(qualifiedName: string): string {
  const afterSlash = qualifiedName.slice(qualifiedName.lastIndexOf("/") + 1);
  return afterSlash.slice(afterSlash.lastIndexOf(".") + 1);
}

interface RenameCandidate {
  readonly validated: ValidatedNode;
  readonly baseNameId: number;
  readonly baseNameTokens: ReadonlySet<number>;
  readonly signatureId: number | null;
  readonly signatureTokens: ReadonlySet<number> | null;
  readonly pathId: number | null;
  readonly pathSegments: ReadonlySet<number> | null;
  /** Base-name tokens + signature tokens + path segments (work budget unit). */
  readonly cost: number;
}

type Interner = (text: string) => number;

function createInterner(): Interner {
  const ids = new Map<string, number>();
  return (text) => {
    let id = ids.get(text);
    if (id === undefined) {
      id = ids.size;
      ids.set(text, id);
    }
    return id;
  };
}

function internSet(values: readonly string[], intern: Interner): Set<number> {
  const set = new Set<number>();
  for (const value of values) set.add(intern(value));
  return set;
}

function prepareRenameCandidate(
  validated: ValidatedNode,
  intern: Interner,
): RenameCandidate {
  const { node } = validated;
  const baseName = baseNameOf(node.qualifiedName);
  const baseNameTokens = internSet(tokenize(baseName), intern);
  const signatureTokens =
    node.signature === undefined ? null : internSet(tokenize(node.signature), intern);
  const pathSegments =
    node.relativePath === undefined
      ? null
      : internSet(node.relativePath.split("/"), intern);
  return {
    validated,
    baseNameId: intern(baseName),
    baseNameTokens,
    signatureId: node.signature === undefined ? null : intern(node.signature),
    signatureTokens,
    pathId: node.relativePath === undefined ? null : intern(node.relativePath),
    pathSegments,
    cost:
      baseNameTokens.size + (signatureTokens?.size ?? 0) + (pathSegments?.size ?? 0),
  };
}

/** Equal text → 1, otherwise the Jaccard similarity of its token sets. */
function textSimilarity(
  fromId: number,
  fromTokens: ReadonlySet<number>,
  toId: number,
  toTokens: ReadonlySet<number>,
): number {
  return fromId === toId ? 1 : jaccard(fromTokens, toTokens);
}

interface RenameEvaluation {
  readonly score: number;
  readonly components: RenameComponents;
}

function evaluateRename(
  from: RenameCandidate,
  to: RenameCandidate,
): RenameEvaluation {
  const baseName = textSimilarity(
    from.baseNameId,
    from.baseNameTokens,
    to.baseNameId,
    to.baseNameTokens,
  );

  const signature =
    from.signatureId === null ||
    from.signatureTokens === null ||
    to.signatureId === null ||
    to.signatureTokens === null
      ? null
      : textSimilarity(from.signatureId, from.signatureTokens, to.signatureId, to.signatureTokens);

  const path =
    from.pathId === null ||
    from.pathSegments === null ||
    to.pathId === null ||
    to.pathSegments === null
      ? null
      : textSimilarity(from.pathId, from.pathSegments, to.pathId, to.pathSegments);

  let weighted = RENAME_WEIGHT_BASE_NAME * baseName;
  let weight = RENAME_WEIGHT_BASE_NAME;
  if (signature !== null) {
    weighted += RENAME_WEIGHT_SIGNATURE * signature;
    weight += RENAME_WEIGHT_SIGNATURE;
  }
  if (path !== null) {
    weighted += RENAME_WEIGHT_PATH * path;
    weight += RENAME_WEIGHT_PATH;
  }
  return {
    score: weighted / weight,
    components: { baseName, signature, path },
  };
}

function confidenceOf(score: number): RenameConfidence {
  if (score >= RENAME_THRESHOLD_HIGH) return "high";
  if (score >= RENAME_THRESHOLD_MEDIUM) return "medium";
  return "low";
}

function formatComponent(value: number | null): string {
  return value === null ? "-" : value.toFixed(2);
}

/** Same-kind rename candidates, each list in canonical (sorted key) order. */
interface RenameKindBucket {
  readonly removed: ValidatedNode[];
  readonly added: ValidatedNode[];
}

interface PreparedRenameBucket {
  readonly removed: readonly RenameCandidate[];
  readonly added: readonly RenameCandidate[];
}

const RENAME_SKIPPED_OUTCOME =
  "renames were not detected, so removed and added nodes are reported as they are";

/**
 * Applies RENAME_MATCHING_BUDGET (and the caller's shared budget, if any)
 * before any pair is scored.
 */
function planRenameMatching(
  removedCandidates: readonly ValidatedNode[],
  addedCandidates: readonly ValidatedNode[],
  options: DiffContentSetsOptions,
): readonly PreparedRenameBucket[] | null {
  const { onWarning, sharedBudget } = options;
  const buckets = new Map<NodeKind, RenameKindBucket>();
  const bucketOf = (kind: NodeKind): RenameKindBucket => {
    let bucket = buckets.get(kind);
    if (bucket === undefined) {
      bucket = { removed: [], added: [] };
      buckets.set(kind, bucket);
    }
    return bucket;
  };
  for (const node of removedCandidates) bucketOf(node.node.kind).removed.push(node);
  for (const node of addedCandidates) bucketOf(node.node.kind).added.push(node);

  const paired = [...buckets.values()].filter(
    (bucket) => bucket.removed.length > 0 && bucket.added.length > 0,
  );
  let candidatePairs = 0;
  for (const bucket of paired) candidatePairs += bucket.removed.length * bucket.added.length;
  if (candidatePairs > RENAME_MATCHING_BUDGET.maxCandidatePairs) {
    onWarning?.(
      `${COMPARE_WARNING_RENAME_MATCHING_SKIPPED}: ${String(candidatePairs)} same-kind removed/added ` +
        `candidate pairs exceed the rename matching budget of ` +
        `${String(RENAME_MATCHING_BUDGET.maxCandidatePairs)} pairs; ${RENAME_SKIPPED_OUTCOME}`,
    );
    return null;
  }
  if (sharedBudget !== undefined) {
    const pairsLeft = Math.max(0, sharedBudget.maxCandidatePairs - sharedBudget.usedCandidatePairs);
    if (candidatePairs > pairsLeft) {
      onWarning?.(
        `${COMPARE_WARNING_RENAME_MATCHING_SKIPPED}: ${String(candidatePairs)} same-kind removed/added ` +
          `candidate pairs exceed the ${String(pairsLeft)} pairs left of this call's cumulative rename ` +
          `matching budget of ${String(sharedBudget.maxCandidatePairs)} pairs; ${RENAME_SKIPPED_OUTCOME}`,
      );
      return null;
    }
  }

  const intern = createInterner();
  const prepared: PreparedRenameBucket[] = [];
  let tokenComparisons = candidatePairs;
  for (const bucket of paired) {
    const removed = bucket.removed.map((node) => prepareRenameCandidate(node, intern));
    const added = bucket.added.map((node) => prepareRenameCandidate(node, intern));
    let removedCost = 0;
    for (const candidate of removed) removedCost += candidate.cost;
    let addedCost = 0;
    for (const candidate of added) addedCost += candidate.cost;
    tokenComparisons += Math.min(added.length * removedCost, removed.length * addedCost);
    prepared.push({ removed, added });
  }
  if (tokenComparisons > RENAME_MATCHING_BUDGET.maxTokenComparisons) {
    onWarning?.(
      `${COMPARE_WARNING_RENAME_MATCHING_SKIPPED}: ${String(candidatePairs)} same-kind removed/added ` +
        `candidate pairs need up to ${String(tokenComparisons)} token comparisons, over the rename ` +
        `matching budget of ${String(RENAME_MATCHING_BUDGET.maxTokenComparisons)}; ${RENAME_SKIPPED_OUTCOME}`,
    );
    return null;
  }
  if (sharedBudget !== undefined) {
    const tokensLeft = Math.max(
      0,
      sharedBudget.maxTokenComparisons - sharedBudget.usedTokenComparisons,
    );
    if (tokenComparisons > tokensLeft) {
      onWarning?.(
        `${COMPARE_WARNING_RENAME_MATCHING_SKIPPED}: ${String(candidatePairs)} same-kind removed/added ` +
          `candidate pairs need up to ${String(tokenComparisons)} token comparisons, over the ` +
          `${String(tokensLeft)} left of this call's cumulative rename matching budget of ` +
          `${String(sharedBudget.maxTokenComparisons)}; ${RENAME_SKIPPED_OUTCOME}`,
      );
      return null;
    }
    sharedBudget.usedCandidatePairs += candidatePairs;
    sharedBudget.usedTokenComparisons += tokenComparisons;
  }
  return prepared;
}

export interface RenameMatchingResult {
  readonly renamed: RenameMatch[];
  readonly uncertain: UncertainMatch[];
  readonly consumedTargetKeys: Set<string>;
  readonly consumedBaseKeys: Set<string>;
  /** Yalnızca güvenli (low+) rename'ler kenar uçlarını yeniden eşler. */
  readonly renameMap: Map<string, CompareNodeIdentity>;
}

/**
 * Matches removed and added node candidates within same-kind buckets under
 * the per-diff and shared rename matching budgets.
 */
export function matchRenameCandidates(
  removedCandidates: readonly ValidatedNode[],
  addedCandidates: readonly ValidatedNode[],
  options: DiffContentSetsOptions,
): RenameMatchingResult {
  const renamed: RenameMatch[] = [];
  const uncertain: UncertainMatch[] = [];
  const consumedTargetKeys = new Set<string>();
  const consumedBaseKeys = new Set<string>();
  const renameMap = new Map<string, CompareNodeIdentity>();

  const buckets = planRenameMatching(removedCandidates, addedCandidates, options) ?? [];
  for (const bucket of buckets) {
    const consumed = new Uint8Array(bucket.added.length);
    for (const removedCandidate of bucket.removed) {
      let bestIndex = -1;
      let best: RenameEvaluation | undefined;
      for (let index = 0; index < bucket.added.length; index += 1) {
        const candidate = bucket.added[index];
        if (candidate === undefined || consumed[index] === 1) continue;
        const evaluation = evaluateRename(removedCandidate, candidate);
        if (evaluation.score < RENAME_THRESHOLD_UNCERTAIN) continue;
        if (best === undefined || evaluation.score > best.score) {
          best = evaluation;
          bestIndex = index;
        }
      }
      const bestCandidate = bucket.added[bestIndex];
      if (best === undefined || bestCandidate === undefined) continue;

      const removedNode = removedCandidate.validated;
      const addedNode = bestCandidate.validated;
      consumed[bestIndex] = 1;
      consumedTargetKeys.add(addedNode.key);
      consumedBaseKeys.add(removedNode.key);
      const { score, components } = best;
      if (score >= RENAME_THRESHOLD_LOW) {
        const confidence = confidenceOf(score);
        renamed.push({
          from: removedNode.identity,
          to: addedNode.identity,
          confidence,
          score,
          components,
          reason:
            `rename-evidence baseName=${formatComponent(components.baseName)} ` +
            `signature=${formatComponent(components.signature)} ` +
            `path=${formatComponent(components.path)} ` +
            `score=${score.toFixed(2)} confidence=${confidence}`,
        });
        renameMap.set(removedNode.key, addedNode.identity);
      } else {
        uncertain.push({
          from: removedNode.identity,
          to: addedNode.identity,
          score,
          reason:
            `rename-candidate-below-threshold score=${score.toFixed(2)} ` +
            `renameThreshold=${RENAME_THRESHOLD_LOW.toFixed(2)}`,
        });
      }
    }
  }

  return { renamed, uncertain, consumedTargetKeys, consumedBaseKeys, renameMap };
}
