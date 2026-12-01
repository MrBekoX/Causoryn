import { existsSync } from "node:fs";
import path, { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { canonicalJson, sha256Hex, utf8Encode, type JsonValue } from "@causoryn/domain";
import type { GraphRepository, IndexingAdaptersPort } from "@causoryn/domain/ports";
import type { WorkspacePolicyConfig } from "@causoryn/workspace";

import type {
  GoIndexSettings,
  PythonIndexSettings,
  RoslynAdapterSettings,
  RustIndexSettings,
} from "./fingerprint.js";
import type {
  AnalyzeCSharpFunction,
  CsharpIndexOptions,
  GoIndexOptions,
  IndexLimits,
  IndexServiceOptions,
  IndexWorkerServiceConfig,
  PythonIndexOptions,
  RustIndexOptions,
} from "./index-service-types.js";

/**
 * Dinamik sidecar asset kökü çözümleyicisi:
 * 1) CAUSORYN_ASSET_ROOT ortam değişkeni doluysa mutlak yolunu döner,
 * 2) import.meta.url dizininden yukarı 0..4 ata dizinde native/python-worker/worker.py
 *    arar (monorepo derinlik-3 ve paketlenmiş bundle derinlik-1 düzenleri),
 * 3) bulunamazsa 3-seviye üst ata dizine geri düşer.
 */
export function resolveIndexingAssetRoot(callerModuleUrl: string): string {
  const envAssetRoot = process.env["CAUSORYN_ASSET_ROOT"]?.trim();
  if (envAssetRoot !== undefined && envAssetRoot.length > 0) {
    return path.resolve(envAssetRoot);
  }
  const startDir = dirname(fileURLToPath(callerModuleUrl));
  let current = startDir;
  for (let depth = 0; depth <= 4; depth += 1) {
    if (existsSync(join(current, "native", "python-worker", "worker.py"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return dirname(dirname(dirname(startDir)));
}

export function computeIndexConfigHash(
  workspaceId: string,
  limits: IndexLimits,
  policyConfig: WorkspacePolicyConfig,
): string {
  const hashInput: JsonValue = {
    workspaceId,
    maxFiles: limits.maxFiles,
    allowRoots: [...policyConfig.allowRoots],
    ignore: [...policyConfig.ignore],
    extraIgnore: [...policyConfig.extraIgnore],
    binaryExtensions: [...policyConfig.binaryExtensions],
    extensionFilterMode: policyConfig.extensionFilterMode,
    allowedExtensions: [...policyConfig.allowedExtensions],
    maxFileBytes: policyConfig.maxFileBytes,
    // F44: only a repository with core.ignorecase changes the hash (its
    // .gitignore patterns then match other letter cases); every other
    // configuration keeps the hash it had.
    ...(policyConfig.gitignoreIgnoreCase ? { gitignoreIgnoreCase: true } : {}),
  };
  return sha256Hex(utf8Encode(canonicalJson(hashInput)));
}

export interface ResolvedAdapterSettings {
  readonly csharpSettings: RoslynAdapterSettings;
  readonly pythonSettings: PythonIndexSettings;
  readonly goSettings: GoIndexSettings;
  readonly rustSettings: RustIndexSettings;
  readonly hasExplicitRustWorkerDir: boolean;
  readonly analyzeCSharpFn: AnalyzeCSharpFunction;
  readonly hasCustomCsharpStub: boolean;
}

export function resolveAdapterSettings(
  options: IndexServiceOptions,
  adapters: IndexingAdaptersPort,
  assetRoot: string,
): ResolvedAdapterSettings {
  // Etkin C# ayarları: açık option > ortam değişkeni (worker DLL yolu) >
  // düz paketlenmiş DLL > B1 build çıktısı varsayılanı. Ortam değişkeni
  // kuralı adapter ile aynıdır (CAUSORYN_ROSLYN_WORKER_DLL) — fingerprint
  // gerçekten kullanılan DLL yolunu yansıtır.
  const envWorkerDll = process.env["CAUSORYN_ROSLYN_WORKER_DLL"];
  let defaultWorkerDll: string;
  if (envWorkerDll !== undefined && envWorkerDll.trim().length > 0) {
    defaultWorkerDll = envWorkerDll;
  } else {
    const flatWorkerDll = join(
      assetRoot,
      "native",
      "roslyn-worker",
      "Causoryn.RoslynWorker.dll",
    );
    defaultWorkerDll = existsSync(flatWorkerDll)
      ? flatWorkerDll
      : join(assetRoot, adapters.csharp.workerDllRelativePath);
  }
  const csharpOptions = options.csharp ?? {};
  const hasCustomCsharpStub = csharpOptions.analyzeCSharp !== undefined;
  const csharpSettings: RoslynAdapterSettings = {
    dotnetCommand: csharpOptions.dotnetCommand ?? adapters.csharp.defaultDotnetCommand,
    requestTimeoutMs: csharpOptions.requestTimeoutMs ?? adapters.csharp.defaultRequestTimeoutMs,
    workerDllPath: csharpOptions.workerDllPath ?? defaultWorkerDll,
  };
  // Yalnızca test enjeksiyonu; opts fingerprint hash'ine girmez.
  const analyzeCSharpFn: AnalyzeCSharpFunction =
    csharpOptions.analyzeCSharp ??
    ((input) => adapters.csharp.analyzeWorkspace(input));

  // M2: Python/Go/Rust etkin ayarları — açık option > ortam değişkeni
  // (adapter override kuralıyla aynı) > adapter varsayılanı. Ortam
  // değişkeni adları adapter'ların default çözümlemesiyle birebir:
  // CAUSORYN_PYTHON_WORKER_SCRIPT, CAUSORYN_GO_WORKER_BIN,
  // CAUSORYN_GO_WORKER_DIR, CAUSORYN_RUST_WORKER_DIR (rust default'u
  // adapter'ın defaultWorkerDir'iyle çözülür). Fingerprint, GERÇEKTEN
  // kullanılan yolları taşır.
  const pythonOptions = options.python ?? {};
  const envPythonScript = process.env["CAUSORYN_PYTHON_WORKER_SCRIPT"];
  const pythonSettings: PythonIndexSettings = {
    // defaultPythonCommand selects the adapter's default resolution (python3, then
    // python on POSIX; python on win32); an explicit pythonCommand is used as-is.
    pythonCommand: pythonOptions.pythonCommand ?? adapters.python.defaultPythonCommand,
    requestTimeoutMs:
      pythonOptions.requestTimeoutMs ?? adapters.python.defaultRequestTimeoutMs,
    workerScriptPath:
      pythonOptions.workerScriptPath ??
      (envPythonScript !== undefined && envPythonScript.trim().length > 0
        ? envPythonScript
        : join(assetRoot, adapters.python.workerScriptRelativePath)),
    responseMaxChars: adapters.python.defaultResponseMaxChars,
  };

  const goOptions = options.go ?? {};
  const envGoWorkerBin = process.env["CAUSORYN_GO_WORKER_BIN"];
  const envGoWorkerDir = process.env["CAUSORYN_GO_WORKER_DIR"];
  const goSettings: GoIndexSettings = {
    goBinaryPath: goOptions.goBinaryPath ?? adapters.go.defaultGoBinaryPath,
    goWorkerBinaryPath:
      goOptions.goWorkerBinaryPath ??
      (envGoWorkerBin !== undefined && envGoWorkerBin.trim().length > 0 ? envGoWorkerBin : ""),
    workerDir:
      goOptions.workerDir ??
      (envGoWorkerDir !== undefined && envGoWorkerDir.trim().length > 0
        ? envGoWorkerDir
        : join(assetRoot, adapters.go.workerDirRelativePath)),
    requestTimeoutMs: goOptions.requestTimeoutMs ?? adapters.go.defaultRequestTimeoutMs,
  };

  const rustOptions = options.rust ?? {};
  const hasExplicitRustWorkerDir =
    rustOptions.workerDir !== undefined ||
    Boolean(process.env["CAUSORYN_RUST_WORKER_DIR"]?.trim());
  const rustSettings: RustIndexSettings = {
    workerDir: rustOptions.workerDir ?? adapters.rust.defaultWorkerDir(),
    workerBinaryName: adapters.rust.workerBinaryName,
    cargoHomeDir: rustOptions.cargoHomeDir ?? "",
    requestTimeoutMs: rustOptions.requestTimeoutMs ?? adapters.rust.defaultRequestTimeoutMs,
    responseMaxChars: adapters.rust.defaultResponseMaxChars,
    cargoBuildTimeoutMs:
      rustOptions.cargoBuildTimeoutMs ?? adapters.rust.defaultCargoBuildTimeoutMs,
  };

  return {
    csharpSettings,
    pythonSettings,
    goSettings,
    rustSettings,
    hasExplicitRustWorkerDir,
    analyzeCSharpFn,
    hasCustomCsharpStub,
  };
}

export function buildWorkerServiceConfig(input: {
  readonly repository: GraphRepository;
  readonly workspaceId: string;
  readonly policyConfig: WorkspacePolicyConfig;
  readonly limits: IndexLimits;
  readonly hasCustomCsharpStub: boolean;
  readonly hasCustomPidLiveness: boolean;
  readonly hasInventorySource: boolean;
  readonly rawCsharpOptions: CsharpIndexOptions | undefined;
  readonly rawPythonOptions: PythonIndexOptions | undefined;
  readonly rawGoOptions: GoIndexOptions | undefined;
  readonly rawRustOptions: RustIndexOptions | undefined;
  readonly tolerateConcurrentPublishRace: boolean;
  readonly hostLabel: string | undefined;
  readonly leaseTtlMs: number;
  readonly leaseHeartbeatIntervalMs: number;
  readonly processInstanceId: string;
  readonly peerWaitTimeoutMs: number;
  readonly leaseStaleCeilingMs: number | undefined;
}): IndexWorkerServiceConfig | undefined {
  if (
    input.hasCustomCsharpStub ||
    input.hasCustomPidLiveness ||
    input.hasInventorySource
  ) {
    return undefined;
  }
  const repoDbPath = (input.repository as { readonly dbPath?: unknown }).dbPath;
  const dbPath =
    typeof repoDbPath === "string" &&
    repoDbPath.trim().length > 0 &&
    repoDbPath !== ":memory:"
      ? repoDbPath
      : undefined;
  const rawCs = input.rawCsharpOptions;
  const csharpConfig =
    rawCs === undefined
      ? undefined
      : {
          ...(rawCs.dotnetCommand === undefined
            ? {}
            : { dotnetCommand: rawCs.dotnetCommand }),
          ...(rawCs.requestTimeoutMs === undefined
            ? {}
            : { requestTimeoutMs: rawCs.requestTimeoutMs }),
          ...(rawCs.workerDllPath === undefined
            ? {}
            : { workerDllPath: rawCs.workerDllPath }),
        };
  return {
    ...(dbPath === undefined ? {} : { dbPath }),
    workspaceId: input.workspaceId,
    policyConfig: {
      allowRoots: [...input.policyConfig.allowRoots],
      ignore: [...input.policyConfig.ignore],
      extraIgnore: [...input.policyConfig.extraIgnore],
      gitignorePatterns: [...input.policyConfig.gitignorePatterns],
      gitignoreIgnoreCase: input.policyConfig.gitignoreIgnoreCase,
      binaryExtensions: [...input.policyConfig.binaryExtensions],
      extensionFilterMode: input.policyConfig.extensionFilterMode,
      allowedExtensions: [...input.policyConfig.allowedExtensions],
      maxFileBytes: input.policyConfig.maxFileBytes,
    },
    limits: { maxFiles: input.limits.maxFiles },
    ...(csharpConfig === undefined ? {} : { csharp: csharpConfig }),
    ...(input.rawPythonOptions === undefined ? {} : { python: { ...input.rawPythonOptions } }),
    ...(input.rawGoOptions === undefined ? {} : { go: { ...input.rawGoOptions } }),
    ...(input.rawRustOptions === undefined ? {} : { rust: { ...input.rawRustOptions } }),
    tolerateConcurrentPublishRace: input.tolerateConcurrentPublishRace,
    ...(input.hostLabel === undefined ? {} : { hostLabel: input.hostLabel }),
    leaseTtlMs: input.leaseTtlMs,
    leaseHeartbeatIntervalMs: input.leaseHeartbeatIntervalMs,
    processInstanceId: input.processInstanceId,
    peerWaitTimeoutMs: input.peerWaitTimeoutMs,
    ...(input.leaseStaleCeilingMs === undefined
      ? {}
      : { leaseStaleCeilingMs: input.leaseStaleCeilingMs }),
  };
}
