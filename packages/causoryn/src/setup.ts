/**
 * 4-host (`antigravity`, `claude-code`, `codex`, `zcode`) setup and uninstall
 * orchestrator (`causoryn setup`, K-021).
 */
import { lstatSync, renameSync } from "node:fs";
import path from "node:path";

import { assertSafeWritePath, isFreeOfLinkedComponents } from "./fs-guard.js";
import {
  getPersistentRuntimeDir,
  isAtOrBelowDir,
  isEphemeralRuntimeDir,
  isSameRuntimeDir,
  stagePersistentRuntime,
} from "./runtime-stage.js";
import { planCodexMcpConfig } from "./setup-codex-config.js";
import { assertConsistentSetupSelection } from "./setup-selection.js";
import { planMcpServersJsonFile } from "./setup-configs.js";
import { planZcodeMcpConfig } from "./setup-zcode-config.js";
import {
  anyRemainingHostReferencesRuntime,
  assertPlannedSkillFilesUnchanged,
  assertPrivateIfPresent,
  assertRegularOrAbsentTarget,
  getSkillInstallRecordPath,
  isOwnedRuntimeDir,
  isPrivateOrAbsentDirectory,
  removeInstalledSkill,
  removeRecordFile,
  removeStagedRuntime,
  writeFileAtomicWithBackup,
} from "./setup-io.js";
import {
  detectInstalledClients,
  getClaudeConfigFilePath,
  getHostSkillsDir,
  NO_CLIENTS_DETECTED_MESSAGE,
  NO_CLIENTS_DETECTED_UNINSTALL_MESSAGE,
  normalizeSetupToolProfile,
  resolveDefaultPackageRoot,
  resolveEffectiveClaudeConfigDir,
  resolveEffectiveCodexHomeDir,
  resolveEffectiveHomeDir,
  resolveSkillsSourceDir,
  type ExtendedSetupOptions,
  type ExtendedSetupResult,
  type FileRemoveInstruction,
  type FileWriteInstruction,
  type PlannedExecution,
  type RecordUpdate,
} from "./setup-paths.js";
import { planSkillsForClient } from "./setup-skills.js";
import { SkillInstallRecord } from "./skill-ownership.js";
import {
  CausorynCliError,
  HOST_CLIENT_IDS,
  type HostClientId,
  type SetupAction,
} from "./types.js";

export {
  detectInstalledClients,
  getClaudeConfigFilePath,
  getHostSkillsDir,
  NO_CLIENTS_DETECTED_MESSAGE,
  NO_CLIENTS_DETECTED_UNINSTALL_MESSAGE,
  normalizeSetupToolProfile,
  resolveDefaultPackageRoot,
  resolveEffectiveClaudeConfigDir,
  resolveEffectiveCodexHomeDir,
  resolveEffectiveHomeDir,
};
export type { ExtendedSetupOptions, ExtendedSetupResult };

function buildExecutionPlan(options: ExtendedSetupOptions): {
  readonly homeDir: string;
  readonly codexHomeDir: string;
  readonly claudeConfigDir: string | null;
  readonly packageRoot: string;
  readonly plan: PlannedExecution;
} {
  const effectiveEnv = options.env ?? process.env;
  const explicitHomeProvided = options.homeDir !== undefined;
  const homeDir = resolveEffectiveHomeDir(options.homeDir);
  const codexHomeDir = resolveEffectiveCodexHomeDir(
    homeDir,
    options.codexHomeDir,
    explicitHomeProvided,
    effectiveEnv,
  );
  const claudeConfigDir = resolveEffectiveClaudeConfigDir(
    options.claudeConfigDir,
    explicitHomeProvided,
    effectiveEnv,
  );
  const packageRoot = path.resolve(options.packageRoot ?? resolveDefaultPackageRoot());
  const uninstall = options.uninstall === true;
  const installSkills = options.installSkills ?? true;
  const nodeExecutable =
    options.nodeExecutable !== undefined && options.nodeExecutable.trim().length > 0
      ? options.nodeExecutable.trim()
      : process.execPath;
  if (!uninstall && !path.isAbsolute(nodeExecutable)) {
    throw new CausorynCliError(
      "cli/invalid-arguments",
      "nodeExecutable must be an absolute path to the Node.js executable: a bare or relative command would be resolved by each host through its own PATH and working directory",
    );
  }

  let toolProfile: string | undefined;
  if (options.toolProfile !== undefined) {
    if (uninstall) {
      throw new CausorynCliError(
        "cli/invalid-arguments",
        "--tool-profile cannot be combined with --uninstall",
      );
    }
    toolProfile = normalizeSetupToolProfile(options.toolProfile);
  }

  assertConsistentSetupSelection(options);
  let selectedClients: HostClientId[];
  let noClientsDetected = false;
  if (options.clients !== undefined && options.clients.length > 0) {
    selectedClients = [...new Set(options.clients)];
  } else if (options.all === true) {
    selectedClients = [...HOST_CLIENT_IDS];
  } else {
    selectedClients = detectInstalledClients(homeDir, codexHomeDir, claudeConfigDir);
    noClientsDetected = selectedClients.length === 0;
  }

  const trustedBases: string[] = [homeDir];
  if (claudeConfigDir !== null) trustedBases.push(claudeConfigDir);
  if (path.relative(path.join(homeDir, ".codex"), codexHomeDir) !== "") trustedBases.push(codexHomeDir);

  const targetRuntimeDir = getPersistentRuntimeDir(homeDir);
  const needsRuntimeStage =
    !uninstall &&
    selectedClients.length > 0 &&
    !isSameRuntimeDir(packageRoot, targetRuntimeDir) &&
    isEphemeralRuntimeDir(packageRoot, { tmpDir: options.ephemeralTmpDir });

  const effectiveRuntimePkg = needsRuntimeStage ? targetRuntimeDir : packageRoot;
  const cliScriptPath = path.join(effectiveRuntimePkg, "scripts", "causoryn.mjs");
  const skillsSourceDir = resolveSkillsSourceDir(packageRoot);

  const actions: SetupAction[] = [];
  const writes: FileWriteInstruction[] = [];
  const removals: FileRemoveInstruction[] = [];
  const projectedConfigs = new Map<string, string>();

  const recordPath = getSkillInstallRecordPath(homeDir);
  const recordTrusted =
    isFreeOfLinkedComponents(recordPath, trustedBases) &&
    (!uninstall || isPrivateOrAbsentDirectory(path.dirname(recordPath), options.directoryProbe));
  const record =
    installSkills && selectedClients.length > 0 && recordTrusted
      ? SkillInstallRecord.load(recordPath)
      : SkillInstallRecord.empty();

  for (const client of selectedClients) {
    switch (client) {
      case "antigravity": {
        const primaryPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
        planMcpServersJsonFile({
          client: "antigravity",
          targetPath: primaryPath,
          nodeExecutable,
          cliScriptPath,
          toolProfile,
          uninstall,
          includeStdioType: false,
          actions,
          writes,
          projectedConfigs,
        });
        const secondaryPath = path.join(homeDir, ".gemini", "antigravity", "mcp_config.json");
        let secondaryPresent = false;
        try {
          lstatSync(secondaryPath);
          secondaryPresent = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw new CausorynCliError(
              "cli/io-error",
              `Could not read the target file status (${secondaryPath}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        if (secondaryPresent) {
          planMcpServersJsonFile({
            client: "antigravity",
            targetPath: secondaryPath,
            nodeExecutable,
            cliScriptPath,
            toolProfile,
            uninstall,
            includeStdioType: false,
            actions,
            writes,
            projectedConfigs,
          });
        }
        break;
      }
      case "claude-code": {
        planMcpServersJsonFile({
          client: "claude-code",
          targetPath: getClaudeConfigFilePath(homeDir, claudeConfigDir),
          nodeExecutable,
          cliScriptPath,
          toolProfile,
          uninstall,
          includeStdioType: true,
          actions,
          writes,
          projectedConfigs,
        });
        break;
      }
      case "codex": {
        planCodexMcpConfig({
          codexHomeDir,
          nodeExecutable,
          cliScriptPath,
          toolProfile,
          uninstall,
          actions,
          writes,
          projectedConfigs,
        });
        break;
      }
      case "zcode": {
        planZcodeMcpConfig({
          homeDir,
          nodeExecutable,
          cliScriptPath,
          toolProfile,
          uninstall,
          actions,
          writes,
          projectedConfigs,
          trustedBases,
        });
        break;
      }
    }

    if (installSkills) {
      planSkillsForClient({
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
      });
    }
  }

  const recordUpdate: RecordUpdate | null =
    record.changed && (recordTrusted || !uninstall)
      ? { path: recordPath, content: record.serialize() }
      : null;

  for (const writeOp of writes) {
    assertSafeWritePath(writeOp.targetPath, trustedBases);
  }
  if (recordUpdate !== null) {
    assertSafeWritePath(recordPath, trustedBases);
    assertRegularOrAbsentTarget(recordPath);
  }
  const causorynDir = path.dirname(targetRuntimeDir);
  const configsPointIntoCausorynDir =
    !uninstall && selectedClients.length > 0 && isAtOrBelowDir(effectiveRuntimePkg, causorynDir);
  if (needsRuntimeStage || configsPointIntoCausorynDir || recordUpdate !== null) {
    assertPrivateIfPresent(
      causorynDir,
      needsRuntimeStage ? "cli/runtime-stage-failed" : "cli/io-error",
      options.directoryProbe,
    );
  }

  return {
    homeDir,
    codexHomeDir,
    claudeConfigDir,
    packageRoot,
    plan: {
      selectedClients,
      noClientsDetected,
      needsRuntimeStage,
      targetRuntimeDir,
      actions,
      writes,
      removals,
      recordUpdate,
      projectedConfigs,
      trustedBases,
    },
  };
}

export async function runSetup(options: ExtendedSetupOptions = {}): Promise<ExtendedSetupResult> {
  const dryRun = options.dryRun === true;
  const uninstall = options.uninstall === true;
  const { homeDir, codexHomeDir, claudeConfigDir, packageRoot, plan } = buildExecutionPlan(options);
  const noClientsMsg = plan.noClientsDetected
    ? {
        noClientsDetected: true,
        message: uninstall ? NO_CLIENTS_DETECTED_UNINSTALL_MESSAGE : NO_CLIENTS_DETECTED_MESSAGE,
      }
    : {};

  if (dryRun) {
    return {
      dryRun: true,
      applied: false,
      uninstall,
      selectedClients: plan.selectedClients,
      stagedRuntimeDir: plan.needsRuntimeStage ? plan.targetRuntimeDir : null,
      runtimeCleanedUp: false,
      actions: plan.actions,
      ...noClientsMsg,
    };
  }

  const hasMutations =
    plan.needsRuntimeStage ||
    plan.writes.length > 0 ||
    plan.removals.length > 0 ||
    plan.recordUpdate !== null;

  if (!hasMutations) {
    return {
      dryRun: false,
      applied: false,
      uninstall,
      selectedClients: plan.selectedClients,
      stagedRuntimeDir: null,
      runtimeCleanedUp: false,
      actions: plan.actions,
      ...noClientsMsg,
    };
  }

  const autoApprove = options.yes ?? true;
  if (!autoApprove) {
    if (options.confirm === undefined) {
      throw new CausorynCliError(
        "cli/confirmation-required",
        "Setup needs confirmation: pass `--yes` to apply the changes or `--dry-run` to preview them.",
      );
    }
    const approved = await options.confirm(plan.actions);
    if (!approved) {
      return {
        dryRun: false,
        applied: false,
        uninstall,
        selectedClients: plan.selectedClients,
        stagedRuntimeDir: null,
        runtimeCleanedUp: false,
        actions: plan.actions,
      };
    }
  }

  assertPlannedSkillFilesUnchanged(plan);

  let stagedRuntimeDir: string | null = null;
  if (plan.needsRuntimeStage) {
    const staged = stagePersistentRuntime({
      homeDir,
      sourcePackageDir: packageRoot,
      directoryProbe: options.directoryProbe,
      stagedModeFs: options.stagedModeFs,
    });
    stagedRuntimeDir = staged.runtimeDir;
  }

  const renameFn = options.renameFile ?? renameSync;
  for (const writeOp of plan.writes) {
    writeFileAtomicWithBackup(writeOp, plan.trustedBases, renameFn);
  }

  for (const removeOp of plan.removals) {
    removeInstalledSkill(removeOp, plan.trustedBases);
  }

  if (plan.recordUpdate !== null) {
    assertPrivateIfPresent(path.dirname(plan.recordUpdate.path), "cli/io-error", options.directoryProbe);
    if (plan.recordUpdate.content === null) {
      removeRecordFile(plan.recordUpdate.path);
    } else {
      writeFileAtomicWithBackup(
        {
          targetPath: plan.recordUpdate.path,
          content: plan.recordUpdate.content,
          createBackup: false,
          defaultMode: 0o600,
          dirMode: 0o700,
        },
        plan.trustedBases,
        renameFn,
      );
    }
  }

  let runtimeCleanedUp = false;
  let runtimeCleanupSkipped: string | undefined;
  if (uninstall && isOwnedRuntimeDir(plan.targetRuntimeDir, plan.trustedBases)) {
    const stillReferenced = anyRemainingHostReferencesRuntime({
      homeDir,
      codexHomeDir,
      claudeConfigDir,
      runtimeDir: plan.targetRuntimeDir,
      projectedConfigs: plan.projectedConfigs,
    });
    if (!stillReferenced) {
      runtimeCleanupSkipped = removeStagedRuntime(plan.targetRuntimeDir, options);
      runtimeCleanedUp = runtimeCleanupSkipped === undefined;
    }
  }

  return {
    dryRun: false,
    applied: true,
    uninstall,
    selectedClients: plan.selectedClients,
    stagedRuntimeDir,
    runtimeCleanedUp,
    actions: plan.actions,
    ...(runtimeCleanupSkipped === undefined ? {} : { message: runtimeCleanupSkipped }),
  };
}
