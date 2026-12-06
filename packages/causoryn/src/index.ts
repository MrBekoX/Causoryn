/**
 * `causoryn` — açık kaynak çoklu-host CLI ve eklenti dağıtım paketi (K-021).
 */

export {
  BUILT_IN_LANGUAGE_IDS,
  CANONICAL_SKILL_NAMES,
  CAUSORYN_PACKAGE_NAME,
  CAUSORYN_PACKAGE_VERSION,
  CausorynCliError,
  HOST_CLIENT_IDS,
  PYTHON_COMMAND_CANDIDATES,
  SETUP_TOOL_PROFILES,
  SIDECAR_TOOLCHAIN_IDS,
  isHostClientId,
  pythonCommandCandidates,
  type BuiltInLanguageId,
  type CanonicalSkillName,
  type CausorynCliErrorCode,
  type CliIo,
  type CodexMcpServerSpec,
  type CommandProcessorAutoRunReader,
  type CommandProcessorHive,
  type DirectoryOwnershipProbe,
  type DoctorAutoRunValue,
  type DoctorBuiltInLanguageStatus,
  type DoctorDataDirAclCheck,
  type DoctorDataDirAclFinding,
  type DoctorHostStatus,
  type DoctorIgnoreDiscoveryCheck,
  type DoctorIgnoreDiscoveryNotice,
  type DoctorLegacyIndexCheck,
  type DoctorLegacyIndexFile,
  type DoctorNodeCheck,
  type DoctorNpxLaunchCheck,
  type DoctorOptions,
  type DoctorReport,
  type DoctorRuntimeCheck,
  type DoctorToolchainStatus,
  type DoctorWindowsLaunchCheck,
  type HostClientId,
  type IgnoreDiscoveryBudgetName,
  type ParsedCodexMcpServer,
  type RunCliOptions,
  type SetupAction,
  type SetupOptions,
  type SetupResult,
  type SetupToolProfile,
  type SidecarToolchainId,
  type StagePersistentRuntimeOptions,
  type StagePersistentRuntimeResult,
  type ToolchainProbeFn,
  type ToolchainProbeOutcome,
  type WindowsAclReader,
} from "./types.js";

export {
  formatTomlBasicString,
  readCodexMcpServer,
  removeCodexMcpServer,
  upsertCodexMcpServer,
  validateTomlStructure,
} from "./toml-patch.js";

export {
  getPersistentRuntimeDir,
  isEphemeralRuntimeDir,
  stagePersistentRuntime,
} from "./runtime-stage.js";

export {
  detectInstalledClients,
  getHostSkillsDir,
  resolveDefaultPackageRoot,
  resolveEffectiveCodexHomeDir,
  resolveEffectiveHomeDir,
  runSetup,
} from "./setup.js";

export { TREE_SITTER_ASSET_PINS } from "./doctor-tree-sitter.js";

export {
  DOCTOR_PROBE_ENV_ALLOWLIST,
  buildDoctorProbeEnv,
  formatDoctorReportText,
  runDoctor,
} from "./doctor.js";

export { runCli } from "./cli.js";
