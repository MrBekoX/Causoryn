import type { GraphNode, NodeKind, SnapshotGraph } from "@causoryn/domain";

import {
  GraphRepositoryError,
  nodeIdentityRelativePath,
  type SymbolSearchStore,
} from "@causoryn/domain/ports";

/** TŞ v2.1 §20 (Sayfa 22) resource budget tavanlarının GPS dilimi. */
export interface AgentContextAppliedLimits {
  /** Paket token bütçesi tavanı (estimatedTokens, chars/4). */
  readonly tokenBudget: number;
  /** graph-proximity BFS derinlik tavanı. */
  readonly maxProximityDepth: number;
}

export const AGENT_CONTEXT_LIMIT_CEILINGS: AgentContextAppliedLimits = {
  tokenBudget: 4096,
  maxProximityDepth: 4,
};

/** Verilmediğinde kullanılan varsayılanlar (tavanların altında). */
export const DEFAULT_TOKEN_BUDGET = 2048;
export const DEFAULT_PROXIMITY_DEPTH = 2;

/** graph-proximity BFS ayrık keşif tavanı (TŞ §20 maxNodes düzeni). */
export const MAX_PROXIMITY_NODES = 250;

/** FTS arama çağrısı isabet tavanı. */
export const MAX_FTS_HITS = 50;

/** Multi-token FTS fallback query cap (when full-phrase search returns 0 hits). */
export const MAX_FTS_FALLBACK_TOKENS = 8;

/** Tek contextItem'ın taşıyacağı kanıt kimliği tavanı. */
export const MAX_ITEM_EVIDENCE_IDS = 8;

/** Maximum character length scanned per identifier segment (matches symbol-tokens.ts O(n) guard). */
export const MAX_IDENTIFIER_SCAN_CHARS = 4_096;

/** Maximum distinct query concepts evaluated per task (matches symbol-tokens.ts MAX_TOKENS). */
export const MAX_QUERY_CONCEPTS = 64;

/** Root container kinds excluded from code localization & proximity BFS traversal. */
export const PROXIMITY_EXCLUDED_NODE_KINDS: ReadonlySet<string> = new Set([
  "Workspace",
  "Repository",
]);

/** Query tokens indicating explicit interest in tests, specs, fixtures, or mocks. */
export const TEST_INTENT_TOKENS: ReadonlySet<string> = new Set([
  "test",
  "tests",
  "spec",
  "specs",
  "fixture",
  "fixtures",
  "vitest",
  "jest",
  "mock",
]);

/** Concept-weight decay for 1-hop reverse-caller propagation from matched UnknownExternal nodes. */
export const UNKNOWN_EXTERNAL_CALLER_PROPAGATION = 0.9;

/** Final-score priority multipliers favoring production source over test files & external stubs. */
export const PRIORITY_MULTIPLIER_PRODUCTION = 1.0;
export const PRIORITY_MULTIPLIER_TEST = 0.45;
export const PRIORITY_MULTIPLIER_UNKNOWN_EXTERNAL = 0.35;

/**
 * Sözleşme node türleri (sprint-5 D7): contract ayakının SNAPSHOT kaynağı.
 */
export const AGENT_CONTEXT_CONTRACT_NODE_KINDS: readonly NodeKind[] = [
  "ApiContract",
  "EventContract",
  "SchemaContract",
  "ContractVersion",
];

export const AGENT_CONTEXT_CONTRACT_NODE_KIND_SET: ReadonlySet<string> = new Set(
  AGENT_CONTEXT_CONTRACT_NODE_KINDS,
);

/** Sıralı ayak kimlikleri; LEG_ORDER sırası = öncelik sırası. */
export type AgentContextLeg =
  | "exact-symbol"
  | "graph-proximity"
  | "contract"
  | "freshness"
  | "fts";

export const LEG_ORDER: readonly AgentContextLeg[] = [
  "exact-symbol",
  "graph-proximity",
  "contract",
  "freshness",
  "fts",
];

/** Dosya tazelik kaydı: çağıran envanterden (TŞ §9 files.updatedAt) taşınır. */
export interface FileFreshness {
  readonly relativePath: string;
  readonly updatedAt: string;
}

/**
 * Agent GPS girdisi (TŞ §10.2 task/candidateScope/tokenBudget çekirdek karşılığı).
 */
export interface AgentContextInput {
  /** Görev metni = arama sorgusu (yalnızca arama verisi; çıktıya yazılmaz). */
  readonly task: string;
  /** Paket token bütçesi (estimatedTokens, chars/4). Varsayılan 2048. */
  readonly tokenBudget?: number;
  /** graph-proximity BFS derinliği. Varsayılan 2, tavan 4. */
  readonly maxProximityDepth?: number;
  readonly contractSymbols?: readonly string[];
  /** symbol_fts deposu (SQLite gerçeklemesi; yoksa ayak atlanır). */
  readonly symbolSearch?: SymbolSearchStore;
  /** Dosya updatedAt eşlemesi (yoksa freshness ayakı atlanır). */
  readonly fileFreshness?: readonly FileFreshness[];
}

/** Ayak × skor tablosu; her aday için ayak başına katkı puanı. */
export interface AgentContextScores {
  readonly exact: number;
  readonly proximity: number;
  readonly contract: number;
  readonly freshness: number;
  readonly fts: number;
}

/** Atlanan (degrade) ayak + nedeni; hata değil, raporlanan eksiklik. */
export interface DegradedLeg {
  readonly leg: AgentContextLeg;
  readonly reason: string;
}

/** Tek bağlam öğesi (TŞ §15 contextItems). */
export interface AgentContextItem {
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly relativePath?: string;
  /** Dar span: node'un kaynak konumu (yalnızca satır aralığı). */
  readonly span?: { readonly startLine: number; readonly endLine: number };
  /** Katkı veren ayaklar; kanonik ayak (öncelik) sırasında. */
  readonly legs: readonly AgentContextLeg[];
  readonly scores: AgentContextScores;
  /** proximity BFS derinliği (seed 0); proximity katkısı yoksa yoktur. */
  readonly proximityDepth?: number;
  /** Açıklanabilirlik: parent kenar (veya seed için temas kenarları) kanıtları. */
  readonly evidenceIds: readonly string[];
  /** Sabit şablon gerekçe (görev metni asla interpole edilmez). */
  readonly reason: string;
  readonly estimatedTokens: number;
}

/** Agent GPS sonucu: paket + muhasebe (TŞ §10.2 "rationale, omissions"). */
export interface AgentContextResult {
  readonly snapshotId: string;
  readonly snapshotState: SnapshotGraph["meta"]["state"];
  /** Normalize edilmiş (lowercase, ayrıştırılmış) distinct sorgu tokenları. */
  readonly queryTokens: readonly string[];
  /** Uygulanan (clamp sonrası) token bütçesi. */
  readonly tokenBudget: number;
  /** Paket toplam estimatedTokens: dahil item'ların toplamı (chars/4). */
  readonly estimatedTokens: number;
  readonly contextItems: readonly AgentContextItem[];
  /** Bütçe yüzünden pakete alınamayan aday sayısı. */
  readonly omittedCount: number;
  /** Bütçe öncesi toplam aday sayısı. */
  readonly candidateCount: number;
  /** Girdisi verilen ve koşan ayaklar (kanonik sıra). */
  readonly legsApplied: readonly AgentContextLeg[];
  /** Girdisi verilmediği için atlanan ayaklar + nedeni (hata değil). */
  readonly degradedLegs: readonly DegradedLeg[];
  readonly rationales: readonly string[];
}

/** Aday başına dahili birikim; çıktı tipi değil, hesap ara yapısı. */
export interface Candidate {
  readonly node: GraphNode;
  readonly scores: {
    exact: number;
    proximity: number;
    contract: number;
    freshness: number;
    fts: number;
  };
  readonly legs: Set<AgentContextLeg>;
  /** proximity BFS derinliği; undefined = BFS ile ulaşilmadı. */
  depth?: number;
  /** BFS'e giren kenarın kimliği (evidence kaynağı). */
  parentEdgeId?: string;
  /** LocAgent internal tie-breaking signals (never serialized onto public schema). */
  coverageRatio: number;
  identifierOrBasenameBoost: number;
  structuralImportance: number;
}

export interface QueryConcept {
  readonly id: number;
  readonly meaningful: boolean;
  readonly exactForms: readonly string[];
  readonly stemmedForms: readonly string[];
}

export interface NodeTokenProfile {
  readonly primaryExact: ReadonlySet<string>;
  readonly primaryStemmed: ReadonlySet<string>;
  readonly pathExact: ReadonlySet<string>;
  readonly pathStemmed: ReadonlySet<string>;
}

/** BFS komşuluk girdisi: kenar kimliği + karşı uç. */
export interface ProximityNeighbor {
  readonly edgeId: string;
  readonly other: string;
}

export function roundScore(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function cmpAgentContext(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Kanonik tie-break: [qualifiedName, kind, nodeId]. */
export function compareAgentContextNodeKey(a: GraphNode, b: GraphNode): number {
  if (a.qualifiedName !== b.qualifiedName) {
    return a.qualifiedName < b.qualifiedName ? -1 : 1;
  }
  if (a.kind !== b.kind) {
    return a.kind < b.kind ? -1 : 1;
  }
  if (a.id !== b.id) {
    return a.id < b.id ? -1 : 1;
  }
  return 0;
}

/**
 * Pure O(n) test-path detector (Windows + POSIX safe, zero regexes).
 */
export function isTestPath(rawPath: string | undefined): boolean {
  if (rawPath === undefined || rawPath.length === 0) return false;
  const normalized = rawPath.replace(/\\/g, "/").toLowerCase();
  if (
    normalized.startsWith("test/") ||
    normalized.startsWith("tests/") ||
    normalized.startsWith("__tests__/") ||
    normalized.includes("/test/") ||
    normalized.includes("/tests/") ||
    normalized.includes("/__tests__/")
  ) {
    return true;
  }
  const lastSlash = normalized.lastIndexOf("/");
  const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const dotIdx = fileName.lastIndexOf(".");
  const stem = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  return stem.endsWith(".test") || stem.endsWith(".spec") || stem.endsWith(".tests");
}

export function isTestSourceNode(node: GraphNode): boolean {
  if (node.kind === "Test") return true;
  if (isTestPath(nodeIdentityRelativePath(node))) return true;
  return node.kind === "File" && isTestPath(node.qualifiedName);
}

export function hasTestIntent(
  queryTokens: readonly string[],
  concepts: readonly QueryConcept[],
): boolean {
  if (queryTokens.some((token) => TEST_INTENT_TOKENS.has(token))) {
    return true;
  }
  return concepts.some((concept) =>
    concept.exactForms.some((form) => TEST_INTENT_TOKENS.has(form)),
  );
}

export function invalidAgentContextInput(message: string): GraphRepositoryError {
  return new GraphRepositoryError("graph/agent-context-invalid-input", message);
}

/** Girdi doğrulama + clamp: uygulanacak limitleri üretir, rationale yazar. */
export function resolveAgentContextLimits(
  input: AgentContextInput,
  rationales: string[],
): { tokenBudget: number; maxProximityDepth: number } {
  const tokenBudget = input.tokenBudget ?? DEFAULT_TOKEN_BUDGET;
  if (
    typeof tokenBudget !== "number" ||
    !Number.isInteger(tokenBudget) ||
    tokenBudget < 1
  ) {
    throw invalidAgentContextInput(
      `tokenBudget must be a positive integer (0 and fractional values are rejected): ${String(tokenBudget)}`,
    );
  }
  const maxProximityDepth = input.maxProximityDepth ?? DEFAULT_PROXIMITY_DEPTH;
  if (
    typeof maxProximityDepth !== "number" ||
    !Number.isInteger(maxProximityDepth) ||
    maxProximityDepth < 1
  ) {
    throw invalidAgentContextInput(
      `maxProximityDepth must be a positive integer: ${String(maxProximityDepth)}`,
    );
  }
  let appliedBudget = tokenBudget;
  let appliedDepth = maxProximityDepth;
  if (appliedBudget > AGENT_CONTEXT_LIMIT_CEILINGS.tokenBudget) {
    rationales.push(
      `tokenBudget=${String(tokenBudget)} exceeds the ceiling and was clamped to ${String(AGENT_CONTEXT_LIMIT_CEILINGS.tokenBudget)} (resource budget)`,
    );
    appliedBudget = AGENT_CONTEXT_LIMIT_CEILINGS.tokenBudget;
  }
  if (appliedDepth > AGENT_CONTEXT_LIMIT_CEILINGS.maxProximityDepth) {
    rationales.push(
      `maxProximityDepth=${String(maxProximityDepth)} exceeds the ceiling and was clamped to ${String(AGENT_CONTEXT_LIMIT_CEILINGS.maxProximityDepth)} (resource budget)`,
    );
    appliedDepth = AGENT_CONTEXT_LIMIT_CEILINGS.maxProximityDepth;
  }
  return { tokenBudget: appliedBudget, maxProximityDepth: appliedDepth };
}

/** Opsiyonel girdilerin çalışma zamanı şekil denetimi (JS çağıran koruması). */
export function validateAgentContextOptionalInputs(input: AgentContextInput): void {
  if (input.contractSymbols !== undefined) {
    if (!Array.isArray(input.contractSymbols)) {
      throw invalidAgentContextInput("contractSymbols must be an array");
    }
    for (const symbol of input.contractSymbols) {
      if (typeof symbol !== "string") {
        throw invalidAgentContextInput(
          `contractSymbols entries must be strings: ${String(symbol)}`,
        );
      }
    }
  }
  if (input.symbolSearch !== undefined) {
    if (
      input.symbolSearch === null ||
      typeof input.symbolSearch.searchSymbols !== "function"
    ) {
      throw invalidAgentContextInput("symbolSearch must implement the SymbolSearchStore contract");
    }
  }
  if (input.fileFreshness !== undefined) {
    if (!Array.isArray(input.fileFreshness)) {
      throw invalidAgentContextInput("fileFreshness must be an array");
    }
    for (const record of input.fileFreshness) {
      if (
        record === null ||
        typeof record !== "object" ||
        typeof record.relativePath !== "string" ||
        typeof record.updatedAt !== "string"
      ) {
        throw invalidAgentContextInput(
          "fileFreshness entries must be {relativePath: string, updatedAt: string}",
        );
      }
    }
  }
}
