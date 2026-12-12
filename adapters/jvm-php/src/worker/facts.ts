/**
 * The response builder: collects nodes, edges, evidence, warnings and diagnostics of one request,
 * charges every record against the response byte budget (nodes, edges, evidence and warnings at
 * their serialized size, evidence twice), never emits a dangling edge, and assembles the response
 * in a canonical order so the same facts always serialize to the same bytes.
 *
 * Emission order is the budget priority: the caller emits declarations first, then CALLS and TESTS,
 * then IMPORTS, INHERITS and IMPLEMENTS. The budget is sticky: once a record does not fit, nothing
 * else is admitted (except the one File node of each file), so the cut never depends on the size of
 * later records. The cut is announced by one RESPONSE_TRUNCATED diagnostic, written last.
 */
import {
  ANALYZER_VERSION,
  MAX_CYCLOMATIC,
  MAX_FACT_WARNINGS,
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
} from "./limits.js";
import type { DeadlineView } from "./deadline.js";
import type { SourceSpan, TreeSitterLanguage } from "./types.js";

/** Node kinds the worker emits (a subset of the catalog of the snapshot contract). */
export type NodeKind = "File" | "Class" | "Interface" | "Function" | "Method" | "Test" | "Endpoint" | "UnknownExternal";
/** Edge kinds the worker emits. */
export type EdgeKind = "CONTAINS" | "CALLS" | "TESTS" | "IMPORTS" | "INHERITS" | "IMPLEMENTS" | "ROUTES_TO";
/** How well an edge target is proven. */
export type Resolution = "verified" | "heuristic" | "unresolved";

/** A reference to a node by kind, qualified name and file (no identifiers). */
export interface NodeRef {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  /** Absent for UnknownExternal nodes. */
  readonly relativePath?: string;
}

/** A node as it is written to the response. */
export interface NodeRecord {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly language: TreeSitterLanguage;
  readonly relativePath?: string;
  span?: SourceSpan;
  readonly attributes: Record<string, unknown>;
}

/** What a node needs to be added. */
export interface NodeFact {
  readonly kind: NodeKind;
  readonly qualifiedName: string;
  readonly relativePath?: string;
  readonly span?: SourceSpan;
  readonly attributes?: Record<string, unknown>;
}

/** Candidates an edge could have pointed to, and why the choice is not proven. */
export interface Ambiguity {
  readonly candidates: readonly string[];
  readonly reason: string;
}

/** One edge with the evidence of the source text that justifies it. */
export interface EdgeFact {
  readonly kind: EdgeKind;
  readonly from: NodeRef;
  readonly to: NodeRef;
  readonly resolution: Resolution;
  readonly evidenceKind: "ast-span" | "route-attribute";
  /** File the evidence span is in. */
  readonly path: string;
  /** SHA-256 of that file's UTF-8 content. */
  readonly sourceHash: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly rationale: string;
  readonly ambiguity?: Ambiguity;
}

/** A per-file or per-response problem. `line` is 1-based, 0 when unknown. */
export interface Diagnostic {
  readonly relativePath: string;
  readonly code: string;
  readonly message: string;
  readonly line: number;
}

/** An evidence record as it is written to the response. */
export interface EvidenceRecord {
  readonly kind: "ast-span" | "route-attribute";
  readonly span: { readonly relativePath: string; readonly startLine: number; readonly endLine: number; readonly sourceHash: string };
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  readonly rationale: string;
}

/** An edge as it is written to the response. */
export interface EdgeRecord {
  readonly kind: EdgeKind;
  readonly from: NodeRef;
  readonly to: NodeRef;
  resolution: Resolution;
  readonly evidence: EvidenceRecord[];
  ambiguity?: { candidates: string[]; reason: string };
}

/** A successful response (`status` is `ready` or `partial`). */
export interface BuiltResponse {
  readonly id: string | number;
  readonly protocolVersion: string;
  readonly status: "ready" | "partial";
  readonly worker: { readonly analyzerId: string; readonly analyzerVersion: string };
  readonly capabilities: {
    readonly astParse: true;
    readonly symbolResolution: true;
    readonly containsEdges: true;
    readonly callEdges: true;
    readonly importEdges: true;
    readonly routeDetection: string;
    readonly frameworkLinkers: false;
  };
  readonly coverageRatio: number;
  readonly unsupportedConstructs: readonly string[];
  readonly warnings: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly abortedPath?: string;
  readonly nodes: readonly NodeRecord[];
  readonly edges: readonly EdgeRecord[];
  readonly evidence: readonly EvidenceRecord[];
}

/** Settings of one builder (one request). */
export interface BuilderOptions {
  readonly language: TreeSitterLanguage;
  readonly analyzerId: string;
  readonly analyzerVersion?: string;
  readonly routeDetection: string;
  readonly unsupportedConstructs: readonly string[];
  readonly maxResponseBytes?: number;
  /** The request deadline; once it is spent the resolvers stop emitting (see `isStopped`). */
  readonly deadline?: DeadlineView;
}

const RESOLUTION_RANK: Readonly<Record<Resolution, number>> = {
  unresolved: 0,
  heuristic: 1,
  verified: 2,
};

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** JSON with sorted keys: the key for deduplication and canonical order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => compare(left, right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function utf8Size(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

const AMBIGUITY_KEY_BYTES = utf8Size(',"ambiguity":');

function nodeKey(kind: string, qualifiedName: string, relativePath: string | undefined): string {
  return `${kind}\u0000${qualifiedName}\u0000${relativePath ?? ""}`;
}

function refKey(ref: NodeRef): string {
  return nodeKey(ref.kind, ref.qualifiedName, ref.relativePath);
}

function compareNodes(left: NodeRecord, right: NodeRecord): number {
  return (
    compare(left.kind, right.kind) ||
    compare(left.qualifiedName, right.qualifiedName) ||
    compare(left.relativePath ?? "", right.relativePath ?? "")
  );
}

function compareRefs(left: NodeRef, right: NodeRef): number {
  return (
    compare(left.kind, right.kind) ||
    compare(left.qualifiedName, right.qualifiedName) ||
    compare(left.relativePath ?? "", right.relativePath ?? "")
  );
}

function compareEdges(left: EdgeRecord, right: EdgeRecord): number {
  return (
    compare(left.kind, right.kind) ||
    compareRefs(left.from, right.from) ||
    compareRefs(left.to, right.to) ||
    compare(left.resolution, right.resolution)
  );
}

function evidenceOf(fact: EdgeFact, analyzerId: string, analyzerVersion: string): EvidenceRecord {
  return {
    kind: fact.evidenceKind,
    span: { relativePath: fact.path, startLine: fact.startLine, endLine: fact.endLine, sourceHash: fact.sourceHash },
    analyzerId,
    analyzerVersion,
    rationale: fact.rationale,
  };
}

/** Collects the facts of one request and builds the response. */
export class ResponseBuilder {
  private readonly nodes = new Map<string, NodeRecord>();
  /** `evidenceKeys` is created when an edge gets its second evidence; until then the one evidence of `record` is the whole set. */
  private readonly edges = new Map<string, { record: EdgeRecord; evidenceKeys?: Set<string> }>();
  private readonly warnings: string[] = [];
  private readonly diagnostics: Diagnostic[] = [];
  private readonly analyzerVersion: string;
  private readonly maxResponseBytes: number;
  private used = 0;
  private exceeded = false;
  private warningsSuppressed = false;
  private factWarnings = 0;
  private stopSeen = false;
  private edgeGuard: ((fact: EdgeFact) => EdgeFact) | undefined;

  constructor(private readonly options: BuilderOptions) {
    this.analyzerVersion = options.analyzerVersion ?? ANALYZER_VERSION;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  }

  /** Admits `size` more bytes; once one charge fails nothing else is admitted. */
  private charge(size: number): boolean {
    if (this.exceeded || this.used + size > this.maxResponseBytes) {
      this.exceeded = true;
      return false;
    }
    this.used += size;
    return true;
  }

  /** The File node of a file; always admitted (their count is bounded by the file limit). */
  addFileNode(relativePath: string, sourceHash: string): void {
    this.addNode({ kind: "File", qualifiedName: relativePath, relativePath, attributes: { sourceHash } });
  }

  /** Adds a node, or merges into the node with the same kind, name and file. */
  addNode(fact: NodeFact): void {
    const key = nodeKey(fact.kind, fact.qualifiedName, fact.relativePath);
    const existing = this.nodes.get(key);
    if (existing !== undefined) {
      this.merge(existing, fact);
      return;
    }
    const record: NodeRecord = {
      kind: fact.kind,
      qualifiedName: fact.qualifiedName,
      language: this.options.language,
      ...(fact.relativePath === undefined ? {} : { relativePath: fact.relativePath }),
      ...(fact.span === undefined ? {} : { span: { startLine: fact.span.startLine, endLine: fact.span.endLine } }),
      attributes: { ...fact.attributes },
    };
    const size = utf8Size(canonical(record)) + 1;
    if (fact.kind === "File") this.used += size;
    else if (!this.charge(size)) return;
    this.nodes.set(key, record);
  }

  private merge(existing: NodeRecord, fact: NodeFact): void {
    if (fact.span !== undefined) {
      existing.span =
        existing.span === undefined
          ? { startLine: fact.span.startLine, endLine: fact.span.endLine }
          : {
              startLine: Math.min(existing.span.startLine, fact.span.startLine),
              endLine: Math.max(existing.span.endLine, fact.span.endLine),
            };
    }
    const incoming = fact.attributes?.["cyclomatic"];
    const current = existing.attributes["cyclomatic"];
    if (typeof incoming === "number") {
      // A node declared twice is `1 + the sum of the decision points` of all its bodies.
      existing.attributes["cyclomatic"] =
        typeof current === "number" ? Math.min(MAX_CYCLOMATIC, current + incoming - 1) : incoming;
    }
  }

  /** True when a node of this kind, name and file was admitted. */
  hasNode(ref: NodeRef): boolean {
    return this.nodes.has(refKey(ref));
  }

  /** Installs the function every edge passes through before it is recorded (the resolvers use it to cap what a spent work budget left unproven). */
  setEdgeGuard(guard: (fact: EdgeFact) => EdgeFact): void {
    this.edgeGuard = guard;
  }

  /** Adds an edge unless an endpoint was not admitted; upgrades resolution and merges evidence into an equal edge. */
  addEdge(given: EdgeFact): void {
    const fact = this.edgeGuard === undefined ? given : this.edgeGuard(given);
    const key = `${fact.kind}\u0001${refKey(fact.from)}\u0001${refKey(fact.to)}`;
    const evidence = evidenceOf(fact, this.options.analyzerId, this.analyzerVersion);
    const evidenceKey = canonical(evidence);
    const existing = this.edges.get(key);
    if (existing !== undefined) {
      if (this.exceeded) return;
      const upgrading = RESOLUTION_RANK[fact.resolution] > RESOLUTION_RANK[existing.record.resolution];
      const nextAmbiguity =
        upgrading && fact.ambiguity !== undefined
          ? { candidates: [...fact.ambiguity.candidates], reason: fact.ambiguity.reason }
          : undefined;
      let ambiguityDelta = 0;
      if (nextAmbiguity !== undefined) {
        const newSize = utf8Size(canonical(nextAmbiguity));
        ambiguityDelta =
          existing.record.ambiguity === undefined
            ? AMBIGUITY_KEY_BYTES + newSize
            : Math.max(0, newSize - utf8Size(canonical(existing.record.ambiguity)));
      }
      const isNewEvidence =
        existing.evidenceKeys !== undefined
          ? !existing.evidenceKeys.has(evidenceKey)
          : !existing.record.evidence.some((item) => canonical(item) === evidenceKey);
      // Charged twice: in the edge and in the top-level evidence list.
      const evidenceBytes = isNewEvidence ? 2 * (utf8Size(evidenceKey) + 1) : 0;
      const total = ambiguityDelta + evidenceBytes;
      if (total > 0 && !this.charge(total)) return;
      if (upgrading) {
        existing.record.resolution = fact.resolution;
        if (nextAmbiguity === undefined) delete existing.record.ambiguity;
        else existing.record.ambiguity = nextAmbiguity;
      }
      if (isNewEvidence) {
        const keys = (existing.evidenceKeys ??= new Set(existing.record.evidence.map(canonical)));
        keys.add(evidenceKey);
        existing.record.evidence.push(evidence);
      }
      return;
    }
    if (this.exceeded) return;
    if (fact.to.kind === "UnknownExternal") {
      this.addNode({ kind: "UnknownExternal", qualifiedName: fact.to.qualifiedName });
    }
    if (!this.nodes.has(refKey(fact.from)) || !this.nodes.has(refKey(fact.to))) return;
    const record: EdgeRecord = {
      kind: fact.kind,
      from: fact.from,
      to: fact.to,
      resolution: fact.resolution,
      evidence: [],
      ...(fact.ambiguity === undefined
        ? {}
        : { ambiguity: { candidates: [...fact.ambiguity.candidates], reason: fact.ambiguity.reason } }),
    };
    if (!this.charge(utf8Size(canonical(record)) + 2 * (utf8Size(evidenceKey) + 1))) return;
    record.evidence.push(evidence);
    this.edges.set(key, { record });
  }

  /** Adds a warning; once the budget is spent one notice replaces all later warnings. */
  addWarning(message: string): void {
    if (!this.charge(utf8Size(JSON.stringify(message)) + 1)) {
      if (!this.warningsSuppressed) {
        this.warningsSuppressed = true;
        this.warnings.push("further warnings were not emitted: the response size budget was reached");
      }
      return;
    }
    this.warnings.push(message);
  }

  /** Warning of an unresolved IMPORTS or INHERITS fact, capped per request; the cut is announced once. */
  addFactWarning(message: string): void {
    this.factWarnings += 1;
    if (this.factWarnings > MAX_FACT_WARNINGS + 1) return;
    if (this.factWarnings === MAX_FACT_WARNINGS + 1) {
      this.addWarning(`further unresolved IMPORTS and INHERITS warnings were not emitted (${MAX_FACT_WARNINGS} shown)`);
      return;
    }
    this.addWarning(message);
  }

  /** Records a problem of one file or of the request. */
  addDiagnostic(diagnostic: Diagnostic): void {
    this.diagnostics.push(diagnostic);
  }

  /** True when a record did not fit the byte budget. */
  get isTruncated(): boolean {
    return this.exceeded;
  }

  /**
   * True once the request deadline is spent: the resolvers check it per file and per call and stop,
   * so the facts emitted so far are kept and the rest is not computed. Unlike the byte budget this
   * depends on the clock; the caller announces it with a diagnostic per affected file.
   */
  get isStopped(): boolean {
    if (this.options.deadline?.expired !== true) return false;
    this.stopSeen = true;
    return true;
  }

  /** True when a resolver stopped because of the deadline (no clock read). */
  get wasStopped(): boolean {
    return this.stopSeen;
  }

  /** Assembles the response in canonical order. `maxNodes` cuts the sorted nodes. */
  build(requestId: string | number, maxNodes: number | undefined, abortedPath?: string): BuiltResponse {
    let nodes = [...this.nodes.values()].sort(compareNodes);
    let edges = [...this.edges.values()].map((entry) => entry.record).sort(compareEdges);
    const diagnostics = [...this.diagnostics];
    if (this.exceeded) {
      diagnostics.push({
        relativePath: "",
        code: "RESPONSE_TRUNCATED",
        message: `response size budget exceeded (${this.maxResponseBytes} bytes of nodes, edges, evidence and warnings); further nodes, edges, evidence and warnings were not emitted (no dangling edges)`,
        line: 0,
      });
    }
    if (maxNodes !== undefined && nodes.length > maxNodes) {
      nodes = nodes.slice(0, maxNodes);
      const kept = new Set(nodes.map((node) => nodeKey(node.kind, node.qualifiedName, node.relativePath)));
      edges = edges.filter((edge) => kept.has(refKey(edge.from)) && kept.has(refKey(edge.to)));
      diagnostics.push({
        relativePath: "",
        code: "RESPONSE_TRUNCATED",
        message: `node budget exceeded: ${maxNodes} nodes published; the excess nodes and the edges whose endpoints were not published were dropped`,
        line: 0,
      });
    }
    const evidenceByKey = new Map<string, EvidenceRecord>();
    for (const edge of edges) {
      for (const item of edge.evidence) {
        const key = canonical(item);
        if (!evidenceByKey.has(key)) evidenceByKey.set(key, item);
      }
    }
    const evidence = [...evidenceByKey.keys()].sort(compare).map((key) => evidenceByKey.get(key) as EvidenceRecord);
    const verified = edges.filter((edge) => edge.resolution === "verified").length;
    const coverageRatio = edges.length > 0 ? Math.round((verified / edges.length) * 10_000) / 10_000 : 1;
    return {
      id: requestId,
      protocolVersion: PROTOCOL_VERSION,
      status: diagnostics.length > 0 ? "partial" : "ready",
      worker: { analyzerId: this.options.analyzerId, analyzerVersion: this.analyzerVersion },
      capabilities: {
        astParse: true,
        symbolResolution: true,
        containsEdges: true,
        callEdges: true,
        importEdges: true,
        routeDetection: this.options.routeDetection,
        frameworkLinkers: false,
      },
      coverageRatio,
      unsupportedConstructs: [...this.options.unsupportedConstructs],
      warnings: [...this.warnings],
      diagnostics,
      ...(abortedPath === undefined ? {} : { abortedPath }),
      nodes,
      edges,
      evidence,
    };
  }
}
