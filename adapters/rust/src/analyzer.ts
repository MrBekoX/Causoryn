/**
 * analyzeRustWorkspace — syn sidecar worker sürecini yöneten TS adapter
 * çekirdeği (TŞ v2.1 §7; M1-Rust).
 *
 * Çıkarım disiplini (csharp-roslyn önceliğiyle aynı):
 * - Worker SAĞLIKLI yanıt verdiyse: PROTOCOL.md v1 çıktısı katalog
 *   doğrulamasından (TŞ §8 27-node / 20-edge / 3-resolution setleri)
 *   geçtikten sonra domain createSnapshot GİRDİ sözleşmesine map edilir —
 *   adapter ID ÜRETMEZ, uydurma kenar eklemez; canonical ID / de-dup
 *   merkezi normalizer'dadır (TŞ §7.1).
 * - Worker kullanılamadıysa (binary yok + cargo derleyemedi / başlatılamama /
 *   çökme / timeout / bozuk yanıt): motor ÇÖKMEZ — L0/L1 dosya düzeyine
 *   düşülür: File node'ları (sourceHash kanıtlı) korunur, sembol/kenar
 *   üretilmez, state=partial + coverage=0 + explicit warning (stderr'e de
 *   loglanır). TŞ §7: "Parser başarısızsa yalnızca kanıtlanabilen L0/L1
 *   bilgisi sunulur."
 * - Tek dosyadaki girdi sorunu (mutlak yol, ".." kaçışı, duplicate) analiz
 *   düşürmeden DomainError ile reddedilir — adapter izolasyonu motor
 *   tarafındaki hata toplayıcısına aittir (TŞ §7).
 *
 * Determinizm: girdi sıralanır, istek id workspaceId'den türetilir, saat
 * okunmaz; aynı girdi → aynı sonuç JSON (TŞ §8 invariant vi).
 */
import { DomainError, sha256Hex, utf8Encode } from "@causoryn/domain";
import { collectUntrustedRoots } from "@causoryn/sidecar-ipc";
import { resolveCargoHomeDir } from "./cargo-env.js";
import { nodeSpanSources } from "./node-span.js";
import { mapWorkerResponse } from "./response-mapper.js";
import {
  DEFAULT_CARGO_BUILD_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS,
  defaultWorkerDir,
  RUST_ADAPTER_ID,
  RUST_ADAPTER_VERSION,
  WORKER_BINARY_NAME,
  WORKER_UNAVAILABLE_CAPABILITIES,
  type AnalyzeRustWorkspaceInput,
  type RustAdapterOptions,
  type RustAdapterResult,
} from "./types.js";
import { ensureWorkerBinary } from "./worker-binary.js";
import { runWorkerAnalyze, type WorkerRunOutcome } from "./worker-process.js";

export { defaultWritableRustTargetDir } from "./types.js";
export { readRegularFileSha256NoFollow } from "./file-integrity.js";
export {
  computeRustWorkerSourceFingerprint,
  rustWorkerIntegrityPath,
  verifyRustWorkerBinaryIntegrity,
  writeRustWorkerIntegrityMetadata,
} from "./worker-integrity.js";
export type { RustWorkerIntegrityRecord } from "./worker-integrity.js";

/** cargo-home override çözümlemesi (options.cargoHomeDir önceliklidir). */
function resolveCargoHome(options: Partial<RustAdapterOptions> | undefined): string | null {
  if (options?.cargoHomeDir !== undefined && options.cargoHomeDir.trim().length > 0) {
    return options.cargoHomeDir;
  }
  return resolveCargoHomeDir();
}

export interface AnalyzeRustWorkspaceOptions extends Partial<RustAdapterOptions> {
  /** false iken eksik/bozuk worker binary'si otomatik derlenmez, güvenli reddedilir. */
  readonly autoBuild?: boolean;
}

interface ResolvedRuntimeOptions {
  readonly workerDir: string;
  readonly workerBinaryName: string;
  readonly cargoHomeDir: string | null;
  readonly requestTimeoutMs: number;
  readonly responseMaxChars: number;
  readonly cargoBuildTimeoutMs: number;
  readonly hasSpawnInjection: boolean;
  readonly hasExplicitWorkerDir: boolean;
  readonly autoBuild: boolean;
}

function resolveOptions(
  partial?: AnalyzeRustWorkspaceOptions,
): ResolvedRuntimeOptions {
  const cargoHome = resolveCargoHome(partial);
  const envWorkerDir = process.env["CAUSORYN_RUST_WORKER_DIR"];
  const hasExplicitWorkerDir =
    partial?.workerDir !== undefined ||
    (envWorkerDir !== undefined && envWorkerDir.trim().length > 0);
  const workerDir = partial?.workerDir ?? defaultWorkerDir();
  return {
    workerDir,
    workerBinaryName: WORKER_BINARY_NAME, // LİTERAL sabit — opsiyonla değişmez
    cargoHomeDir: cargoHome,
    requestTimeoutMs:
      partial?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    responseMaxChars:
      partial?.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    cargoBuildTimeoutMs:
      partial?.cargoBuildTimeoutMs ?? DEFAULT_CARGO_BUILD_TIMEOUT_MS,
    hasSpawnInjection: partial?.spawnProcess !== undefined,
    hasExplicitWorkerDir,
    autoBuild: partial?.autoBuild !== false,
  };
}

/** TS adapter yol normalizasyonu — aynı reddiyeler, aynı hata kodları. */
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
): RustAdapterResult {
  const warningLines = [
    `${reason} — fell back to L0/L1 file-level facts`,
    ...(stderr.trim().length > 0
      ? [`worker stderr: ${stderr.trim().slice(0, 200)}`]
      : []),
    ...skipped,
  ];
  // Açık warning ayrıca stderr'e loglanır (MCP stdout temizlik kuralı).
  console.error(`[rust-adapter] ${warningLines[0] ?? reason}`);

  return {
    analyzerId: RUST_ADAPTER_ID,
    analyzerVersion: RUST_ADAPTER_VERSION,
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
      language: "rust",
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

export async function analyzeRustWorkspace(
  input: Omit<AnalyzeRustWorkspaceInput, "options"> & {
    readonly options?: AnalyzeRustWorkspaceOptions;
  },
): Promise<RustAdapterResult> {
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

  // 2) Worker binary sağlama (yoksa LİTERAL "cargo" ile derleme; olmazsa
  //    fallback detayı warnings'e aynen taşınır).
  const binaryProbe = await ensureWorkerBinary(
    options,
    collectUntrustedRoots([input.workspaceRoot]),
  );
  if (!binaryProbe.available) {
    return fallbackResult(entries, binaryProbe.detail, "", []);
  }

  const request = {
    id: `analyze:${workspaceId}`,
    type: "analyze",
    protocolVersion: "1",
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
  };

  const outcome: WorkerRunOutcome = await runWorkerAnalyze({
    workerDir: binaryProbe.workerDir,
    workerBinaryName: options.workerBinaryName,
    ...(binaryProbe.verifiedIdentity !== undefined
      ? { expectedBinaryIdentity: binaryProbe.verifiedIdentity }
      : {}),
    requestPayload: request,
    requestTimeoutMs: options.requestTimeoutMs,
    responseMaxChars: options.responseMaxChars,
    ...(input.options?.spawnProcess !== undefined
      ? { spawnProcess: input.options.spawnProcess }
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
        analyzerId: RUST_ADAPTER_ID,
        analyzerVersion: RUST_ADAPTER_VERSION,
        workerAvailable: true,
        state: mapped.state,
        coverageRatio: mapped.coverageRatio,
        capabilities: mapped.capabilities,
        unsupportedConstructs: mapped.unsupportedConstructs,
        warnings: [...mapped.workerWarnings, ...skipped],
        diagnostics: mapped.diagnostics,
        nodes: mapped.nodes,
        edges: mapped.edges,
        evidence: mapped.evidence,
      };
    }
  }

  // 3) Graceful fallback — motor çökmez; L0/L1 + explicit warning.
  //    csharp-roslyn bulgusu 9 ile aynı: worker'ın PROTOCOL.md §4'e UYGUN
  //    status:"error" yanıtı (LIMIT_EXCEEDED vb.) "sözleşmeye aykırı"
  //    DEĞİLDİR — istek reddidir; gerekçe metni bunu dürüstçe ayırt eder.
  const isWorkerRejection =
    outcome.status === "ok" &&
    skipped.some((line) => line.startsWith("worker error"));
  const reason =
    outcome.status === "ok"
      ? isWorkerRejection
        ? 'Rust worker rejected the request (worker status:"error"); details are in the warnings'
        : "Rust worker unavailable (the response violates the protocol)"
      : `Rust worker unavailable (${outcome.detail})`;
  return fallbackResult(entries, reason, outcome.stderr, skipped);
}
