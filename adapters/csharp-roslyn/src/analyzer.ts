/**
 * analyzeCSharpWorkspace — Roslyn worker sürecini yöneten TS adapter
 * çekirdeği (TŞ v2.1 §7, §7.1; sprint-2 / B2).
 *
 * Çıkarım disiplini:
 * - Worker SAĞLIKLI yanıt verdiyse: B1 protokol çıktısı (PROTOCOL.md v1)
 *   katalog doğrulamasından (TŞ §8 27-node / 20-edge / 3-resolution setleri)
 *   geçtikten sonra domain createSnapshot GİRDİ sözleşmesine map edilir —
 *   adapter ID ÜRETMEZ, uydurma kenar eklemez; TŞ §7.1 gereği canonical ID /
 *   de-duplication merkezi normalizer'dadır.
 * - Worker kullanılamadıysa (başlatılamama/çökme/timeout/bozuk yanıt):
 *   motor ÇÖKMEZ — L0/L1 dosya düzeyine düşülür: File node'ları (sourceHash
 *   kanıtlı) korunur, sembol/kenar üretilmez, state=partial + coverage=0 +
 *   explicit warning (stderr'e de loglanır). TŞ §7: "Parser başarısızsa
 *   yalnızca kanıtlanabilen L0/L1 bilgisi sunulur."
 * - Tek dosyadaki girdi sorunu (mutlak yol, ".." kaçışı, duplicate) analiz
 *   düşürmeden DomainError ile reddedilir — adapter izolasyonu motor
 *   tarafındaki hata toplayıcısına aittir (TŞ §7).
 *
 * Determinizm: girdi sıralanır, istek id workspaceId'den türetilir, saat
 * okunmaz; aynı girdi → aynı sonuç JSON (TŞ §8 invariant vi).
 */
import { DomainError, sha256Hex, utf8Encode } from "@causoryn/domain";
import { resolveCausorynAssetRoot } from "@causoryn/sidecar-ipc";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { nodeSpanSources } from "./node-span.js";
import { validateSafeLocalDirectory } from "./nuget-assets.js";
import type { CommitBuildInputsField } from "./build-inputs.js";
import { discoverNugetReferenceDirs } from "./nuget-discovery.js";
import { discoverCommitNugetReferenceDirs } from "./nuget-restore-match.js";
import { createMemoryProjectFileSource } from "./project-file-source.js";
import { resolveCSharpProjects, resolveCSharpProjectsFrom } from "./project-model.js";
import { runWorkerAnalyze, type WorkerRunOutcome } from "./worker-process.js";
import { mapWorkerResponse } from "./worker-response.js";
import {
  CSHARP_ROSLYN_ADAPTER_ID,
  CSHARP_ROSLYN_ADAPTER_VERSION,
  DEFAULT_DOTNET_COMMAND,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RESPONSE_MAX_CHARS,
  MAX_ADAPTIVE_REQUEST_TIMEOUT_MS,
  MAX_ENV_REQUEST_TIMEOUT_MS,
  MAX_NUGET_REFERENCE_DIRS,
  MIN_ENV_REQUEST_TIMEOUT_MS,
  REQUEST_TIMEOUT_PER_FILE_MS,
  REQUEST_TIMEOUT_PER_PROJECT_MS,
  WORKER_DLL_RELATIVE_PATH,
  WORKER_UNAVAILABLE_CAPABILITIES,
  type AnalyzeCSharpWorkspaceInput,
  type RoslynAdapterOptions,
  type RoslynAdapterResult,
} from "./types.js";

export { discoverNugetReferenceDirs } from "./nuget-discovery.js";

/**
 * Varsayılan worker DLL yolu: dinamik asset kökü + paketlenmiş düz DLL ya da
 * B1 build çıktısı. Config kuralı: CAUSORYN_ROSLYN_WORKER_DLL ortam
 * değişkeniyle ya da analyze seçenekleriyle override edilebilir; komut
 * satırına kullanıcı girdisi HİÇbir yolla interpole edilmez (kırmızı çizgi 6).
 */
function defaultWorkerDllPath(): string
{
  const override = process.env["CAUSORYN_ROSLYN_WORKER_DLL"];
  if (override !== undefined && override.trim().length > 0)
  {
    return override;
  }

  const assetRoot = resolveCausorynAssetRoot(import.meta.url);
  const flatDllPath = join(
    assetRoot,
    "native",
    "roslyn-worker",
    "Causoryn.RoslynWorker.dll",
  );
  if (existsSync(flatDllPath))
  {
    return flatDllPath;
  }

  const releaseDllPath = join(
    assetRoot,
    "native",
    "roslyn-worker",
    "bin",
    "Release",
    "net10.0",
    "Causoryn.RoslynWorker.dll",
  );
  if (existsSync(releaseDllPath))
  {
    return releaseDllPath;
  }

  return join(assetRoot, WORKER_DLL_RELATIVE_PATH);
}

/**
 * Resolves the Roslyn request timeout (ms):
 * 1) Explicit `options.requestTimeoutMs` always wins verbatim (callers/tests keep full control).
 * 2) `CAUSORYN_ROSLYN_TIMEOUT_MS` env var (validated positive integer, clamped to [5s, 600s]).
 * 3) Adaptive scaling from file & project counts: floor 30s + 150ms/file + 5s/project, capped at 180s.
 */
export function resolveRequestTimeoutMs(
  fileCount: number,
  projectCount: number,
  explicitTimeoutMs?: number,
  envValue: string | undefined = process.env["CAUSORYN_ROSLYN_TIMEOUT_MS"],
): number
{
  if (explicitTimeoutMs !== undefined)
  {
    return explicitTimeoutMs;
  }

  if (envValue !== undefined)
  {
    const trimmed = envValue.trim();
    if (/^\d+$/.test(trimmed))
    {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0)
      {
        return Math.min(
          MAX_ENV_REQUEST_TIMEOUT_MS,
          Math.max(MIN_ENV_REQUEST_TIMEOUT_MS, parsed),
        );
      }
    }
  }

  const safeFiles = Number.isFinite(fileCount) && fileCount > 0 ? Math.floor(fileCount) : 0;
  const safeProjects = Number.isFinite(projectCount) && projectCount > 0 ? Math.floor(projectCount) : 0;
  const scaled =
    DEFAULT_REQUEST_TIMEOUT_MS +
    safeFiles * REQUEST_TIMEOUT_PER_FILE_MS +
    safeProjects * REQUEST_TIMEOUT_PER_PROJECT_MS;
  return Math.min(MAX_ADAPTIVE_REQUEST_TIMEOUT_MS, scaled);
}

function resolveOptions(
  partial: Partial<RoslynAdapterOptions> | undefined,
  fileCount: number,
  projectCount: number,
): RoslynAdapterOptions
{
  return {
    workerDllPath: partial?.workerDllPath ?? defaultWorkerDllPath(),
    dotnetCommand: partial?.dotnetCommand ?? DEFAULT_DOTNET_COMMAND,
    requestTimeoutMs: resolveRequestTimeoutMs(fileCount, projectCount, partial?.requestTimeoutMs),
    responseMaxChars: partial?.responseMaxChars ?? DEFAULT_RESPONSE_MAX_CHARS,
    ...(partial?.spawnProcess !== undefined ? { spawnProcess: partial.spawnProcess } : {}),
  };
}

/** TS adapter yol normalizasyonu — aynı reddiyeler, aynı hata kodları. */
function normalizeRelativePath(raw: string): string
{
  const posix = raw.replace(/\\/g, "/");
  if (posix.startsWith("/") || /^[a-zA-Z]:/.test(posix))
  {
    throw new DomainError(
      "adapter/absolute-source-path",
      `Absolute source paths are not accepted: ${raw}`,
    );
  }

  for (const segment of posix.split("/"))
  {
    if (segment.length === 0 || segment === ".")
    {
      throw new DomainError(
        "adapter/invalid-source-path",
        `Source path contains an empty or invalid segment: ${raw}`,
      );
    }

    if (segment === "..")
    {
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
  entries: ReadonlyArray<{ readonly relativePath: string; readonly content: string; readonly sourceHash: string }>,
  reason: string,
  stderr: string,
  skipped: string[],
): RoslynAdapterResult
{
  const warningLines = [
    `${reason} — fell back to L0/L1 file-level facts`,
    ...(stderr.trim().length > 0
      ? [`worker stderr: ${stderr.trim().slice(0, 200)}`]
      : []),
    ...skipped,
  ];
  // Açık warning ayrıca stderr'e loglanır (MCP stdout temizlik kuralı).
  console.error(`[csharp-roslyn-adapter] ${warningLines[0] ?? reason}`);

  return {
    analyzerId: CSHARP_ROSLYN_ADAPTER_ID,
    analyzerVersion: CSHARP_ROSLYN_ADAPTER_VERSION,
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
      language: "csharp",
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

export async function analyzeCSharpWorkspace(
  input: AnalyzeCSharpWorkspaceInput & CommitBuildInputsField,
): Promise<RoslynAdapterResult>
{
  const { workspaceId, files } = input;
  if (workspaceId.trim().length === 0)
  {
    throw new DomainError("adapter/empty-workspace-id", "workspaceId must not be empty");
  }

  // 1) Girdi normalizasyonu (sıralı, çakışmasız — deterministik istek).
  const seen = new Set<string>();
  const entries: Array<{
    relativePath: string;
    content: string;
    sourceHash: string;
  }> = [];
  for (const file of files)
  {
    const relativePath = normalizeRelativePath(file.path);
    if (seen.has(relativePath))
    {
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

  // 1.5) Read-only NuGet `obj/project.assets.json` referenceDirs discovery (bounded, symlink/UNC-safe).
  const mergedRefDirs = new Set<string>();
  const nugetWarnings: string[] = [];
  // Commit analysis (buildInputs): the project files come from the commit, and
  // the working tree's restore output counts only where it matches them.
  const commitSource =
    input.buildInputs === undefined ? undefined : createMemoryProjectFileSource(input.buildInputs);
  if (input.rootDir !== undefined)
  {
    const discovered =
      commitSource === undefined
        ? discoverNugetReferenceDirs(input.rootDir)
        : discoverCommitNugetReferenceDirs(input.rootDir, commitSource);
    for (const dir of discovered.referenceDirs)
    {
      mergedRefDirs.add(dir);
    }
    nugetWarnings.push(...discovered.warnings);
  }
  if (input.referenceDirs !== undefined)
  {
    for (const rawDir of input.referenceDirs)
    {
      if (mergedRefDirs.size >= MAX_NUGET_REFERENCE_DIRS) break;
      const safeDir = validateSafeLocalDirectory(rawDir);
      if (safeDir !== null)
      {
        mergedRefDirs.add(safeDir);
      }
    }
  }
  const referenceDirs = [...mergedRefDirs]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_NUGET_REFERENCE_DIRS);

  // 1.6) Read-only MSBuild project model (.csproj + Directory.Build.props inside
  //      rootDir): one compilation per project with the SDK's implicit global
  //      usings, Using items and ProjectReference closure (project-model.ts).
  const sourcePaths = entries.map((entry) => entry.relativePath);
  const projectModel =
    commitSource !== undefined
      ? resolveCSharpProjectsFrom(commitSource, sourcePaths)
      : input.rootDir !== undefined
        ? resolveCSharpProjects(input.rootDir, sourcePaths)
        : { projects: [], warnings: [] };

  const options = resolveOptions(input.options, entries.length, projectModel.projects.length);
  const request = {
    id: `analyze:${workspaceId}`,
    type: "analyze",
    protocolVersion: "1",
    files: entries.map((entry) => ({
      path: entry.relativePath,
      content: entry.content,
    })),
    ...(referenceDirs.length > 0 ? { referenceDirs } : {}),
    ...(projectModel.projects.length > 0 ? { projects: projectModel.projects } : {}),
  };

  const outcome: WorkerRunOutcome = await runWorkerAnalyze({
    dotnetCommand: options.dotnetCommand,
    workerDllPath: options.workerDllPath,
    ...(input.rootDir !== undefined ? { untrustedRoots: [input.rootDir] } : {}),
    requestPayload: request,
    requestTimeoutMs: options.requestTimeoutMs,
    responseMaxChars: options.responseMaxChars,
    ...(options.spawnProcess !== undefined
      ? { spawnProcess: options.spawnProcess }
      : {}),
  });

  const skipped: string[] = [...nugetWarnings, ...projectModel.warnings];
  if (outcome.status === "ok")
  {
    const mapped = mapWorkerResponse(
      outcome.response,
      request.id,
      skipped,
      nodeSpanSources(entries),
    );
    if (mapped !== null)
    {
      return {
        analyzerId: CSHARP_ROSLYN_ADAPTER_ID,
        analyzerVersion: CSHARP_ROSLYN_ADAPTER_VERSION,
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

  // 2) Graceful fallback — motor çökmez; L0/L1 + explicit warning.
  // Denetim bulgusu 9: worker'ın PROTOCOL.md §4'e UYGUN status:"error"
  // yanıtı (LIMIT_EXCEEDED vb.) "sözleşmeye aykırı" DEĞİLDİR — istek
  // reddidir; gerekçe metni bunu dürüstçe ayırt eder (ayrıntı warnings'te).
  const isWorkerRejection =
    outcome.status === "ok" &&
    skipped.some((line) => line.startsWith("worker error"));
  const reason =
    outcome.status === "ok"
      ? isWorkerRejection
        ? 'Roslyn worker rejected the request (worker status:"error"); details are in the warnings'
        : "Roslyn worker unavailable (the response violates the protocol)"
      : `Roslyn worker unavailable (${outcome.detail})`;
  return fallbackResult(entries, reason, outcome.stderr, skipped);
}
