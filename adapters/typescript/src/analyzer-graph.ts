import ts from "typescript";

import {
  canonicalJson,
  evidenceId,
  type NodeKind,
  type NodeRef,
  type Resolution,
  type SnapshotEdgeInput,
  type SnapshotEvidenceInput,
  type SnapshotNodeInput,
  type UnprovenRouteSite,
  MAX_CARRIED_ROUTES_PER_FILE,
  MAX_CARRIED_ROUTE_CHARS,
  UNPROVEN_ROUTES_ATTRIBUTE,
} from "@causoryn/domain";

import {
  TS_ADAPTER_ANALYZER_ID,
  TS_ADAPTER_VERSION,
  type FrameworkDetection,
  type TypeScriptAdapterDiagnostic,
  type TypeScriptIncrementalAnalysisRun,
} from "./types.js";
import { boundName, type SourceLanguage } from "./analyzer-primitives.js";
import { CyclomaticTracker } from "./cyclomatic.js";

export interface SourceEntry {
  readonly relativePath: string;
  /** Büyük/küçük harf koruyan normalize POSIX sanal yol (TS rootNames ve containingFile). */
  readonly absolutePath: string;
  /** Kanonik sanal mutlak yol; compiler host harita anahtarı. */
  readonly absoluteKey: string;
  readonly language: SourceLanguage;
  readonly content: string;
  readonly sourceHash: string;
  sourceFile?: ts.SourceFile;
}

export interface NodeRecord {
  readonly key: string;
  node: SnapshotNodeInput;
  readonly ref: NodeRef;
}

/** Modül specifier sınıflandırması (TypeChecker/bilinen-kural dayanaklı). */
export type ModuleRecord =
  | { readonly status: "internal"; readonly targetRelativePath: string }
  | { readonly status: "external"; readonly builtin: boolean }
  | { readonly status: "unresolved" };

export interface EdgeRecord {
  readonly kind: SnapshotEdgeInput["kind"];
  readonly from: NodeRecord;
  readonly to: NodeRecord;
  resolution: Resolution;
  readonly evidence: Map<string, SnapshotEvidenceInput>;
  ambiguity?: {
    readonly candidates: readonly string[];
    readonly reason: string;
  };
}

export type NodeLocation = NonNullable<SnapshotNodeInput["location"]>;

/**
 * Framework linker katkısı toplayıcı (sprint-2 B3). Linker'ların ürettiği
 * detection/node/kenar/tanı notları buradan ayrıştırılır; böylece
 * `extractFrameworkEdges` kapısı framework katkısını ana analizden
 * bağımsız raporlayabilir.
 */
export interface FrameworkCollection {
  readonly detections: FrameworkDetection[];
  /** Linker'ların dokunduğu node anahtarları (Endpoint node'ları). */
  readonly nodeKeys: Set<string>;
  /** Linker'ların ürettiği kenar kayıtları (ROUTES_TO). */
  readonly edges: EdgeRecord[];
  /** Bilinmeyen framework kalıpları için tanı notları. */
  readonly diagnostics: TypeScriptAdapterDiagnostic[];
}

/** Analiz bağlamı: tüm geçiş fazları buradan paylaşır (modül-global yok). */
/** The value a phase keeps in `context.lazy[key]`: created by `create` on first use, the same value afterwards. Only the phase that owns `key` reads or writes it, so `T` is that phase's own type. */
export function lazySlot<T>(context: { readonly lazy: Record<string, unknown> }, key: string, create: () => T): T {
  const existing = context.lazy[key];
  if (existing !== undefined) return existing as T;
  const created = create();
  context.lazy[key] = created;
  return created;
}

export interface AnalysisContext {
  readonly workspaceId: string;
  readonly compilerOptions: ts.CompilerOptions;
  readonly resolutionHost: ts.ModuleResolutionHost;
  readonly resolveModule: (moduleName: string, containingFile: string) => ts.ResolvedModuleFull | undefined;
  readonly checker: ts.TypeChecker;
  readonly entries: Map<string, SourceEntry>;
  readonly entryByRelativePath: Map<string, SourceEntry>;
  readonly assembler: GraphAssembler;
  readonly registry: Map<ts.Symbol, NodeRecord>;
  readonly declarationNodes: Map<ts.ClassLikeDeclaration | ts.InterfaceDeclaration, NodeRecord>;
  /** Test callback fonksiyonu → Test node kayıtları (yalnızca test-affinity dosyalar; `.each` çoklu satır üretir). */
  readonly testCallbacks: Map<ts.Node, readonly NodeRecord[]>;
  /** BDD sarmalayıcı çağrıları (`describe`/`it`/`test`); sahte CALLS kenarı üretmez. */
  readonly testBlockCalls: Set<ts.CallExpression>;
  /** Analyses that are computed once, on first use, over the whole analysis set; each phase owns one key (see {@link lazySlot}). */
  readonly lazy: Record<string, unknown>;
  /** Read-only JSON reader for the runner decision of test files (package.json, .mocharc.json, jest.config.json). */
  readonly readProjectJson: (relativePath: string) => string | undefined;
  readonly framework: FrameworkCollection;
}

/** Tek analiz koşusunun çıktısı: ana sonuç + framework linker katkısı. */
export type AnalysisRun = TypeScriptIncrementalAnalysisRun;

function spanStart(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function spanEnd(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
}

/** 1-based line span of `node` in its file (leading trivia such as JSDoc excluded). */
export function declarationSpan(
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  node: ts.Node,
): NodeLocation {
  return {
    relativePath: entry.relativePath,
    startLine: spanStart(sourceFile, node),
    endLine: spanEnd(sourceFile, node),
    sourceHash: entry.sourceHash,
  };
}

/**
 * Merges a declaration span into a file-bound symbol node's `location` and
 * returns the record. Only spans of the node's own file are accepted; File
 * nodes carry no adapter span (the indexer anchors them). Repeated
 * declarations of the same node (overloads, merged declarations, a symbol
 * seen both as a declaration and as a call target) widen the span to cover
 * all of them, so the result does not depend on visit order.
 */
export function withLocation(record: NodeRecord, span: NodeLocation | undefined): NodeRecord {
  if (span === undefined || record.ref.kind === "File") return record;
  if (record.ref.relativePath === undefined || record.ref.relativePath !== span.relativePath) {
    return record;
  }
  const current = record.node.location;
  if (
    current !== undefined &&
    current.startLine <= span.startLine &&
    current.endLine >= span.endLine
  ) {
    return record;
  }
  const location: NodeLocation = {
    relativePath: span.relativePath,
    startLine: current === undefined ? span.startLine : Math.min(current.startLine, span.startLine),
    endLine: current === undefined ? span.endLine : Math.max(current.endLine, span.endLine),
    sourceHash: span.sourceHash,
  };
  const { language, attributes } = record.node;
  record.node = {
    ...record.ref,
    ...(language === undefined ? {} : { language }),
    location,
    ...(attributes === undefined ? {} : { attributes }),
  };
  return record;
}

/** Node/edge/evidence toplayıcı; çıktı kanonik düzende sıralanır. */
export class GraphAssembler {
  readonly nodes = new Map<string, NodeRecord>();
  readonly edges = new Map<string, EdgeRecord>();
  readonly warnings: string[] = [];
  /** Body-carrying declarations of the Function/Method/Test nodes; `cyclomatic` is written from it once all phases ran. */
  private readonly cyclomatic = new CyclomaticTracker<NodeRecord>();
  private readonly workspaceId: string;
  private readonly warningSeen = new Set<string>();
  private readonly sanitizeMessage?: (text: string) => string;

  /** Writes `attributes.cyclomatic` on the Function/Method/Test nodes of one file (call after every node-creating phase). */
  applyCyclomatic(relativePath: string): void {
    this.cyclomatic.apply(relativePath, (record, cyclomatic) => {
      record.node = { ...record.node, attributes: { ...record.node.attributes, cyclomatic } };
    });
  }

  constructor(workspaceId: string, sanitizeMessage?: (text: string) => string) {
    this.workspaceId = workspaceId;
    if (sanitizeMessage !== undefined) this.sanitizeMessage = sanitizeMessage;
  }

  nodeKey(kind: NodeKind, qualifiedName: string, relativePath?: string): string {
    return canonicalJson([kind, qualifiedName, relativePath ?? null]);
  }

  /**
   * Node kaydını getirir; yoksa oluşturur (dedupe nodeKey ile). `bodyOwner`: the declaration
   * the node stands for (a Function/Method/Test node gets its cyclomatic value from its body).
   */
  ensureNode(input: {
    kind: NodeKind;
    qualifiedName: string;
    relativePath?: string;
    language?: string;
    attributes?: Record<string, unknown>;
    location?: SnapshotNodeInput["location"];
    bodyOwner?: ts.Node;
  }): NodeRecord {
    const qualifiedName = input.kind === "File" ? input.qualifiedName : boundName(input.qualifiedName);
    const key = this.nodeKey(input.kind, qualifiedName, input.relativePath);
    const existing = this.nodes.get(key);
    if (existing !== undefined) {
      if (input.bodyOwner !== undefined) this.cyclomatic.track(existing, input.bodyOwner);
      return withLocation(existing, input.location);
    }
    const ref: NodeRef = {
      kind: input.kind,
      qualifiedName,
      ...(input.relativePath === undefined
        ? {}
        : { relativePath: input.relativePath }),
    };
    const record: NodeRecord = {
      key,
      ref,
      node: {
        ...ref,
        ...(input.language === undefined ? {} : { language: input.language }),
        attributes: input.attributes ?? {},
      },
    };
    this.nodes.set(key, record);
    if (input.bodyOwner !== undefined) this.cyclomatic.track(record, input.bodyOwner);
    return withLocation(record, input.location);
  }

  /**
   * Keeps a route registration the worker could not claim as a route of the project (no Endpoint node) as data on the
   * File node of its file, attribute `unprovenRoutes`; the contract layer reads it (see `carriedRegistrationsOf`).
   * Bounded: a route over `MAX_CARRIED_ROUTE_CHARS` is not kept, and a file keeps at most `MAX_CARRIED_ROUTES_PER_FILE`
   * sites (the first ones in source order). Returns false when the site was not kept.
   */
  addUnprovenRoute(file: NodeRecord, site: UnprovenRouteSite): boolean {
    if (site.path.length > MAX_CARRIED_ROUTE_CHARS) return false;
    const current = file.node.attributes?.[UNPROVEN_ROUTES_ATTRIBUTE];
    const sites = Array.isArray(current) ? (current as readonly UnprovenRouteSite[]) : [];
    if (sites.length >= MAX_CARRIED_ROUTES_PER_FILE) return false;
    file.node = { ...file.node, attributes: { ...file.node.attributes, [UNPROVEN_ROUTES_ATTRIBUTE]: [...sites, site] } };
    return true;
  }

  /** Kenarı ekler; aynı (kind, from, to) kenarı kanıtlarıyla birleştirir. */
  addEdge(input: {
    kind: EdgeRecord["kind"];
    from: NodeRecord;
    to: NodeRecord;
    resolution: Resolution;
    evidence: SnapshotEvidenceInput;
    ambiguity?: { readonly candidates: readonly string[]; readonly reason: string };
  }): EdgeRecord {
    const key = `${input.kind}::${input.from.key}::${input.to.key}`;
    let record = this.edges.get(key);
    if (record === undefined) {
      record = {
        kind: input.kind,
        from: input.from,
        to: input.to,
        resolution: input.resolution,
        evidence: new Map<string, SnapshotEvidenceInput>(),
        ...(input.ambiguity === undefined ? {} : { ambiguity: input.ambiguity }),
      };
      this.edges.set(key, record);
    } else if (record.resolution === "heuristic" && input.resolution === "verified") {
      // One proven site makes the edge proven: a heuristic edge is upgraded by a verified registration of the same (kind, from, to).
      record.resolution = "verified";
      delete record.ambiguity;
    }
    const id = this.evidenceIdOf(input.evidence);
    record.evidence.set(id, input.evidence);
    return record;
  }

  addWarning(message: string): void {
    const clean = this.sanitizeMessage === undefined ? message : this.sanitizeMessage(message);
    if (this.warningSeen.has(clean)) return;
    this.warningSeen.add(clean);
    this.warnings.push(clean);
  }

  /** Domain deterministik evidence ID'si (içerik tabanlı, dedupe anahtarı). */
  evidenceIdOf(evidence: SnapshotEvidenceInput): string {
    return evidenceId({
      workspaceId: this.workspaceId,
      kind: evidence.kind,
      ...(evidence.span === undefined ? {} : { span: evidence.span }),
      analyzerId: evidence.analyzerId,
      analyzerVersion: evidence.analyzerVersion,
      rationale: evidence.rationale,
    });
  }
}

export function evidenceFor(
  entry: SourceEntry,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  kind: string,
  rationale: string,
): SnapshotEvidenceInput {
  return {
    kind,
    span: declarationSpan(entry, sourceFile, node),
    analyzerId: TS_ADAPTER_ANALYZER_ID,
    analyzerVersion: TS_ADAPTER_VERSION,
    rationale,
  };
}

/** Kenar kaydının sıralama anahtarı (kind::from::to). */
export function edgeRecordKey(record: EdgeRecord): string {
  return `${record.kind}::${record.from.key}::${record.to.key}`;
}

/** Kenar kaydını SnapshotEdgeInput girdisine çevirir (kanonik kanıt sırası). */
export function edgeRecordToInput(record: EdgeRecord): SnapshotEdgeInput {
  return {
    kind: record.kind,
    from: record.from.ref,
    to: record.to.ref,
    resolution: record.resolution,
    evidence: [...record.evidence.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map((pair) => pair[1]),
    ...(record.ambiguity === undefined ? {} : { ambiguity: record.ambiguity }),
  };
}

/** ADAPTER_INTERNAL diagnostic of a per-file error boundary. */
export function internalDiagnostic(entry: SourceEntry, error: unknown): TypeScriptAdapterDiagnostic {
  return {
    relativePath: entry.relativePath,
    code: "ADAPTER_INTERNAL",
    message: error instanceof Error ? error.message : String(error),
    line: 0,
  };
}
