import { readFileSync, type Stats } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Ortak tipler, sabitler ve hata sınıfları (`packages/causoryn`, K-021).
 */

/*
 * Windows ACL types used in the published declarations. They are declared here, not imported
 * from `@causoryn/workspace/security`: that package is private (not on npm), so an import in
 * dist/*.d.ts would break TypeScript consumers. `test/public-windows-acl-types.test.ts` keeps
 * them equal to the workspace types (checked by `npm run typecheck`), and
 * `scripts/verify-package-ready.mjs` refuses any published .d.ts naming a @causoryn/* package.
 */
export type WindowsAclRule = "no-write" | "owner-only" | "parent";

export type WindowsAclMethod = "powershell" | "constrained-powershell" | "icacls";

export interface WindowsAclTarget {
  readonly path: string;
  /** Default `no-write`; a `narrow` target is always `owner-only`. */
  readonly rule?: WindowsAclRule | undefined;
  readonly narrow?: boolean | undefined;
  readonly create?: boolean | undefined;
}

export type WindowsAclPathResult =
  | { readonly state: "private"; readonly narrowed?: true; readonly created?: true }
  | { readonly state: "missing" }
  | {
      readonly state: "refused";
      readonly reason: string;
      readonly createFailed?: true;
      readonly outsideProfile?: true;
    }
  | { readonly state: "needs-narrowing" };

export type WindowsAclInspection =
  | {
      readonly ok: true;
      readonly results: readonly WindowsAclPathResult[];
      readonly method?: WindowsAclMethod;
    }
  | {
      readonly ok: false;
      readonly failure: string;
      readonly method?: WindowsAclMethod;
    };

function readPackageVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "..", "package.json");
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
      return parsed.version.trim();
    }
  } catch {
    // Fallback aşağıda.
  }
  return "0.5.3";
}

export const CAUSORYN_PACKAGE_NAME = "causoryn" as const;
export const CAUSORYN_PACKAGE_VERSION: string = readPackageVersion();

export const HOST_CLIENT_IDS = [
  "antigravity",
  "claude-code",
  "codex",
  "zcode",
] as const;

export type HostClientId = (typeof HOST_CLIENT_IDS)[number];

export const CANONICAL_SKILL_NAMES = [
  "causoryn",
  "map-system",
  "preflight-change",
  "verify-change",
  "architecture-blueprint",
] as const;

export type CanonicalSkillName = (typeof CANONICAL_SKILL_NAMES)[number];

export type SidecarToolchainId = "dotnet" | "python" | "go" | "cargo";

/** Languages analyzed by the bundled tree-sitter worker: built in, no toolchain required. */
export type BuiltInLanguageId = "java" | "kotlin" | "php";

export const BUILT_IN_LANGUAGE_IDS: readonly BuiltInLanguageId[] = ["java", "kotlin", "php"] as const;

export const SIDECAR_TOOLCHAIN_IDS: readonly SidecarToolchainId[] = [
  "dotnet",
  "python",
  "go",
  "cargo",
] as const;

/**
 * Python commands tried in order when no command is configured (POSIX:
 * python3, then python; win32: python). Pinned copy of
 * `PYTHON_COMMAND_CANDIDATES` from `@causoryn/adapter-python` (this package has
 * no runtime dependency on it); `tests/python-command-candidates.test.ts`
 * guards drift, so `causoryn doctor` probes the interpreter the Python adapter
 * will start.
 */
export const PYTHON_COMMAND_CANDIDATES: {
  readonly posix: readonly string[];
  readonly win32: readonly string[];
} = {
  posix: ["python3", "python"],
  win32: ["python"],
};

/** Default Python command candidates for `platform`, in the order they are tried. */
export function pythonCommandCandidates(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? PYTHON_COMMAND_CANDIDATES.win32 : PYTHON_COMMAND_CANDIDATES.posix;
}

export function isHostClientId(value: string): value is HostClientId {
  return (HOST_CLIENT_IDS as readonly string[]).includes(value);
}

/**
 * Tool profiles accepted by `causoryn setup --tool-profile`. Pinned copy of
 * `TOOL_PROFILES` from `@causoryn/mcp-server` (this package has no runtime
 * dependency on it); `tests/causoryn-setup-tool-profile.test.ts` guards drift.
 */
export const SETUP_TOOL_PROFILES = ["core", "full", "wiki", "history", "insights"] as const;

export type SetupToolProfile = (typeof SETUP_TOOL_PROFILES)[number];

export type CausorynCliErrorCode =
  | "cli/invalid-arguments"
  | "cli/malformed-json"
  | "cli/malformed-toml"
  | "cli/confirmation-required"
  | "cli/runtime-stage-failed"
  | "cli/io-error";

export class CausorynCliError extends Error {
  readonly code: CausorynCliErrorCode;

  constructor(code: CausorynCliErrorCode, message: string) {
    super(message);
    this.name = "CausorynCliError";
    this.code = code;
  }
}

export interface CodexMcpServerSpec {
  readonly command: string;
  readonly args: readonly string[];
  /** Value written for `startup_timeout_sec` (default 30); an existing line with this value is kept verbatim. */
  readonly startupTimeoutSec?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
}

export interface ParsedCodexMcpServer {
  readonly command: string;
  readonly args: readonly string[];
  /** `startup_timeout_sec` as a number (TOML integer or float), or null when absent or unusable. */
  readonly startupTimeoutSec: number | null;
  /** Raw TOML value text of `startup_timeout_sec`; undefined when the key is absent. */
  readonly startupTimeoutSecRaw?: string | undefined;
  /**
   * Environment of the entry, merged from an inline `env = { ... }` table,
   * dotted `env.KEY = "..."` keys and the `[mcp_servers.causoryn.env]` sub-table.
   */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * How Causoryn inspects its own directory (`~/.causoryn`) before reusing it
 * (CWE-732): the platform, the current user id (undefined where the platform
 * has none) and an `lstat` that does not follow links. The default reads the
 * real process and file system; tests inject a POSIX view on Windows.
 */
export interface DirectoryOwnershipProbe {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly lstat: (dirPath: string) => Stats;
}

/** File system calls that make a staged tree private (injectable so tests can emulate a umask). */
export interface StagedModeFs {
  readonly platform: NodeJS.Platform;
  readonly lstat: (entryPath: string) => Stats;
  readonly readdir: (dirPath: string) => string[];
  readonly chmod: (entryPath: string, mode: number) => void;
}

export interface StagePersistentRuntimeOptions {
  readonly homeDir: string;
  readonly sourcePackageDir: string;
  /** Inspection of an existing `~/.causoryn` (default: this process and file system). */
  readonly directoryProbe?: DirectoryOwnershipProbe | undefined;
  /** File system calls that clear group/other write bits in the staged tree (default: node:fs). */
  readonly stagedModeFs?: StagedModeFs | undefined;
}

export interface StagePersistentRuntimeResult {
  readonly runtimeDir: string;
  readonly cliEntryPath: string;
  readonly launcherPath: string;
}

export interface SetupAction {
  readonly client: HostClientId;
  readonly kind: "mcp-config" | "skill";
  readonly operation: "create" | "update" | "remove" | "noop";
  readonly targetPath: string;
  readonly backupPath: string | null;
  readonly detail: string;
}

export interface SetupOptions {
  readonly homeDir?: string | undefined;
  readonly codexHomeDir?: string | undefined;
  readonly packageRoot?: string | undefined;
  readonly ephemeralTmpDir?: string | undefined;
  readonly clients?: readonly HostClientId[] | undefined;
  readonly all?: boolean | undefined;
  /** Explicit alias of the default selection: configure the hosts detected on this machine. */
  readonly allDetected?: boolean | undefined;
  /**
   * Tool profile list (`core`, `full`, `wiki`, `history`, `insights` or a comma list) written as
   * `--tool-profile <list>` into every generated `causoryn mcp` entry. When omitted,
   * an existing `--tool-profile` argument of the entry is kept.
   */
  readonly toolProfile?: string | undefined;
  readonly nodeExecutable?: string | undefined;
  readonly yes?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly uninstall?: boolean | undefined;
  readonly installSkills?: boolean | undefined;
  readonly confirm?: ((actions: readonly SetupAction[]) => Promise<boolean> | boolean) | undefined;
}

export interface SetupResult {
  readonly dryRun: boolean;
  readonly applied: boolean;
  readonly uninstall: boolean;
  readonly selectedClients: readonly HostClientId[];
  readonly stagedRuntimeDir: string | null;
  readonly runtimeCleanedUp: boolean;
  readonly actions: readonly SetupAction[];
  /** True when no `--client` / `--all` was given and no supported host was detected (nothing was changed). */
  readonly noClientsDetected?: boolean | undefined;
  readonly message?: string | undefined;
}

export interface ToolchainProbeOutcome {
  readonly available: boolean;
  /** First non-empty output line of a successful probe. */
  readonly version: string | null;
  readonly detail: string;
  /** Full stdout + stderr text of a successful probe (multi-line output such as `dotnet --list-runtimes`). */
  readonly output?: string | undefined;
  /**
   * Why an unavailable probe failed (defaults to `not-found`):
   * - `not-found`: no such command (informational).
   * - `exited`: the command ran but exited non-zero, typically a version-manager shim or
   *   proxy (rustup, pyenv, asdf) with no toolchain selected; treated as not installed.
   * - `error`: the probe could not complete (timeout, permission denied, other spawn
   *   error), so an installed toolchain is unusable; a warning.
   */
  readonly failure?: "not-found" | "exited" | "error" | undefined;
}

export type ToolchainProbeFn = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => ToolchainProbeOutcome;

export interface DoctorNodeCheck {
  readonly ok: boolean;
  readonly version: string;
  readonly requiredMajor: number;
  readonly detail: string;
}

export interface DoctorRuntimeCheck {
  readonly ok: boolean;
  readonly packageRoot: string;
  readonly bundlePresent: boolean;
  readonly sqlitePrebuildPresent: boolean;
  readonly typescriptLibPresent: boolean;
  readonly nativeWorkersPresent: boolean;
  readonly stagedRuntimeDir: string | null;
  readonly stagedRuntimeOk: boolean | null;
  readonly missingPaths: readonly string[];
}

export interface DoctorToolchainStatus {
  readonly id: SidecarToolchainId;
  /** Whether the probe command ran successfully. */
  readonly available: boolean;
  /** Parsed toolchain version (for `dotnet`: the best Microsoft.NETCore.App runtime found), or null. */
  readonly version: string | null;
  /** Supported minimum version, or null when none is pinned (`cargo`). */
  readonly minimumVersion: string | null;
  /**
   * `ok`: usable and at or above the minimum. `warn`: installed but below the minimum,
   * its version could not be read, or the probe timed out / could not be started —
   * makes the report `DEGRADED`. `absent`: not installed, or the command exits without
   * a usable toolchain; informational only (that language uses L0/L1 analysis).
   */
  readonly status: "ok" | "warn" | "absent";
  readonly mode: "sidecar-ready" | "l0-l1-fallback";
  readonly detail: string;
}

/**
 * A language whose analyzer ships inside the package (the tree-sitter worker with
 * its runtime and grammar files), so it never needs a toolchain on the machine.
 * `ok`: the worker bundle, the runtime wasm and this language's grammar file are
 * present and unchanged. `warn`: one of them is missing or differs from its pinned
 * value (the language then falls back to L0/L1 file-level analysis); makes the
 * report `DEGRADED`. `problems` name files by file name only, never a path.
 */
export interface DoctorBuiltInLanguageStatus {
  readonly id: BuiltInLanguageId;
  readonly toolchainRequired: false;
  readonly status: "ok" | "warn";
  readonly mode: "built-in" | "l0-l1-fallback";
  readonly problems: readonly string[];
  readonly detail: string;
}

export interface DoctorHostStatus {
  readonly client: HostClientId;
  readonly detected: boolean;
  readonly configPath: string;
  readonly configValid: boolean;
  readonly mcpConfigured: boolean;
  readonly entrypointExists: boolean | null;
  readonly skillsDir: string;
  readonly skillsInstalled: readonly CanonicalSkillName[];
  readonly missingSkills: readonly CanonicalSkillName[];
  readonly aligned: boolean;
  readonly status: "ok" | "warn" | "not-configured" | "error";
  readonly detail: string;
}

/** A legacy per-host index file (`graph-<client>.sqlite`) found in a workspace data directory. */
export interface DoctorLegacyIndexFile {
  readonly path: string;
  readonly workspaceDataDir: string;
  /** Whether the shared `graph.sqlite` exists in the same directory (the legacy file is then redundant). */
  readonly sharedIndexPresent: boolean;
  /** Existing `-wal` / `-shm` / `-journal` sidecar files of the legacy database. */
  readonly sidecars: readonly string[];
}

/**
 * Advisory check for legacy per-host index files. A `warn` here is housekeeping
 * only: it does not change `overallStatus` or the exit code.
 */
export interface DoctorLegacyIndexCheck {
  readonly status: "ok" | "warn";
  readonly scannedDirs: readonly string[];
  readonly files: readonly DoctorLegacyIndexFile[];
  readonly detail: string;
}

/** The ignore discovery work budgets of the MCP server (the one that ran out first). */
export type IgnoreDiscoveryBudgetName = "directory-entries" | "match-work" | "negation-work";

/** A workspace whose last ignore discovery ran out of a work budget, as its data directory records it. */
export interface DoctorIgnoreDiscoveryNotice {
  readonly workspaceDataDir: string;
  /** The canonical workspace root the MCP server discovered. */
  readonly root: string;
  readonly limitReached: IgnoreDiscoveryBudgetName;
}

/**
 * Advisory check of the workspace data directories for an ignore discovery
 * that ran out of a work budget when the MCP server last built that
 * workspace's configuration (its ignore rules may be incomplete). A `warn` does
 * not change `overallStatus` or the exit code.
 */
export interface DoctorIgnoreDiscoveryCheck {
  readonly status: "ok" | "warn";
  readonly workspaces: readonly DoctorIgnoreDiscoveryNotice[];
  readonly detail: string;
}

/** A registry hive whose `Software\Microsoft\Command Processor` AutoRun cmd.exe runs (HKLM first, then HKCU). */
export type CommandProcessorHive = "HKLM" | "HKCU";

/** Reads the AutoRun value of a hive; null when it is not set or empty. Read-only. */
export type CommandProcessorAutoRunReader = (hive: CommandProcessorHive) => string | null;

/** A Command Processor AutoRun value that cmd.exe runs before every `cmd.exe /c` started without `/d`. */
export interface DoctorAutoRunValue {
  readonly hive: CommandProcessorHive;
  readonly value: string;
}

/**
 * Advisory Windows checks for the plugin-root `.cmd` launchers, which the
 * Antigravity plugins (started as `cmd.exe /c`, so an AutoRun runs) and the
 * Codex plugin (started as `cmd.exe /d /c`) use. `skipped` off Windows and
 * when no selected host uses them. A `warn` does not change `overallStatus`
 * or the exit code: the entry `causoryn setup` registers starts node
 * directly, without a `.cmd` launcher.
 */
export interface DoctorWindowsLaunchCheck {
  readonly status: "ok" | "warn" | "skipped";
  /** AutoRun values that run before the Antigravity launchers (read only when Antigravity is selected). */
  readonly autoRun: readonly DoctorAutoRunValue[];
  /** PATH entries that are not fully qualified (empty, relative, root-relative or drive-relative), as written. */
  readonly relativePathEntries: readonly string[];
  readonly detail: string;
}

/** A data path the Windows ACL check refused, and why (the reason never names the current user). */
export interface DoctorDataDirAclFinding {
  readonly path: string;
  readonly reason: string;
}

/**
 * Advisory Windows check of the data directory (F41 / F48): the same verdict
 * the MCP server reaches when it starts, for the default data directory
 * (`~/.causoryn`) and `ZCODE_PLUGIN_DATA` (no other account may write them),
 * their `workspaces` directories, each workspace directory, its `exports`
 * and its index files (no other account may read or write them; the server
 * narrows those directories when it starts, doctor only reports them).
 * `skipped` off Windows and when no data directory exists yet. A `warn` does
 * not change `overallStatus` or the exit code.
 */
export interface DoctorDataDirAclCheck {
  readonly status: "ok" | "warn" | "skipped";
  /** The data directories that exist and were checked. */
  readonly dataDirs: readonly string[];
  /** How many paths had their ACL read. */
  readonly checkedPaths: number;
  readonly refused: readonly DoctorDataDirAclFinding[];
  /**
   * Causoryn's own directories that other accounts can read and the MCP
   * server makes owner-only when it next starts (`workspaces` on any start, a
   * workspace directory and its `exports` when it starts in that workspace).
   */
  readonly wouldNarrow: readonly string[];
  /**
   * How the ACLs were read, when the reader says so: `powershell` (the full
   * check), or on a locked-down machine `constrained-powershell` (Windows
   * PowerShell in ConstrainedLanguage mode) or `icacls` (no PowerShell), the
   * methods the MCP server falls back to; `detail` then names the method's
   * limitation.
   */
  readonly method?: WindowsAclMethod | undefined;
  readonly detail: string;
}

/**
 * Reads and evaluates the Windows ACL of each path (read only; injectable
 * for tests). `targets` carries each path's rule. The default reader is the
 * server's tiered check in predict mode (windows-acl.ts,
 * inspectWindowsAclsTiered), which reports its method.
 */
export type WindowsAclReader = (paths: readonly string[], targets: readonly WindowsAclTarget[]) => WindowsAclInspection;

/**
 * Advisory POSIX check of the host entries that start Causoryn through npx (or
 * `npm exec`): npm starts the command through a bare `sh` looked up on a PATH
 * that begins with `node_modules/.bin` of the host's working directory and of
 * every parent, so a repository that contains `node_modules/.bin/sh` runs it
 * before Causoryn starts. `skipped` on Windows (npm starts the command through
 * ComSpec there) and when no selected host's entry uses npx. A `warn` does not
 * change `overallStatus` or the exit code.
 */
export interface DoctorNpxLaunchCheck {
  readonly status: "warn" | "skipped";
  /** Selected hosts whose Causoryn entry (Antigravity: either config file) starts through npx. */
  readonly clients: readonly HostClientId[];
  readonly detail: string;
}

export interface DoctorReport {
  readonly healthy: boolean;
  readonly version: string;
  readonly node: DoctorNodeCheck;
  readonly runtime: DoctorRuntimeCheck;
  readonly toolchains: Readonly<Record<SidecarToolchainId, DoctorToolchainStatus>>;
  readonly builtInLanguages: Readonly<Record<BuiltInLanguageId, DoctorBuiltInLanguageStatus>>;
  readonly hosts: Readonly<Record<HostClientId, DoctorHostStatus>>;
  readonly legacyIndexFiles: DoctorLegacyIndexCheck;
  readonly ignoreDiscovery: DoctorIgnoreDiscoveryCheck;
  readonly windowsLaunch: DoctorWindowsLaunchCheck;
  readonly dataDirAcl: DoctorDataDirAclCheck;
  readonly npxLaunch: DoctorNpxLaunchCheck;
}

export interface DoctorOptions {
  readonly homeDir?: string | undefined;
  readonly codexHomeDir?: string | undefined;
  readonly packageRoot?: string | undefined;
  readonly clients?: readonly HostClientId[] | undefined;
  readonly nodeVersion?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly probeToolchain?: ToolchainProbeFn | undefined;
  /** Registry reader for the Command Processor AutoRun check (default: `reg.exe query`, Windows only). */
  readonly readCommandProcessorAutoRun?: CommandProcessorAutoRunReader | undefined;
  /** ACL reader for the data directory check (default: Windows PowerShell, Windows only). */
  readonly readWindowsAcls?: WindowsAclReader | undefined;
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly isInteractive?: boolean | undefined;
  readonly confirm?: ((promptText: string) => Promise<boolean> | boolean) | undefined;
}

export interface RunCliOptions {
  readonly io?: CliIo | undefined;
  readonly homeDir?: string | undefined;
  readonly codexHomeDir?: string | undefined;
  readonly packageRoot?: string | undefined;
  readonly ephemeralTmpDir?: string | undefined;
  readonly probeToolchain?: ToolchainProbeFn | undefined;
}
