/**
 * Safe file mutations, atomic backups, skill removal, install-record checks,
 * and staged-runtime cleanup helpers for `causoryn setup`.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";

import {
  assertPrivateDirectory,
  assertPrivateTree,
  assertSafeWritePath,
  copyFileNoClobber,
  isFreeOfLinkedComponents,
  publishFileNoClobber,
  readRegularFileText,
  removeTreeNoFollow,
  writeExclusiveFile,
  type TreeIdentity,
} from "./fs-guard.js";
import {
  getClaudeConfigFilePath,
  isPlainObject,
  normalizePathSlashes,
  type ExtendedSetupOptions,
  type FileRemoveInstruction,
  type FileWriteInstruction,
  type PlannedExecution,
} from "./setup-paths.js";
import {
  sha256OfText,
  SKILL_FILE_MAX_BYTES,
  SKILL_INSTALL_RECORD_FILE,
  type SkillInstallRecord,
} from "./skill-ownership.js";
import { readCodexMcpServer } from "./toml-patch.js";
import {
  CausorynCliError,
  type CausorynCliErrorCode,
  type DirectoryOwnershipProbe,
} from "./types.js";

export function assertRegularOrAbsentTarget(filePath: string): boolean {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw new CausorynCliError(
      "cli/io-error",
      `Could not read the target file status (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new CausorynCliError(
      "cli/io-error",
      `Refusing to write through a symbolic link for security reasons (CWE-59): ${filePath}`,
    );
  }
  if (!st.isFile()) {
    throw new CausorynCliError(
      "cli/io-error",
      `The target path is not a regular file: ${filePath}`,
    );
  }
  return true;
}

export function assertConfigAndBackupTargetsSafe(targetPath: string): boolean {
  const existed = assertRegularOrAbsentTarget(targetPath);
  assertRegularOrAbsentTarget(`${targetPath}.causoryn.backup`);
  return existed;
}

/** SHA-256 of the regular file at `filePath` ("absent" / "other" when missing / unreadable). */
export function currentFileSha256(filePath: string): string {
  const read = readRegularFileText(filePath, SKILL_FILE_MAX_BYTES);
  if (read.kind === "missing") return "absent";
  return read.kind === "ok" ? sha256OfText(read.text) : "other";
}

export function changedWhileRunningError(filePath: string): CausorynCliError {
  return new CausorynCliError(
    "cli/io-error",
    `${filePath} changed while setup was running, so it was left as it is. Run setup again.`,
  );
}

/** Verifies every planned skill write/removal still matches what was inspected during planning. */
export function assertPlannedSkillFilesUnchanged(plan: PlannedExecution): void {
  for (const writeOp of plan.writes) {
    if (writeOp.expectedCurrentSha256 === undefined) continue;
    if (currentFileSha256(writeOp.targetPath) !== (writeOp.expectedCurrentSha256 ?? "absent")) {
      throw changedWhileRunningError(writeOp.targetPath);
    }
  }
  for (const removal of plan.removals) {
    const skillFile = removal.mode === "skill-dir" ? path.join(removal.targetPath, "SKILL.md") : removal.targetPath;
    if (currentFileSha256(skillFile) !== removal.expectedSha256) {
      throw changedWhileRunningError(skillFile);
    }
  }
}

/** Executes one planned skill removal, re-validating it first (no link is followed). */
export function removeInstalledSkill(removal: FileRemoveInstruction, trustedBases: readonly string[]): void {
  const skillDir = removal.mode === "skill-dir" ? removal.targetPath : path.dirname(removal.targetPath);
  const skillFile = path.join(skillDir, "SKILL.md");
  let dirStat;
  try {
    dirStat = lstatSync(skillDir);
  } catch {
    return;
  }
  if (!dirStat.isDirectory() || !isFreeOfLinkedComponents(skillDir, trustedBases, { includeTarget: true })) return;
  if (currentFileSha256(skillFile) !== removal.expectedSha256) return;
  unlinkSync(skillFile);
  if (removal.mode === "skill-dir") {
    try {
      rmdirSync(skillDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY" && (err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
  }
}

/** True when the persistent runtime directory is a real directory staged by Causoryn. */
export function isOwnedRuntimeDir(runtimeDir: string, trustedBases: readonly string[]): boolean {
  if (!isFreeOfLinkedComponents(runtimeDir, trustedBases, { includeTarget: true })) return false;
  try {
    if (!lstatSync(runtimeDir).isDirectory()) return false;
    const manifestRead = readRegularFileText(path.join(runtimeDir, "package.json"));
    if (manifestRead.kind !== "ok") return false;
    const manifest: unknown = JSON.parse(manifestRead.text);
    return isPlainObject(manifest) && manifest["name"] === "causoryn";
  } catch {
    return false;
  }
}

function jsonContainsMarker(node: unknown, marker: string): boolean {
  if (typeof node === "string") {
    return normalizePathSlashes(node).includes(marker);
  }
  if (Array.isArray(node)) {
    return node.some((item) => jsonContainsMarker(item, marker));
  }
  if (isPlainObject(node)) {
    return Object.values(node).some((val) => jsonContainsMarker(val, marker));
  }
  return false;
}

export function anyRemainingHostReferencesRuntime(params: {
  readonly homeDir: string;
  readonly codexHomeDir: string;
  readonly claudeConfigDir: string | null;
  readonly runtimeDir: string;
  readonly projectedConfigs: ReadonlyMap<string, string>;
}): boolean {
  const { homeDir, codexHomeDir, claudeConfigDir, runtimeDir, projectedConfigs } = params;
  const runtimeMarker = normalizePathSlashes(path.resolve(runtimeDir));

  const readEffective = (filePath: string): string | null => {
    const resolved = path.resolve(filePath);
    if (projectedConfigs.has(resolved)) {
      return projectedConfigs.get(resolved) ?? null;
    }
    if (!existsSync(resolved)) return null;
    try {
      return readFileSync(resolved, "utf8");
    } catch {
      return null;
    }
  };

  const jsonFiles = [
    path.join(homeDir, ".gemini", "config", "mcp_config.json"),
    path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
    getClaudeConfigFilePath(homeDir, claudeConfigDir),
    path.join(homeDir, ".zcode", "cli", "config.json"),
  ];

  for (const jsonPath of jsonFiles) {
    const raw = readEffective(jsonPath);
    if (raw === null) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (jsonContainsMarker(parsed, runtimeMarker)) {
        return true;
      }
    } catch {
      if (normalizePathSlashes(raw).includes(runtimeMarker)) {
        return true;
      }
    }
  }

  const codexTomlRaw = readEffective(path.join(codexHomeDir, "config.toml"));
  if (codexTomlRaw !== null) {
    try {
      const parsed = readCodexMcpServer(codexTomlRaw);
      if (parsed !== null) {
        const joined = [parsed.command, ...parsed.args].map(normalizePathSlashes).join(" ");
        if (joined.includes(runtimeMarker)) return true;
      }
    } catch {
      if (normalizePathSlashes(codexTomlRaw).includes(runtimeMarker)) return true;
    }
  }

  return false;
}

function atomicWriteFile(
  destPath: string,
  data: string | Buffer,
  mode: number,
  suffix: string,
  renameFn: typeof renameSync = renameSync,
): void {
  const tmpPath = `${destPath}.causoryn.${suffix}.tmp`;
  let renamed = false;
  try {
    writeExclusiveFile(tmpPath, data, mode);
    if (process.platform !== "win32") {
      chmodSync(tmpPath, mode);
    }
    renameFn(tmpPath, destPath);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Best-effort cleanup of temp file on write/rename failure.
      }
    }
  }
}

function writeFileNoClobber(
  destPath: string,
  data: Buffer,
  mode: number,
  suffix: string,
  publish: (tmpPath: string, destPath: string) => boolean = publishFileNoClobber,
): boolean {
  const tmpPath = `${destPath}.${suffix}.tmp`;
  try {
    writeExclusiveFile(tmpPath, data, mode);
    if (process.platform !== "win32") {
      chmodSync(tmpPath, mode);
    }
    return publish(tmpPath, destPath);
  } finally {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort cleanup of the temporary backup file.
    }
  }
}

export function writeFileAtomicWithBackup(
  instruction: FileWriteInstruction,
  trustedBases: readonly string[],
  renameFn: typeof renameSync = renameSync,
): void {
  const { targetPath, content, createBackup, defaultMode = 0o600, dirMode, expectedCurrentSha256 } = instruction;
  const parentDir = path.dirname(targetPath);
  assertSafeWritePath(targetPath, trustedBases);
  mkdirSync(parentDir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
  assertSafeWritePath(targetPath, trustedBases);

  const existed = assertRegularOrAbsentTarget(targetPath);
  const originalBytes = existed ? readFileSync(targetPath) : null;
  if (originalBytes !== null && originalBytes.equals(Buffer.from(content, "utf8"))) {
    return;
  }
  if (
    expectedCurrentSha256 !== undefined &&
    (originalBytes === null
      ? expectedCurrentSha256 !== null
      : sha256OfText(originalBytes.toString("utf8")) !== expectedCurrentSha256)
  ) {
    throw changedWhileRunningError(targetPath);
  }

  const effectiveMode = existed ? (statSync(targetPath).mode & 0o777) || defaultMode : defaultMode;
  const nonce = randomBytes(4).toString("hex");
  const suffix = `${String(process.pid)}-${String(Date.now())}-${nonce}`;

  if (expectedCurrentSha256 === null && originalBytes === null) {
    if (!writeFileNoClobber(targetPath, Buffer.from(content, "utf8"), effectiveMode, `new-${suffix}`, copyFileNoClobber)) {
      throw changedWhileRunningError(targetPath);
    }
    return;
  }

  if (createBackup && existed && originalBytes !== null) {
    const primaryBackupPath = `${targetPath}.causoryn.backup`;
    const primaryBackupExisted = assertRegularOrAbsentTarget(primaryBackupPath);
    const wrotePrimary =
      !primaryBackupExisted &&
      writeFileNoClobber(primaryBackupPath, originalBytes, effectiveMode, `bk-${suffix}`);
    if (!wrotePrimary) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const secondaryBackupPath = `${targetPath}.causoryn.${stamp}-${nonce}.backup`;
      assertRegularOrAbsentTarget(secondaryBackupPath);
      if (!writeFileNoClobber(secondaryBackupPath, originalBytes, effectiveMode, `bk2-${suffix}`)) {
        throw new CausorynCliError(
          "cli/io-error",
          `Refusing to overwrite an existing backup file: ${secondaryBackupPath}`,
        );
      }
    }
  }

  atomicWriteFile(targetPath, content, effectiveMode, suffix, renameFn);
}

/** Causoryn's skill install record (CAU-10). */
export function getSkillInstallRecordPath(homeDir: string): string {
  return path.join(homeDir, ".causoryn", SKILL_INSTALL_RECORD_FILE);
}

export function describeUnusableRecord(homeDir: string, record: SkillInstallRecord, recordTrusted: boolean): string | null {
  const recordPath = getSkillInstallRecordPath(homeDir);
  if (!recordTrusted) {
    return `the skill install record ${recordPath} is below a link (or a path component that is not a directory)`;
  }
  if (record.state === "unreadable") {
    return `the skill install record ${recordPath} could not be read (it is not a regular file of at most 1 MiB)`;
  }
  if (record.state === "malformed") {
    return `the skill install record ${recordPath} could not be read (it is not in a format this version of Causoryn understands)`;
  }
  return null;
}

export function isPrivateOrAbsentDirectory(dir: string, probe: DirectoryOwnershipProbe | undefined): boolean {
  try {
    lstatSync(dir);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  try {
    assertPrivateDirectory(dir, "cli/io-error", probe);
    return true;
  } catch {
    return false;
  }
}

export function assertPrivateIfPresent(
  dir: string,
  code: CausorynCliErrorCode,
  probe: DirectoryOwnershipProbe | undefined,
): void {
  try {
    lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  assertPrivateDirectory(dir, code, probe);
}

export function removeRecordFile(recordPath: string): void {
  let st;
  try {
    st = lstatSync(recordPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (!st.isFile()) {
    throw new CausorynCliError("cli/io-error", `The skill install record is not a regular file: ${recordPath}`);
  }
  unlinkSync(recordPath);
}

function runtimeCleanupSkipped(runtimeDir: string, err: unknown, chmodCommand: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const reason = message.replace(/\s*(?:Restrict it with|Remove it or give it to).*$/s, "");
  const action = /writable by other users/.test(message)
    ? `Run \`${chmodCommand}\` and then \`causoryn setup --uninstall\` again, or remove ${runtimeDir} yourself once you have checked it.`
    : `Check it, then remove ${runtimeDir} yourself.`;
  return `Staged Runtime Cleanup: skipped, the runtime at ${runtimeDir} was left in place. ${reason} ${action}`;
}

/** Removes the staged runtime tree only when `~/.causoryn` and all runtime dirs are private (F39). */
export function removeStagedRuntime(runtimeDir: string, options: ExtendedSetupOptions): string | undefined {
  const causorynDir = path.dirname(runtimeDir);
  let identities: ReadonlyMap<string, TreeIdentity>;
  try {
    assertPrivateDirectory(causorynDir, "cli/io-error", options.directoryProbe);
  } catch (err) {
    return runtimeCleanupSkipped(runtimeDir, err, `chmod go-w ${causorynDir}`);
  }
  try {
    identities = assertPrivateTree(runtimeDir, "cli/io-error", options.directoryProbe, options.treeRemovalFs);
  } catch (err) {
    return runtimeCleanupSkipped(runtimeDir, err, `chmod -R go-w ${runtimeDir}`);
  }
  removeTreeNoFollow(runtimeDir, {
    expected: identities,
    ...(options.treeRemovalFs === undefined ? {} : { fs: options.treeRemovalFs }),
  });
  return undefined;
}
