import type { FailOn } from "./fail-on.js";

/**
 * Argument grammar of `causoryn check` (Ring 3, pure). Every invalid combination is
 * rejected here, before any file, git or index work starts; a rejection is exit code 2.
 */

export type CheckFormat = "sarif" | "text" | "json";
export type RequestedCheck = "architecture" | "contracts";
export type InsightName = "dead-code" | "dependencies";

export interface CheckOptions {
  /** Workspace path as typed (resolved against the current directory by the runner). */
  readonly workspace: string;
  readonly base?: string;
  readonly format: CheckFormat;
  readonly output?: string;
  readonly failOn: FailOn;
  /** Explicit `--checks` list (strict); absent means the default selection. */
  readonly checks?: readonly RequestedCheck[];
  readonly insights: readonly InsightName[];
  /** Workspace-relative contract spec files (the "after" side; the "before" side is read from `--base`). */
  readonly contracts: readonly string[];
  readonly help: boolean;
}

export class CheckUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckUsageError";
  }
}

export const MAX_BASE_LENGTH = 200;
export const MAX_CONTRACT_PATH_LENGTH = 1024;
export const MAX_CONTRACT_FILES = 50;

export const CHECK_USAGE = `Usage:
  causoryn check [<workspace>] [--base <ref>] [--format <sarif|text|json>] [--output <file>]
                 [--fail-on <error|warning|note|none>] [--checks <architecture,contracts>]
                 [--insights <dead-code,dependencies>] [--contract <path>]...

Runs Causoryn's deterministic checks without an MCP host and reports them as SARIF 2.1.0,
text or JSON. The workspace is read-only; the index is built in memory.

Options:
  <workspace>          Workspace root (default: the current directory).
  --base <ref>         Git commit, branch or tag. The architecture rules (and baseline) are
                       read from it, so a change cannot weaken the rules it is checked
                       against; it is also the "before" side of --contract files. An explicit
                       --base never falls back to working-tree rules. Without it the rules
                       come from HEAD (which a pull request controls), and from the working
                       tree (with a warning) if HEAD cannot be read.
  --format <name>      text (default), sarif or json. The report goes to stdout.
  --output <file>      Write the report to this file instead of stdout. Only the path you
                       name is written; the directory must exist. The name must not start
                       with a dash, be a Windows device name (CON, NUL, COM1, ...), contain
                       a colon, or lie inside the workspace's .git or .causoryn.
  --fail-on <level>    Lowest level that fails the run: error (default), warning, note, none.
  --checks <list>      architecture and/or contracts. Default: architecture, plus contracts
                       when --contract is given. An explicit list is the CI gate (strict):
                       a check that cannot run, rules read from the working tree, a
                       contract file that yields no contract, or tracked source files
                       skipped as too large, link/special or unreadable, colliding tracked
                       paths, or ignored files the change added or modified since --base
                       end the run with exit code 2 (other ignored files do not). The
                       analysed set is the files tracked at HEAD; untracked ones are counted.
  --insights <list>    Optional dead-code and/or dependencies findings (notes and warnings).
  --contract <path>    Workspace-relative contract spec file (OpenAPI, AsyncAPI, JSON Schema,
                       SQL, protobuf); repeatable. Needs --base.
  --help, -h           Show this help.

Exit codes:
  0  no finding at or above --fail-on
  1  at least one finding at or above --fail-on
  2  usage or runtime error (no report is written; one error line goes to stderr)
`;

const FORMATS: readonly CheckFormat[] = ["sarif", "text", "json"];
const FAIL_LEVELS: readonly FailOn[] = ["error", "warning", "note", "none"];
const CHECK_NAMES: readonly RequestedCheck[] = ["architecture", "contracts"];
const INSIGHT_NAMES: readonly InsightName[] = ["dead-code", "dependencies"];
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--base",
  "--format",
  "--output",
  "--fail-on",
  "--checks",
  "--insights",
  "--contract",
]);

function parseList<T extends string>(flag: string, value: string, allowed: readonly T[]): T[] {
  const parts = value.split(",");
  const out = new Set<T>();
  for (const part of parts) {
    const match = allowed.find((candidate) => candidate === part);
    if (match === undefined) {
      throw new CheckUsageError(`${flag} must be a comma-separated list of: ${allowed.join(", ")}`);
    }
    out.add(match);
  }
  return [...out].sort();
}

function pickOne<T extends string>(flag: string, value: string, allowed: readonly T[]): T {
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new CheckUsageError(`${flag} must be one of: ${allowed.join(", ")}`);
  }
  return match;
}

function validateContractPath(value: string): void {
  if (value.length > MAX_CONTRACT_PATH_LENGTH) {
    throw new CheckUsageError(`--contract path is longer than ${String(MAX_CONTRACT_PATH_LENGTH)} characters`);
  }
  const slashed = value.replace(/\\/g, "/");
  const absolute = slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed);
  if (absolute || slashed.split("/").includes("..")) {
    throw new CheckUsageError('--contract must be a workspace-relative path without ".." segments');
  }
}

/** Parses the arguments after `causoryn check`. Throws `CheckUsageError`. */
export function parseCheckArgs(argv: readonly string[]): CheckOptions {
  for (const token of argv) {
    if (token.includes("\0")) {
      throw new CheckUsageError("arguments must not contain a NUL byte");
    }
  }

  const seen = new Set<string>();
  const values = new Map<string, string>();
  const contracts: string[] = [];
  const positionals: string[] = [];
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (!token.startsWith("-")) {
      positionals.push(token);
      continue;
    }
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const name = equals === -1 ? token : token.slice(0, equals);
    if (!VALUE_FLAGS.has(name)) {
      throw new CheckUsageError(`unknown option: ${JSON.stringify(name)}`);
    }
    let value: string | undefined;
    if (equals !== -1) {
      value = token.slice(equals + 1);
    } else {
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        index += 1;
      }
    }
    if (value === undefined || value.length === 0) {
      throw new CheckUsageError(`${name} requires a value`);
    }
    if (name === "--output" && value.startsWith("-")) {
      throw new CheckUsageError("--output must not start with a dash (write ./-name for a file named like that)");
    }
    if (name === "--contract") {
      contracts.push(value);
      continue;
    }
    if (seen.has(name)) {
      throw new CheckUsageError(`${name} was given more than once`);
    }
    seen.add(name);
    values.set(name, value);
  }

  if (positionals.length > 1) {
    throw new CheckUsageError("at most one workspace path may be given");
  }

  const base = values.get("--base");
  if (base !== undefined) {
    if (base.length > MAX_BASE_LENGTH) {
      throw new CheckUsageError(`--base is longer than ${String(MAX_BASE_LENGTH)} characters`);
    }
    if (base.startsWith("-")) {
      throw new CheckUsageError("--base must not start with a dash");
    }
  }

  if (contracts.length > MAX_CONTRACT_FILES) {
    throw new CheckUsageError(`at most ${String(MAX_CONTRACT_FILES)} --contract files are allowed`);
  }
  for (const contract of contracts) validateContractPath(contract);

  const formatValue = values.get("--format");
  const failOnValue = values.get("--fail-on");
  const checksValue = values.get("--checks");
  const insightsValue = values.get("--insights");
  const output = values.get("--output");
  const checks = checksValue === undefined ? undefined : parseList("--checks", checksValue, CHECK_NAMES);
  const insights = insightsValue === undefined ? [] : parseList("--insights", insightsValue, INSIGHT_NAMES);

  if (contracts.length > 0 && base === undefined) {
    throw new CheckUsageError("--contract requires --base (the before side is read from that git ref)");
  }
  if (checks?.includes("contracts") === true && contracts.length === 0) {
    throw new CheckUsageError("the contracts check needs at least one --contract file");
  }

  return {
    workspace: positionals[0] ?? ".",
    ...(base === undefined ? {} : { base }),
    format: formatValue === undefined ? "text" : pickOne("--format", formatValue, FORMATS),
    ...(output === undefined ? {} : { output }),
    failOn: failOnValue === undefined ? "error" : pickOne("--fail-on", failOnValue, FAIL_LEVELS),
    ...(checks === undefined ? {} : { checks }),
    insights,
    contracts,
    help,
  };
}
