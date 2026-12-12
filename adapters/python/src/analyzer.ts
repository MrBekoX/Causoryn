/**
 * analyzePythonWorkspace — python worker sürecini yöneten TS adapter
 * çekirdeği (TŞ v2.1 §7, §7.1; M1-Python).
 *
 * csharp-roslyn analyzer.ts deseni birebir uyarlanır:
 * - Worker SAĞLIKLI yanıt verdiyse: protokol çıktısı (PROTOCOL.md v1)
 *   katalog doğrulamasından (TŞ §8 27-node / 20-edge / 3-resolution
 *   setleri) geçtikten sonra domain createSnapshot GİRDİ sözleşmesine map
 *   edilir — adapter ID ÜRETMEZ, uydurma kenar eklemez.
 * - Worker kullanılamadıysa (başlatılamama/çökme/timeout/bozuk yanıt):
 *   motor ÇÖKMEZ — L0/L1 dosya düzeyine düşülür: File node'ları (sourceHash
 *   kanıtlı) korunur, sembol/kenar üretilmez, state=partial + coverage=0 +
 *   explicit warning (stderr'e de loglanır).
 * - Tek dosyadaki girdi sorunu analiz düşürmeden DomainError ile reddedilir.
 *
 * Determinizm: girdi sıralanır, istek id workspaceId'den türetilir, saat
 * okunmaz; aynı girdi → aynı sonuç JSON (TŞ §8 invariant vi).
 */
import {
  DomainError,
  EDGE_KIND_SET,
  NODE_KIND_SET,
  RESOLUTION_SET,
  sha256Hex,
  utf8Encode,
  type EdgeKind,
  type NodeKind,
  type NodeRef,
  type Resolution,
  type SnapshotEdgeInput,
  type SnapshotEvidenceInput,
  type SnapshotNodeInput,
  type SourceSpan,
} from "@causoryn/domain";
import { resolveCausorynAssetRoot } from "@causoryn/sidecar-ipc";
import { join } from "node:path";
import {
  mapNodeLocation,
  nodeSpanSources,
  nodeSpanWarnings,
  type NodeSpanSource,
} from "./node-span.js";
import { readRunnerConfig, runnerConfigFromBuildInputs } from "./runner-config.js";
import { runWorkerAnalyze, type WorkerRunOutcome } from "./worker-process.js";
import {
  DEFAULT_PYTHON_COMMAND,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS,
  PYTHON_WORKER_ADAPTER_ID,
  PYTHON_WORKER_ADAPTER_VERSION,
  WORKER_SCRIPT_RELATIVE_PATH,
  WORKER_UNAVAILABLE_CAPABILITIES,
  type AnalyzePythonWorkspaceInput,
  type PythonAdapterCapabilities,
  type PythonAdapterDiagnostic,
  type PythonAdapterOptions,
  type PythonAdapterResult,
} from "./types.js";

/**
 * Varsayılan worker script yolu: dinamik asset kökü + native/python-worker/worker.py.
 * Config kuralı: CAUSORYN_PYTHON_WORKER_SCRIPT ortam değişkeniyle ya da
 * analyze seçenekleriyle override edilebilir; komut satırına kullanıcı
 * girdisi HİÇbir yolla interpole edilmez (kırmızı çizgi 6).
 */
function defaultWorkerScriptPath(): string {
  const override = process.env["CAUSORYN_PYTHON_WORKER_SCRIPT"];
  if (override !== undefined && override.trim().length > 0) {
    return override;
  }

  return join(resolveCausorynAssetRoot(import.meta.url), WORKER_SCRIPT_RELATIVE_PATH);
}

function resolveOptions(partial?: Partial<PythonAdapterOptions>): PythonAdapterOptions {
  return {
    workerScriptPath: partial?.workerScriptPath ?? defaultWorkerScriptPath(),
    pythonCommand: partial?.pythonCommand ?? DEFAULT_PYTHON_COMMAND,
    requestTimeoutMs: partial?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    responseMaxChars: partial?.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    ...(partial?.spawnProcess !== undefined ? { spawnProcess: partial.spawnProcess } : {}),
  };
}

/** Kaynak yol normalizasyonu — csharp-roslyn ile aynı reddiyeler/hata kodları. */
function normalizeRelativePath(raw: string): string {
  const posix = raw.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix)) {
    throw new DomainError(
      "adapter/absolute-source-path",
      `Absolute source paths are not accepted: ${raw}`,
    );
  }

  for (const segment of posix.split("/")) {
    if (segment.length === 0 || segment === ".") {
      throw new DomainError(
        "adapter/invalid-source-path",
        `Source path contains an empty or invalid segment: ${raw}`,
      );
    }

    if (segment === "..") {
      throw new DomainError(
        "adapter/source-path-escape",
        `Source path escapes the workspace root: ${raw}`,
      );
    }
  }

  return posix;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* ------------------------------------------------------------------ */
/* Worker yanıt mapping (defansif + katalog doğrulaması)               */
/* ------------------------------------------------------------------ */

interface MappedWorkerResponse {
  readonly state: "ready" | "partial";
  readonly coverageRatio: number;
  readonly capabilities: PythonAdapterCapabilities;
  readonly unsupportedConstructs: readonly string[];
  readonly workerWarnings: readonly string[];
  readonly diagnostics: readonly PythonAdapterDiagnostic[];
  readonly nodes: readonly SnapshotNodeInput[];
  readonly edges: readonly SnapshotEdgeInput[];
  readonly evidence: readonly SnapshotEvidenceInput[];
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
  const kind = raw["kind"];
  const analyzerId = raw["analyzerId"];
  const analyzerVersion = raw["analyzerVersion"];
  const rationale = raw["rationale"];
  if (
    typeof kind !== "string" ||
    typeof analyzerId !== "string" ||
    typeof analyzerVersion !== "string" ||
    typeof rationale !== "string"
  ) {
    return null;
  }

  const span = mapSpan(raw["span"]);
  return {
    kind,
    ...(span !== null ? { span } : {}),
    analyzerId,
    analyzerVersion,
    rationale,
  };
}

function mapNodeRef(raw: unknown): NodeRef | null {
  if (!isRecord(raw)) return null;
  const kind = raw["kind"];
  const qualifiedName = raw["qualifiedName"];
  const relativePath = raw["relativePath"];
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
  const candidates = raw["candidates"];
  const reason = raw["reason"];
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
  skipped: string[],
  spanSources: ReadonlyMap<string, NodeSpanSource>,
  rejectedSpans: string[],
): SnapshotNodeInput | null {
  if (!isRecord(raw)) return null;
  const kind = raw["kind"];
  const qualifiedName = raw["qualifiedName"];
  if (typeof qualifiedName !== "string" || qualifiedName.trim().length === 0) {
    return null;
  }

  if (typeof kind !== "string" || !NODE_KIND_SET.has(kind)) {
    skipped.push(`skipped a node with a kind outside the catalog: ${String(kind)}`);
    return null;
  }

  const language = raw["language"];
  const relativePath = raw["relativePath"];
  const attributes = raw["attributes"];
  const ref = {
    kind: kind as NodeKind,
    qualifiedName,
    ...(typeof relativePath === "string" ? { relativePath } : {}),
  };
  const location = mapNodeLocation(raw["span"], ref, spanSources, rejectedSpans);
  return {
    kind: ref.kind,
    qualifiedName,
    ...(typeof language === "string" ? { language } : {}),
    ...(typeof relativePath === "string" ? { relativePath } : {}),
    ...(location !== undefined ? { location } : {}),
    attributes: isRecord(attributes) ? { ...attributes } : {},
  };
}

function mapEdge(raw: unknown, skipped: string[]): SnapshotEdgeInput | null {
  if (!isRecord(raw)) return null;
  const kind = raw["kind"];
  const resolution = raw["resolution"];
  if (typeof kind !== "string" || !EDGE_KIND_SET.has(kind)) {
    skipped.push(`skipped an edge with a kind outside the catalog: ${String(kind)}`);
    return null;
  }

  if (typeof resolution !== "string" || !RESOLUTION_SET.has(resolution)) {
    skipped.push(`skipped an edge with an invalid resolution value: ${String(resolution)}`);
    return null;
  }

  const from = mapNodeRef(raw["from"]);
  const to = mapNodeRef(raw["to"]);
  if (from === null || to === null) {
    skipped.push("skipped an edge with an invalid endpoint");
    return null;
  }

  const evidenceRaw = Array.isArray(raw["evidence"]) ? raw["evidence"] : [];
  const evidence = evidenceRaw
    .map((item) => mapEvidence(item))
    .filter((item): item is SnapshotEvidenceInput => item !== null);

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

function mapDiagnostics(raw: unknown): PythonAdapterDiagnostic[] {
  if (!Array.isArray(raw)) return [];
  const diagnostics: PythonAdapterDiagnostic[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const { relativePath, code, message, line } = item;
    if (
      typeof relativePath !== "string" ||
      typeof code !== "string" ||
      typeof message !== "string" ||
      typeof line !== "number"
    ) {
      continue;
    }

    diagnostics.push({ relativePath, code, message, line });
  }

  return diagnostics;
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string")
    : [];
}

/** TŞ §7 capabilities karşılığı — bozuk/eksikse defansif "unknown" kümesi. */
function mapCapabilities(raw: unknown): PythonAdapterCapabilities {
  if (!isRecord(raw)) {
    return { ...WORKER_UNAVAILABLE_CAPABILITIES, routeDetection: "unknown" };
  }

  const isTrue = (value: unknown): boolean => value === true;
  const routeDetection = raw["routeDetection"];
  return {
    astParse: isTrue(raw["astParse"]),
    symbolResolution: isTrue(raw["symbolResolution"]),
    containsEdges: isTrue(raw["containsEdges"]),
    callEdges: isTrue(raw["callEdges"]),
    importEdges: isTrue(raw["importEdges"]),
    routeDetection:
      typeof routeDetection === "string" ? routeDetection : "unknown",
    frameworkLinkers: isTrue(raw["frameworkLinkers"]),
  };
}

/** Worker yanıtını doğrular ve domain girdi sözleşmesine map eder; bozuksa null. */
function mapWorkerResponse(
  payload: unknown,
  expectedId: string,
  skipped: string[],
  spanSources: ReadonlyMap<string, NodeSpanSource>,
): MappedWorkerResponse | null {
  if (!isRecord(payload)) return null;
  if (payload["id"] !== expectedId) {
    skipped.push("worker response id did not match the request id");
    return null;
  }

  const status = payload["status"];

  // Worker'ın PROTOCOL.md v1 hata yanıtı (status:"error" — LIMIT_EXCEEDED
  // vb.) genel "sözleşmeye aykırı" kovasına karışmamalı; hata kodu + mesaj
  // warnings'e taşınır ve L0/L1'e düşülür (csharp-roslyn deseni).
  if (status === "error") {
    const error = isRecord(payload["error"]) ? payload["error"] : null;
    const code =
      error !== null && typeof error["code"] === "string"
        ? error["code"]
        : "unknown";
    const message =
      error !== null && typeof error["message"] === "string"
        ? error["message"]
        : "";
    skipped.push(
      `worker error ${code}${message.length > 0 ? `: ${message}` : ""} — check the request resource limits (file size/count)`,
    );
    return null;
  }

  if (status !== "ready" && status !== "partial") return null;
  if (!Array.isArray(payload["nodes"])) return null;
  if (!Array.isArray(payload["edges"])) return null;

  const rejectedSpans: string[] = [];
  const nodes = payload["nodes"]
    .map((node) => mapNode(node, skipped, spanSources, rejectedSpans))
    .filter((node): node is SnapshotNodeInput => node !== null);
  skipped.push(...nodeSpanWarnings(rejectedSpans));
  const edges = payload["edges"]
    .map((edge) => mapEdge(edge, skipped))
    .filter((edge): edge is SnapshotEdgeInput => edge !== null);
  const evidence = Array.isArray(payload["evidence"])
    ? payload["evidence"]
        .map((item) => mapEvidence(item))
        .filter((item): item is SnapshotEvidenceInput => item !== null)
    : [];

  const coverageRatio = payload["coverageRatio"];
  const safeCoverage =
    typeof coverageRatio === "number" && Number.isFinite(coverageRatio)
      ? coverageRatio
      : 0;

  return {
    state: status,
    coverageRatio: safeCoverage,
    capabilities: mapCapabilities(payload["capabilities"]),
    unsupportedConstructs: stringList(payload["unsupportedConstructs"]),
    workerWarnings: stringList(payload["warnings"]),
    diagnostics: mapDiagnostics(payload["diagnostics"]),
    nodes,
    edges,
    evidence,
  };
}

/* ------------------------------------------------------------------ */
/* L0/L1 fallback (TŞ §7: yalnızca kanıtlanabilen bilgi sunulur)        */
/* ------------------------------------------------------------------ */

function fallbackResult(
  entries: ReadonlyArray<{
    readonly relativePath: string;
    readonly content: string;
    readonly sourceHash: string;
  }>,
  reason: string,
  stderr: string,
  skipped: string[],
): PythonAdapterResult {
  const warningLines = [
    `${reason} — fell back to L0/L1 file-level facts`,
    ...(stderr.trim().length > 0
      ? [`worker stderr: ${stderr.trim().slice(0, 200)}`]
      : []),
    ...skipped,
  ];
  // Açık warning ayrıca stderr'e loglanır (MCP stdout temizlik kuralı).
  console.error(`[python-adapter] ${warningLines[0] ?? reason}`);

  return {
    analyzerId: PYTHON_WORKER_ADAPTER_ID,
    analyzerVersion: PYTHON_WORKER_ADAPTER_VERSION,
    workerAvailable: false,
    state: "partial",
    coverageRatio: 0,
    capabilities: WORKER_UNAVAILABLE_CAPABILITIES,
    unsupportedConstructs: [],
    warnings: warningLines,
    diagnostics: [],
    nodes: entries.map((entry) => ({
      kind: "File",
      qualifiedName: entry.relativePath,
      language: "python",
      relativePath: entry.relativePath,
      attributes: { sourceHash: entry.sourceHash },
    })),
    edges: [],
    evidence: [],
  };
}

/* ------------------------------------------------------------------ */
/* Ana giriş                                                           */
/* ------------------------------------------------------------------ */

export async function analyzePythonWorkspace(
  input: AnalyzePythonWorkspaceInput,
): Promise<PythonAdapterResult> {
  const { workspaceId, files } = input;
  if (workspaceId.trim().length === 0) {
    throw new DomainError("adapter/empty-workspace-id", "workspaceId must not be empty");
  }

  // 1) Girdi normalizasyonu (sıralı, çakışmasız — deterministik istek).
  const seen = new Set<string>();
  const entries: Array<{
    relativePath: string;
    content: string;
    sourceHash: string;
  }> = [];
  for (const file of files) {
    const relativePath = normalizeRelativePath(file.path);
    if (seen.has(relativePath)) {
      throw new DomainError(
        "adapter/duplicate-source-path",
        `The same source path was given twice: ${relativePath}`,
      );
    }

    seen.add(relativePath);
    entries.push({
      relativePath,
      content: file.content,
      sourceHash: sha256Hex(utf8Encode(file.content)),
    });
  }

  entries.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );

  const options = resolveOptions(input.options);
  const sourcePaths = entries.map((entry) => entry.relativePath);
  const runnerConfig =
    input.buildInputs !== undefined
      ? runnerConfigFromBuildInputs(input.buildInputs, sourcePaths)
      : await readRunnerConfig(input.workspaceRoot, sourcePaths);
  const request = {
    id: `analyze:${workspaceId}`,
    type: "analyze",
    protocolVersion: "1",
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    runnerConfig: runnerConfig.request,
  };

  const outcome: WorkerRunOutcome = await runWorkerAnalyze({
    pythonCommand: options.pythonCommand,
    workerScriptPath: options.workerScriptPath,
    ...(input.workspaceRoot !== undefined ? { untrustedRoots: [input.workspaceRoot] } : {}),
    requestPayload: request,
    requestTimeoutMs: options.requestTimeoutMs,
    responseMaxChars: options.responseMaxChars,
    ...(options.spawnProcess !== undefined
      ? { spawnProcess: options.spawnProcess }
      : {}),
  });

  const skipped: string[] = [];
  if (outcome.status === "ok") {
    const mapped = mapWorkerResponse(
      outcome.response,
      request.id,
      skipped,
      nodeSpanSources(entries),
    );
    if (mapped !== null) {
      return {
        analyzerId: PYTHON_WORKER_ADAPTER_ID,
        analyzerVersion: PYTHON_WORKER_ADAPTER_VERSION,
        workerAvailable: true,
        state: mapped.state,
        coverageRatio: mapped.coverageRatio,
        capabilities: mapped.capabilities,
        unsupportedConstructs: mapped.unsupportedConstructs,
        warnings: [...mapped.workerWarnings, ...skipped, ...runnerConfig.warnings],
        diagnostics: mapped.diagnostics,
        nodes: mapped.nodes,
        edges: mapped.edges,
        evidence: mapped.evidence,
      };
    }
  }

  // 2) Graceful fallback — motor çökmez; L0/L1 + explicit warning.
  // Worker'ın PROTOCOL.md §4'e UYGUN status:"error" yanıtı (LIMIT_EXCEEDED
  // vb.) "sözleşmeye aykırı" DEĞİLDİR — istek reddidir; gerekçe metni bunu
  // dürüstçe ayırt eder (ayrıntı warnings'te).
  const isWorkerRejection =
    outcome.status === "ok" &&
    skipped.some((line) => line.startsWith("worker error"));
  const reason =
    outcome.status === "ok"
      ? isWorkerRejection
        ? "Python worker rejected the request (worker status:\"error\"); details are in the warnings"
        : "Python worker unavailable (the response violates the protocol)"
      : `Python worker unavailable (${outcome.detail})`;
  return fallbackResult(entries, reason, outcome.stderr, skipped);
}
