/**
 * Defensive mapping and catalog validation of tree-sitter worker responses into the
 * `@causoryn/domain` snapshot input contracts. Worker output is not trusted: kinds, resolutions
 * and node references are checked against the catalog, ids are never copied or invented, an edge
 * whose end is not a node of the same response is dropped, and a verified edge needs evidence.
 * Everything that is dropped is reported once in the warnings (bounded; the rest is counted).
 */
import {
  EDGE_KIND_SET,
  NODE_KIND_SET,
  RESOLUTION_SET,
  type AdapterDiagnostic,
  type EdgeKind,
  type NodeKind,
  type NodeRef,
  type Resolution,
  type SidecarWorkerCapabilities,
  type SnapshotEdgeInput,
  type SnapshotEvidenceInput,
  type SnapshotNodeInput,
  type SourceSpan,
  type TreeSitterLanguage,
} from "@causoryn/domain";
import { mapNodeLocation, nodeSpanWarnings, type NodeSpanSource } from "./node-span.js";
import { WORKER_UNAVAILABLE_CAPABILITIES } from "./types.js";

/** What the mapper needs to know about the request it answers. */
export interface MapContext {
  readonly expectedId: string;
  readonly language: TreeSitterLanguage;
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  /** Every path of the request. */
  readonly paths: ReadonlySet<string>;
  readonly spanSources: ReadonlyMap<string, NodeSpanSource>;
}

export interface MappedWorkerResponse {
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: SidecarWorkerCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly workerWarnings: readonly string[];
  readonly diagnostics: readonly AdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
}

/** Most individual "skipped ..." lines kept per response; the rest is summarized. */
const MAX_SKIP_LINES = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Replaces control characters (terminal escapes, line breaks) of text that came from the worker with spaces. */
export function plainText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ");
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
}

/** Collects the reasons for dropped items, bounded. */
class Skips {
  private readonly lines: string[] = [];
  private count = 0;

  add(reason: string): void {
    this.count += 1;
    if (this.lines.length < MAX_SKIP_LINES) this.lines.push(reason);
  }

  /** The kept lines plus one summary line when more were dropped than kept. */
  flush(into: string[]): void {
    into.push(...this.lines);
    if (this.count > this.lines.length) {
      into.push(`${String(this.count - this.lines.length)} more items from the worker were skipped for the same kinds of reasons`);
    }
  }
}

function refKey(kind: string, qualifiedName: string, relativePath: string | undefined): string {
  return JSON.stringify([kind, qualifiedName, relativePath ?? null]);
}

function mapSpan(raw: unknown): SourceSpan | null {
  if (!isRecord(raw)) return null;
  const { relativePath, startLine, endLine, sourceHash } = raw;
  if (
    typeof relativePath !== "string" ||
    typeof startLine !== "number" ||
    typeof endLine !== "number" ||
    typeof sourceHash !== "string"
  ) {
    return null;
  }
  return { relativePath, startLine, endLine, sourceHash };
}

function mapEvidence(raw: unknown): SnapshotEvidenceInput | null {
  if (!isRecord(raw)) return null;
  const { kind, analyzerId, analyzerVersion, rationale } = raw;
  if (
    typeof kind !== "string" ||
    typeof analyzerId !== "string" ||
    typeof analyzerVersion !== "string" ||
    typeof rationale !== "string"
  ) {
    return null;
  }
  const span = mapSpan(raw["span"]);
  return { kind, ...(span !== null ? { span } : {}), analyzerId, analyzerVersion, rationale };
}

function mapNodeRef(raw: unknown): NodeRef | null {
  if (!isRecord(raw)) return null;
  const { kind, qualifiedName, relativePath } = raw;
  if (
    typeof kind !== "string" ||
    !NODE_KIND_SET.has(kind) ||
    typeof qualifiedName !== "string" ||
    qualifiedName.trim().length === 0
  ) {
    return null;
  }
  return {
    kind: kind as NodeKind,
    qualifiedName,
    ...(typeof relativePath === "string" ? { relativePath } : {}),
  };
}

function mapAmbiguity(raw: unknown): { candidates: string[]; reason: string } | null {
  if (!isRecord(raw)) return null;
  const { candidates, reason } = raw;
  if (
    !Array.isArray(candidates) ||
    !candidates.every((candidate) => typeof candidate === "string") ||
    typeof reason !== "string"
  ) {
    return null;
  }
  return { candidates: [...candidates], reason };
}

function mapNode(
  raw: unknown,
  context: MapContext,
  skips: Skips,
  rejectedSpans: string[],
): SnapshotNodeInput | null {
  if (!isRecord(raw)) return null;
  const { kind, qualifiedName, language, relativePath, attributes } = raw;
  if (typeof qualifiedName !== "string" || qualifiedName.trim().length === 0) return null;
  if (typeof kind !== "string" || !NODE_KIND_SET.has(kind)) {
    skips.add(`skipped a node with a kind outside the catalog: ${String(kind)}`);
    return null;
  }
  if (typeof language === "string" && language !== context.language) {
    skips.add(`skipped a node of language ${language} in a ${context.language} response`);
    return null;
  }
  if (typeof relativePath === "string" && !context.paths.has(relativePath)) {
    skips.add("skipped a node bound to a file that was not part of the request");
    return null;
  }
  const ref = {
    kind: kind as NodeKind,
    qualifiedName,
    ...(typeof relativePath === "string" ? { relativePath } : {}),
  };
  const location = mapNodeLocation(raw["span"], ref, context.spanSources, rejectedSpans);
  return {
    kind: ref.kind,
    qualifiedName,
    ...(typeof language === "string" ? { language } : {}),
    ...(typeof relativePath === "string" ? { relativePath } : {}),
    ...(location !== undefined ? { location } : {}),
    attributes: isRecord(attributes) ? { ...attributes } : {},
  };
}

function mapEdge(raw: unknown, nodeKeys: ReadonlySet<string>, skips: Skips): SnapshotEdgeInput | null {
  if (!isRecord(raw)) return null;
  const { kind, resolution } = raw;
  if (typeof kind !== "string" || !EDGE_KIND_SET.has(kind)) {
    skips.add(`skipped an edge with a kind outside the catalog: ${String(kind)}`);
    return null;
  }
  if (typeof resolution !== "string" || !RESOLUTION_SET.has(resolution)) {
    skips.add(`skipped an edge with an invalid resolution value: ${String(resolution)}`);
    return null;
  }
  const from = mapNodeRef(raw["from"]);
  const to = mapNodeRef(raw["to"]);
  if (from === null || to === null) {
    skips.add("skipped an edge with an invalid endpoint");
    return null;
  }
  if (
    !nodeKeys.has(refKey(from.kind, from.qualifiedName, from.relativePath)) ||
    !nodeKeys.has(refKey(to.kind, to.qualifiedName, to.relativePath))
  ) {
    skips.add("skipped an edge with an endpoint that is not a node of the response");
    return null;
  }
  const evidence = (Array.isArray(raw["evidence"]) ? raw["evidence"] : [])
    .map((item) => mapEvidence(item))
    .filter((item): item is SnapshotEvidenceInput => item !== null);
  if (resolution === "verified" && evidence.length === 0) {
    skips.add("skipped a verified edge without evidence");
    return null;
  }
  const ambiguity = mapAmbiguity(raw["ambiguity"]);
  return {
    kind: kind as EdgeKind,
    from,
    to,
    resolution: resolution as Resolution,
    evidence,
    ...(ambiguity !== null ? { ambiguity } : {}),
  };
}

function mapDiagnostics(raw: unknown): AdapterDiagnostic[] {
  if (!Array.isArray(raw)) return [];
  const diagnostics: AdapterDiagnostic[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { relativePath, code, message, line } = item;
    if (
      typeof relativePath === "string" &&
      typeof code === "string" &&
      typeof message === "string" &&
      typeof line === "number"
    ) {
      diagnostics.push({ relativePath, code, message, line });
    }
  }
  return diagnostics;
}

function mapCapabilities(raw: unknown): SidecarWorkerCapabilities {
  if (!isRecord(raw)) return { ...WORKER_UNAVAILABLE_CAPABILITIES, routeDetection: "unknown" };
  const isTrue = (value: unknown): boolean => value === true;
  const routeDetection = raw["routeDetection"];
  return {
    astParse: isTrue(raw["astParse"]),
    symbolResolution: isTrue(raw["symbolResolution"]),
    containsEdges: isTrue(raw["containsEdges"]),
    callEdges: isTrue(raw["callEdges"]),
    importEdges: isTrue(raw["importEdges"]),
    routeDetection: typeof routeDetection === "string" ? routeDetection : "unknown",
    frameworkLinkers: isTrue(raw["frameworkLinkers"]),
  };
}

/** The reason line of a worker protocol error response. */
function describeWorkerError(payload: Record<string, unknown>): string {
  const error = isRecord(payload["error"]) ? payload["error"] : null;
  const code = error !== null && typeof error["code"] === "string" ? error["code"] : "unknown";
  const message = error !== null && typeof error["message"] === "string" ? error["message"] : "";
  return plainText(`worker error ${code}${message.length > 0 ? `: ${message}` : ""}`);
}

/**
 * Validates a worker response and maps it to the domain input contract; `null` for a response that
 * violates the protocol (the adapter then falls back to L0/L1). Reasons for a dropped item, a
 * protocol error response and a worker identity mismatch are appended to `warnings`.
 */
export function mapWorkerResponse(
  payload: unknown,
  context: MapContext,
  warnings: string[],
): MappedWorkerResponse | null {
  if (!isRecord(payload)) return null;
  const status = payload["status"];
  // The worker answers a request line over its size limit with an error that carries no id (the
  // line was never parsed); that error is the real reason, so it is read before the id check.
  if (status === "error" && payload["id"] === null) {
    warnings.push(describeWorkerError(payload));
    return null;
  }
  if (payload["id"] !== context.expectedId) {
    warnings.push("worker response id did not match the request id");
    return null;
  }
  if (status === "error") {
    warnings.push(describeWorkerError(payload));
    return null;
  }
  if (status !== "ready" && status !== "partial") return null;
  if (!Array.isArray(payload["nodes"]) || !Array.isArray(payload["edges"])) return null;

  const skips = new Skips();
  const rejectedSpans: string[] = [];
  const nodes = payload["nodes"]
    .map((node) => mapNode(node, context, skips, rejectedSpans))
    .filter((node): node is SnapshotNodeInput => node !== null);
  const nodeKeys = new Set(nodes.map((node) => refKey(node.kind, node.qualifiedName, node.relativePath)));
  const edges = payload["edges"]
    .map((edge) => mapEdge(edge, nodeKeys, skips))
    .filter((edge): edge is SnapshotEdgeInput => edge !== null);
  const evidence = (Array.isArray(payload["evidence"]) ? payload["evidence"] : [])
    .map((item) => mapEvidence(item))
    .filter((item): item is SnapshotEvidenceInput => item !== null);

  skips.flush(warnings);
  warnings.push(...nodeSpanWarnings(rejectedSpans));
  const worker = isRecord(payload["worker"]) ? payload["worker"] : {};
  if (worker["analyzerId"] !== context.analyzerId || worker["analyzerVersion"] !== context.analyzerVersion) {
    warnings.push(
      `worker identity ${String(worker["analyzerId"])}@${String(worker["analyzerVersion"])} differs from the adapter ${context.analyzerId}@${context.analyzerVersion}`,
    );
  }

  const coverageRatio = payload["coverageRatio"];
  return {
    state: status,
    coverageRatio: typeof coverageRatio === "number" && Number.isFinite(coverageRatio) ? coverageRatio : 0,
    capabilities: mapCapabilities(payload["capabilities"]),
    unsupportedConstructs: stringList(payload["unsupportedConstructs"]),
    workerWarnings: stringList(payload["warnings"]),
    diagnostics: mapDiagnostics(payload["diagnostics"]),
    nodes,
    edges,
    evidence,
  };
}
