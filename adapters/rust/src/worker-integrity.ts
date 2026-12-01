/**
 * Worker binary source fingerprinting and integrity sidecar verification —
 * @causoryn/adapter-rust (Task 1.1).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  hashRegularFileNoFollow,
  readRegularFileBytesNoFollow,
  untrustedFileReason,
  type FileIdentity,
} from "./file-integrity.js";

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const INTEGRITY_META_MAX_BYTES = 64 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface RustWorkerIntegrityRecord {
  readonly sourceFingerprint: string;
  readonly binarySha256: string;
}

/** Önbellekteki worker binary'si için yan-dosya bütünlük kaydı yolu. */
export function rustWorkerIntegrityPath(binaryPath: string): string {
  return `${binaryPath}.sha256.json`;
}

export function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch {
    return null;
  }
}

function collectSortedRsFiles(srcDir: string): string[] {
  const results: string[] = [];
  const walk = (currentDir: string, relPrefix: string): void => {
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(currentDir, entry.name);
      const relPosix =
        relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile() && entry.name.endsWith(".rs")) {
        results.push(relPosix);
      }
    }
  };
  walk(srcDir, "");
  results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return results;
}

/**
 * Rust worker kaynağının deterministik SHA-256 parmak izini hesaplar:
 * Cargo.toml + Cargo.lock + sıralı src/**\/*.rs. Manifest yoksa null döner.
 */
export function computeRustWorkerSourceFingerprint(
  manifestPath: string,
): string | null {
  const cargoToml = readRegularFileBytesNoFollow(manifestPath);
  if (cargoToml === null) {
    return null;
  }
  const workerRoot = dirname(manifestPath);
  const hash = createHash("sha256");
  hash.update("Cargo.toml\0");
  hash.update(String(cargoToml.length));
  hash.update("\0");
  hash.update(cargoToml);

  const cargoLock = readRegularFileBytesNoFollow(join(workerRoot, "Cargo.lock"));
  if (cargoLock !== null) {
    hash.update("Cargo.lock\0");
    hash.update(String(cargoLock.length));
    hash.update("\0");
    hash.update(cargoLock);
  } else {
    hash.update("Cargo.lock:absent\0");
  }

  const srcDir = join(workerRoot, "src");
  for (const relPosix of collectSortedRsFiles(srcDir)) {
    const rsBytes = readRegularFileBytesNoFollow(
      join(srcDir, ...relPosix.split("/")),
    );
    if (rsBytes === null) {
      return null;
    }
    hash.update(`src/${relPosix}\0`);
    hash.update(String(rsBytes.length));
    hash.update("\0");
    hash.update(rsBytes);
  }

  return hash.digest("hex");
}

/** Bütünlük yan-dosyasını (<binaryPath>.sha256.json) atomik yazar. */
export function writeRustWorkerIntegrityMetadata(
  binaryPath: string,
  record: RustWorkerIntegrityRecord,
): void {
  const metaPath = rustWorkerIntegrityPath(binaryPath);
  const tmpPath = `${metaPath}.tmp.${String(process.pid)}.${randomBytes(6).toString("hex")}`;
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    writeFileSync(fd, payload, "utf8");
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, metaPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

/**
 * Önbellekteki binary'yi çalıştırmadan önce doğrular:
 * 1) lstatSync düzenli dosya kontrolü (symlink reddi), exactly one hard link
 *    and, on POSIX, owned by the current user and not group/other-writable
 *    (the same rules apply to the pin file),
 * 2) O_NOFOLLOW binary SHA-256 hesabı (the identity of the hashed file is
 *    returned so the caller can re-check it right before the spawn),
 * 3) <binaryPath>.sha256.json regular-file + O_NOFOLLOW okuması,
 * 4) sourceFingerprint VE binarySha256 birebir eşleşmesi.
 */
export function verifyRustWorkerBinaryIntegrity(
  binaryPath: string,
  expectedSourceFingerprint: string | null,
): { readonly valid: boolean; readonly reason: string; readonly identity?: FileIdentity } {
  if (expectedSourceFingerprint === null) {
    return {
      valid: false,
      reason: "sourceFingerprint could not be computed (Cargo.toml missing or unreadable)",
    };
  }
  const st = lstatOrNull(binaryPath);
  if (st === null) {
    return { valid: false, reason: "worker binary does not exist" };
  }
  const binaryProblem = untrustedFileReason(st, "worker binary");
  if (binaryProblem !== null) {
    return { valid: false, reason: binaryProblem };
  }
  const hashed = hashRegularFileNoFollow(binaryPath);
  if (hashed === null) {
    return {
      valid: false,
      reason: "worker binary could not be verified with O_NOFOLLOW",
    };
  }
  const actualBinarySha256 = hashed.sha256;
  const metaPath = rustWorkerIntegrityPath(binaryPath);
  const metaStat = lstatOrNull(metaPath);
  const metaProblem =
    metaStat === null ? null : untrustedFileReason(metaStat, "integrity sidecar file (.sha256.json)");
  if (metaProblem !== null) {
    return { valid: false, reason: metaProblem };
  }
  const metaRaw = readRegularFileBytesNoFollow(
    metaPath,
    INTEGRITY_META_MAX_BYTES,
  );
  if (metaRaw === null) {
    return {
      valid: false,
      reason: "integrity sidecar file (.sha256.json) is missing or not a regular file",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(metaRaw.toString("utf8"));
  } catch {
    return {
      valid: false,
      reason: "integrity sidecar file (.sha256.json) is not valid JSON",
    };
  }
  if (!isRecord(parsed)) {
    return {
      valid: false,
      reason: "integrity sidecar file (.sha256.json) has an invalid schema",
    };
  }
  const recordedSource = parsed["sourceFingerprint"];
  const recordedBinary = parsed["binarySha256"];
  if (
    typeof recordedSource !== "string" ||
    !HEX_SHA256_RE.test(recordedSource) ||
    typeof recordedBinary !== "string" ||
    !HEX_SHA256_RE.test(recordedBinary)
  ) {
    return {
      valid: false,
      reason: "integrity sidecar file contains an invalid SHA-256 field",
    };
  }
  if (recordedSource !== expectedSourceFingerprint) {
    return {
      valid: false,
      reason: "sourceFingerprint mismatch (the worker source changed)",
    };
  }
  if (recordedBinary !== actualBinarySha256) {
    return {
      valid: false,
      reason: "binarySha256 mismatch (tampered or corrupted binary)",
    };
  }
  return { valid: true, reason: "", identity: hashed.identity };
}
