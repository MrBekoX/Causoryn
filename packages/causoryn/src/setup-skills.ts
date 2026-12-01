/**
 * Canonical routing skill ownership classification and per-host install/remove
 * planning for `causoryn setup` (CAU-10).
 */
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import path from "node:path";

import { isFreeOfLinkedComponents, readRegularFileText } from "./fs-guard.js";
import { assertRegularOrAbsentTarget, describeUnusableRecord } from "./setup-io.js";
import {
  getHostSkillsDir,
  type FileRemoveInstruction,
  type FileWriteInstruction,
} from "./setup-paths.js";
import {
  classifySkillOwnership,
  sha256OfText,
  SKILL_FILE_MAX_BYTES,
  type SkillInstallRecord,
} from "./skill-ownership.js";
import {
  CANONICAL_SKILL_NAMES,
  CausorynCliError,
  type CanonicalSkillName,
  type HostClientId,
  type SetupAction,
} from "./types.js";

type InstalledSkillState =
  | { readonly state: "absent" }
  | { readonly state: "owned"; readonly onlySkillFile: boolean; readonly sha256: string }
  | { readonly state: "modified" }
  | { readonly state: "foreign"; readonly reason: string };

/** Classifies an installed skill directory without following links. */
function classifyInstalledSkill(
  skillDir: string,
  skillName: CanonicalSkillName,
  shippedContent: string | null,
  trustedBases: readonly string[],
  record: SkillInstallRecord,
): InstalledSkillState {
  let dirStat;
  try {
    dirStat = lstatSync(skillDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
    return { state: "foreign", reason: "could not be inspected" };
  }
  if (!isFreeOfLinkedComponents(skillDir, trustedBases)) {
    return { state: "foreign", reason: "is below a symbolic link or junction" };
  }
  if (dirStat.isSymbolicLink()) {
    return { state: "foreign", reason: "is a symbolic link or junction" };
  }
  if (!dirStat.isDirectory()) {
    return { state: "foreign", reason: "is not a directory" };
  }
  const skillFile = path.join(skillDir, "SKILL.md");
  const skillRead = readRegularFileText(skillFile, SKILL_FILE_MAX_BYTES);
  if (skillRead.kind === "missing") {
    return { state: "foreign", reason: "has no SKILL.md" };
  }
  if (skillRead.kind !== "ok") {
    return { state: "foreign", reason: "has a SKILL.md that is not a regular file of at most 1 MiB" };
  }
  const ownership = classifySkillOwnership({
    skillName,
    filePath: skillFile,
    text: skillRead.text,
    shippedContent,
    record,
  });
  if (ownership === "modified") return { state: "modified" };
  if (ownership === "foreign") {
    return { state: "foreign", reason: "has a SKILL.md that does not belong to Causoryn" };
  }
  const entries = readdirSync(skillDir);
  return {
    state: "owned",
    onlySkillFile: entries.length === 1 && entries[0] === "SKILL.md",
    sha256: sha256OfText(skillRead.text),
  };
}

function readSourceSkillFileSync(srcSkillFile: string): string {
  let fd: number;
  try {
    // O_NOFOLLOW intentionally omitted to support symlinked npm/pnpm installs.
    fd = openSync(srcSkillFile, fsConstants.O_RDONLY);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "EISDIR" || code === "ENOTDIR") {
      throw new CausorynCliError(
        "cli/io-error",
        `Source skill file not found: ${srcSkillFile}`,
      );
    }
    throw new CausorynCliError(
      "cli/io-error",
      `Could not read the source skill file (${srcSkillFile}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new CausorynCliError(
        "cli/io-error",
        `Source skill file not found: ${srcSkillFile}`,
      );
    }
    return readFileSync(fd, "utf8");
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }
}

export function planSkillsForClient(params: {
  readonly homeDir: string;
  readonly claudeConfigDir: string | null;
  readonly client: HostClientId;
  readonly skillsSourceDir: string;
  readonly uninstall: boolean;
  readonly actions: SetupAction[];
  readonly writes: FileWriteInstruction[];
  readonly removals: FileRemoveInstruction[];
  readonly trustedBases: readonly string[];
  readonly record: SkillInstallRecord;
  readonly recordTrusted: boolean;
}): void {
  const {
    homeDir,
    claudeConfigDir,
    client,
    skillsSourceDir,
    uninstall,
    actions,
    writes,
    removals,
    trustedBases,
    record,
    recordTrusted,
  } = params;
  const hostSkillsRoot = getHostSkillsDir(homeDir, client, claudeConfigDir);

  for (const skillName of CANONICAL_SKILL_NAMES) {
    const destSkillDir = path.join(hostSkillsRoot, skillName);
    const destSkillFile = path.join(destSkillDir, "SKILL.md");

    if (uninstall) {
      let shippedContent: string | null = null;
      try {
        shippedContent = readSourceSkillFileSync(path.join(skillsSourceDir, skillName, "SKILL.md"));
      } catch {
        shippedContent = null;
      }
      const installed = classifyInstalledSkill(destSkillDir, skillName, shippedContent, trustedBases, record);
      if (installed.state === "absent") {
        record.delete(destSkillFile);
      } else if (installed.state === "modified") {
        actions.push({
          client,
          kind: "skill",
          operation: "noop",
          targetPath: destSkillFile,
          backupPath: null,
          detail: `kept ${destSkillDir}: its SKILL.md was changed after Causoryn installed it (the current content was not created by Causoryn)`,
        });
      } else if (installed.state === "owned") {
        removals.push({
          targetPath: installed.onlySkillFile ? destSkillDir : destSkillFile,
          mode: installed.onlySkillFile ? "skill-dir" : "skill-file",
          expectedSha256: installed.sha256,
        });
        record.delete(destSkillFile);
        actions.push({
          client,
          kind: "skill",
          operation: "remove",
          targetPath: destSkillFile,
          backupPath: null,
          detail: installed.onlySkillFile
            ? `removed skill ${skillName}`
            : `removed skill ${skillName} (kept the directory: it contains other files)`,
        });
      } else if (installed.state === "foreign") {
        actions.push({
          client,
          kind: "skill",
          operation: "noop",
          targetPath: destSkillFile,
          backupPath: null,
          detail: `kept ${destSkillDir}: not created by Causoryn (it ${installed.reason})`,
        });
      }
      continue;
    }

    const srcSkillFile = path.join(skillsSourceDir, skillName, "SKILL.md");
    const content = readSourceSkillFileSync(srcSkillFile);
    const existed = assertRegularOrAbsentTarget(destSkillFile);
    let current: string | null = null;
    if (existed) {
      const read = readRegularFileText(destSkillFile, SKILL_FILE_MAX_BYTES);
      if (read.kind !== "ok") {
        actions.push({
          client,
          kind: "skill",
          operation: "noop",
          targetPath: destSkillFile,
          backupPath: null,
          detail: `skipped skill ${skillName}: ${destSkillFile} was not created by Causoryn (not a regular file of at most 1 MiB), so it was kept and Causoryn's skill was not installed`,
        });
        continue;
      }
      current = read.text;
    }
    if (current === content) {
      const unusableRecord = describeUnusableRecord(homeDir, record, recordTrusted);
      if (unusableRecord === null && isFreeOfLinkedComponents(destSkillFile, trustedBases)) {
        record.set(destSkillFile, sha256OfText(content));
      }
      actions.push({
        client,
        kind: "skill",
        operation: "noop",
        targetPath: destSkillFile,
        backupPath: null,
        detail:
          unusableRecord === null
            ? `unchanged: skill ${skillName} is already up to date`
            : `unchanged: skill ${skillName} is already up to date (not recorded: ${unusableRecord}, so it was left as it is)`,
      });
      continue;
    }
    if (current !== null) {
      const ownership = classifySkillOwnership({
        skillName,
        filePath: destSkillFile,
        text: current,
        shippedContent: content,
        record,
      });
      if (ownership !== "owned") {
        actions.push({
          client,
          kind: "skill",
          operation: "noop",
          targetPath: destSkillFile,
          backupPath: null,
          detail:
            ownership === "modified"
              ? `skipped skill ${skillName}: ${destSkillFile} was changed after Causoryn installed it (the current content was not created by Causoryn), so it was kept and not updated (move it away and run setup again to install the current version)`
              : `skipped skill ${skillName}: ${destSkillFile} was not created by Causoryn, so it was kept and Causoryn's skill was not installed (move it away and run setup again to install it)`,
        });
        continue;
      }
    }
    writes.push({
      targetPath: destSkillFile,
      content,
      createBackup: false,
      defaultMode: 0o644,
      expectedCurrentSha256: current === null ? null : sha256OfText(current),
    });
    const unusableRecordForWrite = describeUnusableRecord(homeDir, record, recordTrusted);
    if (unusableRecordForWrite === null) {
      record.set(destSkillFile, sha256OfText(content));
    }
    actions.push({
      client,
      kind: "skill",
      operation: existed ? "update" : "create",
      targetPath: destSkillFile,
      backupPath: null,
      detail:
        unusableRecordForWrite === null
          ? `installed skill ${skillName}`
          : `installed skill ${skillName} (not recorded: ${unusableRecordForWrite}, so it was left as it is)`,
    });
  }
}
