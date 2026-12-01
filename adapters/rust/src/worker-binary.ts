/**
 * Rust worker binary resolution, cache verification, and staged rebuild
 * provisioning — @causoryn/adapter-rust.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { isFullyQualifiedPath, isWithinUntrustedRoots } from "@causoryn/sidecar-ipc";
import { isCargoAvailable, isSafeCommandPath } from "./cargo-env.js";
import { buildRustWorkerFromStagedSource } from "./cargo-staged-build.js";
import { preparePrivateDirectory, type FileIdentity } from "./file-integrity.js";
import {
  defaultWorkerManifestPath,
  defaultWritableRustTargetDir,
} from "./types.js";
import {
  computeRustWorkerSourceFingerprint,
  lstatOrNull,
  rustWorkerIntegrityPath,
  verifyRustWorkerBinaryIntegrity,
  writeRustWorkerIntegrityMetadata,
} from "./worker-integrity.js";

export interface WorkerBinaryOptions {
  readonly workerDir: string;
  readonly workerBinaryName: string;
  readonly cargoHomeDir: string | null;
  readonly cargoBuildTimeoutMs: number;
  readonly hasSpawnInjection: boolean;
  readonly hasExplicitWorkerDir: boolean;
  readonly autoBuild: boolean;
}

export interface WorkerBinaryProbe {
  readonly available: boolean;
  readonly workerDir: string;
  readonly detail: string;
  /** Identity of the verified cached binary; re-checked right before the spawn. */
  readonly verifiedIdentity?: FileIdentity;
}

/**
 * Worker binary'sini sağlar ve önbellekteki binary için yürütme öncesi
 * SHA-256 + sourceFingerprint + symlink-reddi bütünlük doğrulaması yapar.
 * On a mismatch the cached binary and its pin are deleted and the worker is
 * rebuilt from a staged crate copy into a FRESH target directory; the new
 * pin is computed from the copied, freshly built bytes (autoBuild=false
 * ise güvenli reddedilir ve L0/L1'e düşülür). A cache directory inside the
 * analyzed workspace is never used (neither executed nor built into).
 */
export async function ensureWorkerBinary(
  options: WorkerBinaryOptions,
  untrustedRoots: readonly string[],
): Promise<WorkerBinaryProbe> {
  const manifestPath = defaultWorkerManifestPath();

  if (options.hasExplicitWorkerDir) {
    const binaryPath = join(options.workerDir, options.workerBinaryName);
    const st = lstatOrNull(binaryPath);
    if (st !== null) {
      if (st.isSymbolicLink() || !st.isFile()) {
        return {
          available: false,
          workerDir: options.workerDir,
          detail: `worker binary is a symlink or not a regular file (rejected): ${binaryPath}`,
        };
      }
      return { available: true, workerDir: options.workerDir, detail: "" };
    }

    if (options.hasSpawnInjection) {
      // Test enjeksiyonu: build yok — sahte süreç senaryosu doğrudan koşar.
      return { available: true, workerDir: options.workerDir, detail: "" };
    }

    // No in-place build for a configured worker directory: building the
    // packaged crate where it lies would let cargo read config files from
    // the directories above it.
    return {
      available: false,
      workerDir: options.workerDir,
      detail: `Rust worker binary not found in the configured worker directory: ${binaryPath} (automatic builds only target the Causoryn build cache)`,
    };
  }

  // hasExplicitWorkerDir === false:
  // 1) Önce asset kökü içindeki <assetRoot>/native/rust-worker/target/debug/<bin> aranır.
  const assetBinaryPath = join(options.workerDir, options.workerBinaryName);
  const assetStat = lstatOrNull(assetBinaryPath);
  if (assetStat !== null) {
    if (assetStat.isSymbolicLink() || !assetStat.isFile()) {
      return {
        available: false,
        workerDir: options.workerDir,
        detail: `packaged Rust worker binary is a symlink or not a regular file (rejected): ${assetBinaryPath}`,
      };
    }
    return { available: true, workerDir: options.workerDir, detail: "" };
  }

  // 2) Yoksa yazılabilir önbellekteki <cacheTargetDir>/debug/<bin> bütünlük doğrulamasıyla kontrol edilir.
  const cacheTargetDir = defaultWritableRustTargetDir();
  const cacheWorkerDir = join(cacheTargetDir, "debug");
  const cacheBinaryPath = join(cacheWorkerDir, options.workerBinaryName);
  if (!isFullyQualifiedPath(cacheTargetDir) || !isSafeCommandPath(cacheTargetDir)) {
    return {
      available: false,
      workerDir: cacheWorkerDir,
      detail: `invalid Rust build cache directory (CAUSORYN_RUST_TARGET_DIR must be a safe absolute path): ${cacheTargetDir}`,
    };
  }
  if (isWithinUntrustedRoots(cacheTargetDir, untrustedRoots)) {
    // A binary and its pin inside the workspace could both be planted, so
    // the cache is neither executed nor built into.
    return {
      available: false,
      workerDir: cacheWorkerDir,
      detail:
        `Rust analyzer unavailable: the Rust build cache directory (${cacheTargetDir}) is inside the analyzed workspace; ` +
        "set CAUSORYN_RUST_TARGET_DIR to a directory outside the workspace",
    };
  }
  // An existing cache (and its debug/ directory) must be private to the
  // current user before anything in it is trusted; it is created privately
  // by the build below.
  for (const dir of [cacheTargetDir, cacheWorkerDir]) {
    if (lstatOrNull(dir) === null) continue;
    const problem = preparePrivateDirectory(dir, false);
    if (problem !== null) {
      return {
        available: false,
        workerDir: cacheWorkerDir,
        detail:
          `Rust analyzer unavailable: the Rust build cache directory cannot be trusted: ${problem}; ` +
          "set CAUSORYN_RUST_TARGET_DIR to a directory owned by the current user",
      };
    }
  }
  const sourceFingerprint = computeRustWorkerSourceFingerprint(manifestPath);
  const cacheStat = lstatOrNull(cacheBinaryPath);

  if (cacheStat !== null) {
    const verification = verifyRustWorkerBinaryIntegrity(
      cacheBinaryPath,
      sourceFingerprint,
    );
    if (verification.valid) {
      return {
        available: true,
        workerDir: cacheWorkerDir,
        detail: "",
        ...(verification.identity !== undefined ? { verifiedIdentity: verification.identity } : {}),
      };
    }
    console.error(
      `[rust-adapter] cached Rust worker binary failed the integrity check (${verification.reason}): ${cacheBinaryPath}`,
    );
    if (!options.autoBuild || options.hasSpawnInjection) {
      return {
        available: false,
        workerDir: cacheWorkerDir,
        detail: `cached Rust worker binary failed the integrity check (${verification.reason})`,
      };
    }
    // Temiz yeniden derleme öncesi kurcalanmış/symlink/bayat binary ve yan-dosya kaldırılır.
    try {
      rmSync(cacheBinaryPath, { force: true });
      rmSync(rustWorkerIntegrityPath(cacheBinaryPath), { force: true });
    } catch {
      return {
        available: false,
        workerDir: cacheWorkerDir,
        detail: `corrupted cached Rust worker binary could not be removed: ${cacheBinaryPath}`,
      };
    }
  } else {
    if (options.hasSpawnInjection) {
      return { available: true, workerDir: cacheWorkerDir, detail: "" };
    }
    if (!options.autoBuild) {
      return {
        available: false,
        workerDir: cacheWorkerDir,
        detail: `Rust worker binary not found and autoBuild is disabled: ${cacheBinaryPath}`,
      };
    }
  }

  // 3) İkisi de yoksa (veya önbellek doğrulaması başarısız olup temizlendiyse)
  //    worker is built from a staged crate copy and copied into the cache.
  if (sourceFingerprint === null) {
    return {
      available: false,
      workerDir: cacheWorkerDir,
      detail: `Rust worker manifest source not found: ${manifestPath}`,
    };
  }
  if (!isCargoAvailable(undefined, { cargoHomeDir: options.cargoHomeDir, untrustedRoots })) {
    return {
      available: false,
      workerDir: cacheWorkerDir,
      detail:
        "cargo not found (PATH and cargo home outside the analyzed workspace) — the Rust worker binary is missing and could not be built",
    };
  }

  const build = await buildRustWorkerFromStagedSource({
    sourceManifestPath: manifestPath,
    cacheRoot: cacheTargetDir,
    destinationBinaryPath: cacheBinaryPath,
    untrustedRoots,
    timeoutMs: options.cargoBuildTimeoutMs,
    cargoHomeDir: options.cargoHomeDir,
  });
  if (!build.ok || build.binarySha256 === null) {
    return { available: false, workerDir: cacheWorkerDir, detail: build.detail };
  }
  // The pin is the hash of the bytes the build produced (computed before
  // they were moved into the cache), never a hash of whatever file is at
  // the destination now; the verification below compares the two.
  const binarySha256 = build.binarySha256;
  try {
    writeRustWorkerIntegrityMetadata(cacheBinaryPath, {
      sourceFingerprint,
      binarySha256,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      available: false,
      workerDir: cacheWorkerDir,
      detail: `worker binary integrity record (.sha256.json) could not be written: ${detail}`,
    };
  }
  const postBuildCheck = verifyRustWorkerBinaryIntegrity(
    cacheBinaryPath,
    sourceFingerprint,
  );
  if (!postBuildCheck.valid) {
    return {
      available: false,
      workerDir: cacheWorkerDir,
      detail: `verification of the freshly built Rust worker binary failed: ${postBuildCheck.reason}`,
    };
  }
  return {
    available: true,
    workerDir: cacheWorkerDir,
    detail: "",
    ...(postBuildCheck.identity !== undefined ? { verifiedIdentity: postBuildCheck.identity } : {}),
  };
}
