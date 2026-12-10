/**
 * Read-only health and host-alignment inspector (`causoryn doctor`, K-021).
 *
 * Red line: this module NEVER creates, modifies, or deletes any file or
 * directory; all checks are strictly read-only.
 */
import path from "node:path";

import {
  inspectNpxLaunch,
  inspectSingleHost,
  isNodeExecutableCommand,
  isNpxLaunchCommand,
} from "./doctor-hosts.js";
import {
  checkNodeVersion,
  checkRuntime,
  isLinuxMusl,
} from "./doctor-runtime.js";
import {
  buildDoctorProbeEnv,
  defaultToolchainProbe,
  DOCTOR_PROBE_ENV_ALLOWLIST,
  hasToolchainProbeWarn,
  probeSidecarToolchains,
} from "./doctor-toolchains.js";
import { hasBuiltInLanguageWarn, inspectBuiltInLanguages } from "./doctor-tree-sitter.js";
import {
  findNonFullyQualifiedPathEntries,
  inspectDataDirAcl,
  inspectWindowsLaunch,
  parseRegQueryAutoRun,
  readCommandProcessorAutoRun,
  readWindowsDataPathAcls,
} from "./doctor-windows-checks.js";
import {
  inspectIgnoreDiscoveryNotices,
  inspectLegacyIndexFiles,
  resolveDataDirRoots,
  resolveLegacyIndexScanDirs,
} from "./doctor-workspace-checks.js";
import {
  detectInstalledClients,
  resolveDefaultPackageRoot,
  resolveEffectiveClaudeConfigDir,
  resolveEffectiveCodexHomeDir,
  resolveEffectiveHomeDir,
} from "./setup.js";
import {
  BUILT_IN_LANGUAGE_IDS,
  CAUSORYN_PACKAGE_VERSION,
  HOST_CLIENT_IDS,
  SIDECAR_TOOLCHAIN_IDS,
  type DoctorHostStatus,
  type DoctorOptions,
  type DoctorReport,
  type HostClientId,
} from "./types.js";

export {
  buildDoctorProbeEnv,
  defaultToolchainProbe,
  DOCTOR_PROBE_ENV_ALLOWLIST,
  findNonFullyQualifiedPathEntries,
  inspectIgnoreDiscoveryNotices,
  inspectLegacyIndexFiles,
  isLinuxMusl,
  isNodeExecutableCommand,
  isNpxLaunchCommand,
  parseRegQueryAutoRun,
  readCommandProcessorAutoRun,
  readWindowsDataPathAcls,
  resolveLegacyIndexScanDirs,
};

export type DoctorOverallStatus = "HEALTHY" | "DEGRADED" | "NOT CONFIGURED" | "UNHEALTHY";

export type DoctorReportWithStatus = DoctorReport & {
  readonly overallStatus: DoctorOverallStatus;
  readonly configuredCount: number;
};

/** `text` with control characters escaped, for one line of the text report. */
function printableLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function computeDoctorOverallStatus(
  report: DoctorReport,
  selectedClients?: readonly HostClientId[],
): { readonly overallStatus: DoctorOverallStatus; readonly configuredCount: number } {
  const clients: readonly HostClientId[] =
    selectedClients !== undefined && selectedClients.length > 0
      ? [...new Set(selectedClients)]
      : HOST_CLIENT_IDS;
  const hostErrors = clients.some((c) => report.hosts[c].status === "error");
  const configuredCount = clients.filter(
    (c) => report.hosts[c].status === "ok" || report.hosts[c].status === "warn",
  ).length;
  const hostWarns = clients.some((c) => report.hosts[c].status === "warn");
  const probeWarns =
    hasToolchainProbeWarn(report.toolchains) || hasBuiltInLanguageWarn(report.builtInLanguages);

  if (!report.node.ok || !report.runtime.ok || hostErrors) {
    return { overallStatus: "UNHEALTHY", configuredCount };
  }
  if (configuredCount === 0) {
    return { overallStatus: "NOT CONFIGURED", configuredCount };
  }
  if (hostWarns || probeWarns) {
    return { overallStatus: "DEGRADED", configuredCount };
  }
  return { overallStatus: "HEALTHY", configuredCount };
}

type ExtendedDoctorOptions = DoctorOptions & {
  readonly isMusl?: boolean | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
};

function sameDirectory(a: string, b: string, platform: NodeJS.Platform): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function runDoctor(options: ExtendedDoctorOptions = {}): DoctorReportWithStatus {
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
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const musl =
    options.isMusl !== undefined
      ? Boolean(options.isMusl)
      : platform === "linux" && process.platform === "linux"
        ? isLinuxMusl(platform)
        : false;
  const probe = options.probeToolchain ?? defaultToolchainProbe;

  const nodeCheck = checkNodeVersion(nodeVersion);
  const runtimeCheck = checkRuntime(packageRoot, homeDir, platform, arch, musl);
  const toolchains = probeSidecarToolchains(probe, platform);
  const builtInLanguages = inspectBuiltInLanguages(
    packageRoot,
    runtimeCheck.stagedRuntimeDir !== null && !sameDirectory(runtimeCheck.stagedRuntimeDir, packageRoot, platform)
      ? runtimeCheck.stagedRuntimeDir
      : null,
  );

  const detectedSet = new Set<HostClientId>(
    detectInstalledClients(homeDir, codexHomeDir, claudeConfigDir),
  );
  const targetClients: readonly HostClientId[] =
    options.clients !== undefined && options.clients.length > 0
      ? [...new Set(options.clients)]
      : HOST_CLIENT_IDS;

  const hosts = {} as Record<HostClientId, DoctorHostStatus>;
  const npxClients = new Set<HostClientId>();
  for (const client of HOST_CLIENT_IDS) {
    const inspected = inspectSingleHost(
      client,
      homeDir,
      codexHomeDir,
      claudeConfigDir,
      detectedSet,
    );
    hosts[client] = inspected.host;
    if (inspected.launchesThroughNpx) npxClients.add(client);
  }

  const workspaceScanDirs = resolveLegacyIndexScanDirs(homeDir, explicitHomeProvided, effectiveEnv);
  const legacyIndexFiles = inspectLegacyIndexFiles(workspaceScanDirs);
  const ignoreDiscovery = inspectIgnoreDiscoveryNotices(workspaceScanDirs);
  const windowsLaunch = inspectWindowsLaunch({
    platform,
    env: effectiveEnv,
    clients: targetClients,
    readAutoRun:
      options.readCommandProcessorAutoRun ?? ((hive) => readCommandProcessorAutoRun(hive, effectiveEnv)),
  });
  const dataDirAcl = inspectDataDirAcl({
    platform,
    dataRoots: resolveDataDirRoots(homeDir, explicitHomeProvided, effectiveEnv),
    readAcls: options.readWindowsAcls ?? readWindowsDataPathAcls,
  });
  const npxLaunch = inspectNpxLaunch({ platform, clients: targetClients, npxClients });

  const baseReport: DoctorReport = {
    healthy: false,
    version: CAUSORYN_PACKAGE_VERSION,
    node: nodeCheck,
    runtime: runtimeCheck,
    toolchains,
    builtInLanguages,
    hosts,
    legacyIndexFiles,
    ignoreDiscovery,
    windowsLaunch,
    dataDirAcl,
    npxLaunch,
  };
  const { overallStatus, configuredCount } = computeDoctorOverallStatus(baseReport, targetClients);
  const healthy = overallStatus === "HEALTHY";

  return {
    ...baseReport,
    healthy,
    overallStatus,
    configuredCount,
  };
}

export function formatDoctorReportText(
  report: DoctorReport | DoctorReportWithStatus,
  selectedClients?: readonly HostClientId[],
): string {
  const overallStatus: DoctorOverallStatus =
    selectedClients === undefined &&
    "overallStatus" in report &&
    typeof report.overallStatus === "string"
      ? report.overallStatus
      : computeDoctorOverallStatus(report, selectedClients).overallStatus;

  const lines: string[] = [];
  lines.push(`Causoryn Doctor v${report.version} — ${overallStatus}`);
  if (overallStatus === "NOT CONFIGURED") {
    lines.push(
      "Summary: No MCP host is configured yet. Run `causoryn setup --client <antigravity|claude-code|codex|zcode>` or `causoryn setup --all`.",
    );
  } else if (overallStatus === "DEGRADED") {
    const clientsInScope =
      selectedClients !== undefined && selectedClients.length > 0 ? selectedClients : HOST_CLIENT_IDS;
    if (clientsInScope.some((client) => report.hosts[client].status === "warn")) {
      lines.push(
        "Summary: One or more configured hosts reported warnings. Run `causoryn setup --yes` to restore full alignment.",
      );
    }
    if (hasToolchainProbeWarn(report.toolchains)) {
      lines.push(
        "Summary: A sidecar toolchain is installed but unusable (see [Sidecar Toolchains]); install a supported version or fix it, then run `causoryn doctor` again.",
      );
    }
    if (hasBuiltInLanguageWarn(report.builtInLanguages)) {
      lines.push(
        "Summary: A built-in language file is missing or changed (see [Built-in Languages]); reinstall the package, then run `causoryn doctor` again.",
      );
    }
  }
  lines.push("");
  lines.push(`[Node.js] ${report.node.ok ? "OK" : "ERROR"} — ${report.node.detail}`);
  lines.push(
    `[Runtime] ${report.runtime.ok ? "OK" : "ERROR"} — root=${report.runtime.packageRoot}`,
  );
  if (report.runtime.missingPaths.length > 0) {
    for (const missing of report.runtime.missingPaths) {
      lines.push(`  missing: ${missing}`);
    }
  }
  lines.push("");
  lines.push("[Sidecar Toolchains]");
  for (const tcId of SIDECAR_TOOLCHAIN_IDS) {
    const tc = report.toolchains[tcId];
    lines.push(`  - ${tc.id}: ${tc.status.toUpperCase()} — ${tc.mode} (${tc.detail})`);
  }
  lines.push("");
  lines.push("[Built-in Languages]");
  for (const id of BUILT_IN_LANGUAGE_IDS) {
    const lang = report.builtInLanguages[id];
    lines.push(
      lang.status === "ok"
        ? `  - ${id}: OK — ${lang.mode} (no toolchain required)`
        : `  - ${id}: WARN — ${lang.mode} (${lang.detail})`,
    );
  }
  lines.push("");
  lines.push("[Hosts]");
  const clientsToShow =
    selectedClients !== undefined && selectedClients.length > 0
      ? selectedClients
      : HOST_CLIENT_IDS;
  for (const client of clientsToShow) {
    const h = report.hosts[client];
    lines.push(`  - ${h.client}: ${h.status.toUpperCase()} — ${h.detail}`);
  }
  lines.push("");
  const legacy = report.legacyIndexFiles;
  lines.push(`[Legacy Index Files] ${legacy.status.toUpperCase()} — ${legacy.detail}`);
  for (const file of legacy.files) {
    lines.push(
      file.sharedIndexPresent
        ? `  - ${file.path} (graph.sqlite present: safe to delete)`
        : `  - ${file.path} (graph.sqlite missing: keep it until the server has migrated it)`,
    );
    for (const sidecar of file.sidecars) {
      lines.push(`    sidecar: ${sidecar}`);
    }
  }
  const ignoreDiscovery = report.ignoreDiscovery;
  lines.push("");
  lines.push(`[Ignore Discovery] ${ignoreDiscovery.status.toUpperCase()} — ${ignoreDiscovery.detail}`);
  for (const workspace of ignoreDiscovery.workspaces) {
    lines.push(
      `  - ${printableLine(workspace.root)}: ${workspace.limitReached} budget (data dir ${printableLine(workspace.workspaceDataDir)})`,
    );
  }
  const windowsLaunch = report.windowsLaunch;
  if (windowsLaunch.status !== "skipped") {
    lines.push("");
    lines.push(`[Windows Launch] ${windowsLaunch.status.toUpperCase()} — ${windowsLaunch.detail}`);
    for (const value of windowsLaunch.autoRun) {
      lines.push(`  - AutoRun (${value.hive}): ${JSON.stringify(value.value)}`);
    }
    for (const entry of windowsLaunch.relativePathEntries) {
      lines.push(`  - PATH entry not fully qualified: ${JSON.stringify(entry)}`);
    }
  }
  const dataDirAcl = report.dataDirAcl;
  if (dataDirAcl.status !== "skipped") {
    lines.push("");
    lines.push(`[Data Directory ACL] ${dataDirAcl.status.toUpperCase()} — ${dataDirAcl.detail}`);
    for (const finding of dataDirAcl.refused) {
      lines.push(`  - ${finding.path}: ${finding.reason}`);
    }
    for (const dir of dataDirAcl.wouldNarrow) {
      lines.push(`  - ${dir}: other accounts can read it; the MCP server makes it private when it next starts`);
    }
  }
  const npxLaunch = report.npxLaunch;
  if (npxLaunch.status !== "skipped") {
    lines.push("");
    lines.push(`[npx Launch] ${npxLaunch.status.toUpperCase()} — ${npxLaunch.detail}`);
    for (const client of npxLaunch.clients) {
      lines.push(`  - ${client}: starts Causoryn through npx (${printableLine(report.hosts[client].configPath)})`);
    }
  }
  return `${lines.join("\n")}\n`;
}
