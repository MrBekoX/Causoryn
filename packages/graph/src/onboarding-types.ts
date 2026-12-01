import type { GraphNode, SnapshotGraph } from "@causoryn/domain";

import {
  GraphRepositoryError,
  nodeIdentityRelativePath,
} from "@causoryn/domain/ports";

/** Onboarding hedef kitlesi (TŞ §16 profilleri). */
export type OnboardingProfile = "beginner" | "intermediate" | "maintainer";

/** Profil başına öğrenme adımı tavanı (bağlı yapısal içerik seviyesi). */
export const PROFILE_LEARNING_STEPS: Readonly<
  Record<OnboardingProfile, number>
> = {
  beginner: 10,
  intermediate: 25,
  maintainer: 50,
};

/** Kritik akış tavanları: akış sayısı ve toplam BFS ziyareti. */
export const DEFAULT_MAX_CRITICAL_FLOWS = 3;
export const MAX_CRITICAL_FLOW_NODES = 500;
export const MAX_CRITICAL_FLOW_DEPTH = 3;

/** Diğer bölüm tavanları (sabit, belgelenmiş). */
export const MAX_TEST_ENTRIES = 10;
export const MAX_UNKNOWN_EDGE_NODES = 10;
export const MAX_RISK_AREAS = 5;

/** Çağıranın üzerine yazabileceği hesap sınırları. */
export interface OnboardingLimits {
  /** Giriş noktası kaydı tavanı (endpoint + sınıf toplamı). */
  readonly entryPointLimit: number;
  /** Raporlanacak yüksek merkezili modül sayısı (TŞ: ilk 5). */
  readonly topModuleCount: number;
  /** Öğrenme sırası adım tavanı (profiller 10/25/50 ile başlar). */
  readonly maxLearningSteps: number;
  /** Raporlanacak kritik akış sayısı tavanı. */
  readonly maxCriticalFlows: number;
}

const DEFAULT_LIMITS: Omit<OnboardingLimits, "maxLearningSteps"> = {
  entryPointLimit: 5,
  topModuleCount: 5,
  maxCriticalFlows: DEFAULT_MAX_CRITICAL_FLOWS,
};

/**
 * Upper bounds for caller-supplied limits. A larger request is clamped to the
 * ceiling with an `onboarding/limit-clamped` warning (same contract as the
 * trace tool's maxDepth/maxPaths clamping), so a single call cannot ask for
 * an unbounded report.
 */
export const ONBOARDING_LIMIT_CEILINGS: Readonly<OnboardingLimits> = Object.freeze({
  entryPointLimit: 100,
  topModuleCount: 100,
  maxLearningSteps: 500,
  maxCriticalFlows: 50,
});

/** Fixed key order for validation and clamp warnings (deterministic output). */
const LIMIT_KEYS: readonly (keyof OnboardingLimits)[] = [
  "entryPointLimit",
  "topModuleCount",
  "maxLearningSteps",
  "maxCriticalFlows",
];

export interface GenerateOnboardingInput {
  readonly profile: OnboardingProfile;
  readonly limits?: Partial<OnboardingLimits>;
}

/** Giriş noktası / modül adayı gibi tek node'a bağlı yapısal kayıt. */
export interface OnboardingEntry {
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly relativePath?: string;
  /** Şablon gerekçe: "endpoint-node" | "low-degree-high-importance-class". */
  readonly reason: string;
}

/** Yüksek merkezili modül kaydı (derece merkeziliği). */
export interface OnboardingModuleStat {
  readonly nodeId: string;
  readonly qualifiedName: string;
  readonly relativePath?: string;
  readonly degree: number;
  readonly inDegree: number;
  readonly outDegree: number;
  /** degree / max(1, toplam node sayısı - 1). */
  readonly centrality: number;
}

/** Öğrenme sırası adımı; döngü üyeleri tek bileşende (SCC) birleştirilir. */
export interface LearningStep {
  /** 1'den başlayan artan sıra numarası. */
  readonly order: number;
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly relativePath?: string;
  /** Yoğunlaştırılmış bileşen kimliği (rep leksik sırasına göre 0-based). */
  readonly componentId: number;
  /** Bileşen boyutu; > 1 = döngü kümesi tek adımda öğrenilir. */
  readonly componentSize: number;
}

/** Endpoint'ten verified çağırma zinciriyle inen kritik akış. */
export interface OnboardingCriticalFlow {
  readonly entryNodeId: string;
  readonly entryQualifiedName: string;
  readonly steps: readonly {
    readonly nodeId: string;
    readonly qualifiedName: string;
    /** 1'den başlayan zincir derinliği. */
    readonly depth: number;
  }[];
}

/** Test node'u ve hedeflediği semboller (TESTS kenarları). */
export interface OnboardingTestEntry {
  readonly nodeId: string;
  readonly qualifiedName: string;
  readonly testedQualifiedNames: readonly string[];
}

/** Çözüm düzeyine göre bilinmeyen (heuristic/unresolved) kenar özeti. */
export interface OnboardingUnknownEdges {
  readonly resolution: "heuristic" | "unresolved";
  readonly edgeCount: number;
  /** Kenar uçlarının qualifiedName'leri, leksik, tavanlı. */
  readonly affectedNodes: readonly string[];
}

/** Unresolved kenar ucunun işaret ettiği riskli/belirsiz alan. */
export interface OnboardingRiskArea {
  readonly nodeId: string;
  readonly kind: GraphNode["kind"];
  readonly qualifiedName: string;
  readonly unresolvedEdgeCount: number;
}

/** Şablon uyarı; açıklayıcı doğal dil host modelin işidir (TŞ §16). */
export interface OnboardingWarning {
  readonly code:
    | "onboarding/no-entry-endpoint"
    | "onboarding/learning-order-truncated"
    | "onboarding/limit-clamped";
  readonly message: string;
}

/** Onboarding raporu: tüm bölümler her profilde anahtar olarak bulunur;
 * profilin içerik setine girmeyen bölümler boş dizidir. */
export interface OnboardingReport {
  readonly profile: OnboardingProfile;
  readonly snapshotId: string;
  readonly snapshotState: SnapshotGraph["meta"]["state"];
  readonly entryPoints: readonly OnboardingEntry[];
  readonly topModules: readonly OnboardingModuleStat[];
  readonly learningOrder: readonly LearningStep[];
  readonly criticalFlows: readonly OnboardingCriticalFlow[];
  readonly tests: readonly OnboardingTestEntry[];
  readonly unknownEdges: readonly OnboardingUnknownEdges[];
  readonly riskAreas: readonly OnboardingRiskArea[];
  readonly warnings: readonly OnboardingWarning[];
}

/** Öğrenme sırasına giren yapısal node türleri (TŞ §16 harita katmanları). */
export const LEARNING_NODE_KINDS: ReadonlySet<GraphNode["kind"]> = new Set([
  "Module",
  "Class",
  "Interface",
  "Type",
  "Function",
  "Method",
  "Endpoint",
  "Handler",
]);

/** Öğrenme sırasına kısıt veren bağımlılık kenar türleri. */
export const DEPENDENCY_EDGE_KINDS: ReadonlySet<string> = new Set([
  "DEPENDS_ON",
  "IMPORTS",
  "CALLS",
  "INHERITS",
  "IMPLEMENTS",
  "ROUTES_TO",
]);

/** Kritik akışta izlenen kenar türleri (yalnızca verified). */
export const FLOW_EDGE_KINDS: ReadonlySet<string> = new Set(["ROUTES_TO", "CALLS"]);

/** Leksik tie-break: [qualifiedName, kind, nodeId] karşılaştırması. */
export function compareOnboardingNodeKey(a: GraphNode, b: GraphNode): number {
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

/** Node kaydına koşullu relativePath ekler (exactOptionalPropertyTypes). */
export function withOnboardingRelativePath<T extends object>(
  node: GraphNode,
  rest: T,
): T & { relativePath?: string } {
  const relativePath = nodeIdentityRelativePath(node);
  return relativePath === undefined
    ? { ...rest }
    : { ...rest, relativePath };
}

export function assertValidOnboardingProfile(profile: OnboardingProfile): void {
  if (
    profile !== "beginner" &&
    profile !== "intermediate" &&
    profile !== "maintainer"
  ) {
    throw new GraphRepositoryError(
      "graph/onboarding-invalid-input",
      `Unknown onboarding profile: ${String(profile)}`,
    );
  }
}

/**
 * Limit birleşimi tek noktadan: default + çağıran override'ı + profil öğrenme tavanı.
 */
export function resolveOnboardingLimits(
  profile: OnboardingProfile,
  overrides?: Partial<OnboardingLimits>,
): { readonly limits: OnboardingLimits; readonly clampWarnings: readonly OnboardingWarning[] } {
  const requested = {
    ...DEFAULT_LIMITS,
    ...overrides,
    maxLearningSteps:
      overrides?.maxLearningSteps ?? PROFILE_LEARNING_STEPS[profile],
  };
  for (const [key, value] of Object.entries(requested)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      throw new GraphRepositoryError(
        "graph/onboarding-invalid-input",
        `Onboarding limit must be a positive integer (${key}): ${String(value)}`,
      );
    }
  }
  const limits: Record<keyof OnboardingLimits, number> = { ...requested };
  const clampWarnings: OnboardingWarning[] = [];
  for (const key of LIMIT_KEYS) {
    const ceiling = ONBOARDING_LIMIT_CEILINGS[key];
    if (limits[key] > ceiling) {
      clampWarnings.push({
        code: "onboarding/limit-clamped",
        message: `${key}=${String(limits[key])} exceeds the ceiling ${String(ceiling)}; clamped to ${String(ceiling)}`,
      });
      limits[key] = ceiling;
    }
  }
  return { limits, clampWarnings };
}

/**
 * Binary min-heap of component indices.
 */
export class ComponentMinHeap {
  private readonly items: number[] = [];

  get size(): number {
    return this.items.length;
  }

  push(value: number): void {
    const items = this.items;
    items.push(value);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const parentValue = items[parent] as number;
      if (parentValue <= value) break;
      items[index] = parentValue;
      index = parent;
    }
    items[index] = value;
  }

  pop(): number | undefined {
    const items = this.items;
    const top = items[0];
    const last = items.pop();
    if (top === undefined || last === undefined || items.length === 0) return top;
    let index = 0;
    for (;;) {
      const left = index * 2 + 1;
      if (left >= items.length) break;
      const right = left + 1;
      const leftValue = items[left] as number;
      const rightValue = right < items.length ? (items[right] as number) : Number.POSITIVE_INFINITY;
      const child = rightValue < leftValue ? right : left;
      const childValue = items[child] as number;
      if (last <= childValue) break;
      items[index] = childValue;
      index = child;
    }
    items[index] = last;
    return top;
  }
}

/** Tarjan SCC — iterative DFS (yığın taşması yok; bounded V+E). */
export function tarjanStronglyConnectedComponents(
  adjacency: ReadonlyMap<string, readonly string[]>,
): string[][] {
  const indexOf = new Map<string, number>();
  const lowOf = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let nextIndex = 0;

  for (const root of adjacency.keys()) {
    if (indexOf.has(root)) continue;
    indexOf.set(root, nextIndex);
    lowOf.set(root, nextIndex);
    nextIndex += 1;
    stack.push(root);
    onStack.add(root);
    const callStack: {
      readonly node: string;
      readonly children: readonly string[];
      childIndex: number;
    }[] = [
      { node: root, children: adjacency.get(root) ?? [], childIndex: 0 },
    ];

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1];
      if (frame === undefined) break;
      if (frame.childIndex < frame.children.length) {
        const child = frame.children[frame.childIndex];
        frame.childIndex += 1;
        if (child === undefined) continue;
        if (!indexOf.has(child)) {
          indexOf.set(child, nextIndex);
          lowOf.set(child, nextIndex);
          nextIndex += 1;
          stack.push(child);
          onStack.add(child);
          callStack.push({
            node: child,
            children: adjacency.get(child) ?? [],
            childIndex: 0,
          });
        } else if (onStack.has(child)) {
          const childLow = indexOf.get(child) ?? 0;
          lowOf.set(frame.node, Math.min(lowOf.get(frame.node) ?? 0, childLow));
        }
        continue;
      }
      callStack.pop();
      const parent = callStack[callStack.length - 1];
      if (parent !== undefined) {
        lowOf.set(
          parent.node,
          Math.min(
            lowOf.get(parent.node) ?? 0,
            lowOf.get(frame.node) ?? 0,
          ),
        );
      }
      if ((lowOf.get(frame.node) ?? 0) === (indexOf.get(frame.node) ?? -1)) {
        const component: string[] = [];
        for (;;) {
          const member = stack.pop();
          if (member === undefined) break;
          onStack.delete(member);
          component.push(member);
          if (member === frame.node) break;
        }
        components.push(component);
      }
    }
  }
  return components;
}
