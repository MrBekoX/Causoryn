import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { GuardError } from "@causoryn/graph";

import { CausorynConfigError, parseCausorynServerConfig, type CausorynServerConfig } from "../config.js";
import { createCausorynContext, type CausorynContext } from "../context.js";
import { CausorynToolError } from "../errors.js";
import { requireAuthorizedWorkspace } from "../tools/shared/service-deps.js";
import type { CheckOptions } from "./check-args.js";
import { CheckRuntimeError, describeError } from "./check-errors.js";
import {
  enforceStrictCoverage,
  prepareAnalysis,
  runArchitecture,
  runContracts,
  runInsights,
  selectChecks,
  type Analysis,
  type StageEnv,
  type StageOutput,
} from "./check-stages.js";
import type { CheckName, CheckNotification, CheckReport, CheckStatus } from "./check-types.js";
import { EMPTY_TOTALS, addTotals, countFindings } from "./findings-cap.js";
import { rejectsUncOrDevice } from "./path-guard.js";

/**
 * Runs the selected checks for `causoryn check` over the same composition the MCP server
 * uses: `createCausorynContext` (in-memory repository, same workspace access policy and
 * limits), `projectWorkingTree` (scratch index), `loadGuardInputs` (trusted rules from the
 * git ref) and `findViolations`. Nothing is written: no data database is opened and the
 * analysed workspace is only read.
 */

export interface CheckRunInput {
  readonly options: CheckOptions;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** stderr logger (never stdout). */
  readonly log: (message: string) => void;
  readonly toolName: string;
  readonly toolVersion: string;
}

export interface CheckRunResult {
  readonly report: CheckReport;
  /** Real path of the analysed workspace (used to protect its .git and .causoryn from --output). */
  readonly canonicalRoot: string;
}

/** The read-side keys of `CAUSORYN_CONFIG` that `check` honours; storage, wiki and output are dropped. */
const SHARED_CONFIG_KEYS = [
  "ignore",
  "extraIgnore",
  "gitignorePatterns",
  "gitignoreIgnoreCase",
  "binaryExtensions",
  "extensionFilterMode",
  "allowedExtensions",
  "maxFileBytes",
  "index",
] as const;

function readSharedConfig(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const raw = env["CAUSORYN_CONFIG"];
  if (raw === undefined || raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CheckRuntimeError("CAUSORYN_CONFIG is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CheckRuntimeError("CAUSORYN_CONFIG must be a JSON object");
  }
  const source = parsed as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of SHARED_CONFIG_KEYS) {
    if (Object.hasOwn(source, key)) picked[key] = source[key];
  }
  return picked;
}

function resolveWorkspace(workspace: string, cwd: string): string {
  const absolute = path.resolve(cwd, workspace);
  if (rejectsUncOrDevice(workspace, absolute)) {
    throw new CheckRuntimeError("the workspace must not be a UNC or Win32 device path");
  }
  let real: string;
  try {
    real = realpathSync(absolute);
    if (!statSync(real).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new CheckRuntimeError("the workspace path does not exist or is not a directory");
  }
  return real;
}

/** Turns the typed errors of the reused server code into a printable runtime error. */
function asRuntimeError(error: unknown): unknown {
  if (error instanceof CheckRuntimeError) return error;
  if (error instanceof CausorynToolError) return new CheckRuntimeError(describeError(error));
  if (error instanceof GuardError) {
    return new CheckRuntimeError(`architecture rules are invalid: ${describeError(error)}`);
  }
  return error;
}

/**
 * The analysis configuration: the operator's `CAUSORYN_CONFIG` read-side keys over the default
 * ignore list. The workspace's own ignore files (`.gitignore`, `.git/info/exclude`) are
 * deliberately not read: they are part of the change under check, so a change must not be
 * able to hide a file from the analysis. What the default list and the operator's own
 * patterns leave out is named by the tracked-file comparison, not decided by the tree.
 */
function buildConfig(root: string, sharedConfig: Record<string, unknown>): CausorynServerConfig {
  try {
    // autoIndex is off: the context never starts its own index; this run projects once.
    return parseCausorynServerConfig({ ...sharedConfig, allowRoots: [root], autoIndex: false });
  } catch (error) {
    if (error instanceof CausorynConfigError) {
      throw new CheckRuntimeError(`configuration error: ${describeError(error)}`);
    }
    throw error;
  }
}

export async function runChecks(input: CheckRunInput): Promise<CheckRunResult> {
  const root = resolveWorkspace(input.options.workspace, input.cwd);
  const config = buildConfig(root, readSharedConfig(input.env));
  const context = createCausorynContext(config, { logger: input.log });
  try {
    const canonicalRoot = requireAuthorizedWorkspace(context, context.config.workspaceId);
    const report = await evaluate(input, context, canonicalRoot);
    return { report, canonicalRoot };
  } catch (error) {
    throw asRuntimeError(error);
  } finally {
    context.close();
  }
}

async function evaluate(input: CheckRunInput, context: CausorynContext, canonicalRoot: string): Promise<CheckReport> {
  const { options } = input;
  const env: StageEnv = { options, context, canonicalRoot, strict: options.checks !== undefined, log: input.log };
  const selected = selectChecks(options);
  const wantsInsights = selected.deadCode || selected.dependencies;
  let analysis: Analysis | undefined;
  if (selected.architecture || wantsInsights) analysis = await prepareAnalysis(env);

  const outputs: StageOutput[] = [];
  if (analysis !== undefined && selected.architecture) outputs.push(await runArchitecture(env, analysis.snapshot));
  if (selected.contracts) outputs.push(await runContracts(env));
  if (analysis !== undefined) {
    // After the checks, so a missing or untrusted rules file is named before a coverage gap.
    enforceStrictCoverage(env.strict, analysis.tracked);
    if (wantsInsights) outputs.push(runInsights(analysis, selected));
  }
  return assembleReport(input, analysis?.notifications ?? [], outputs);
}

const NOT_REQUESTED: readonly (readonly [CheckName, CheckStatus])[] = [
  ["architecture", "not_requested"],
  ["contracts", "not_requested"],
  ["dead-code", "not_requested"],
  ["dependencies", "not_requested"],
];

function assembleReport(
  input: CheckRunInput,
  analysisNotifications: readonly CheckNotification[],
  outputs: readonly StageOutput[],
): CheckReport {
  const findings = outputs.flatMap((output) => output.findings);
  const omitted = outputs.reduce((sum, output) => addTotals(sum, output.omitted), EMPTY_TOTALS);
  const status = new Map<CheckName, CheckStatus>(NOT_REQUESTED);
  for (const output of outputs) {
    for (const [name, value] of output.statuses) status.set(name, value);
  }
  const notifications: CheckNotification[] = [
    ...analysisNotifications,
    ...outputs.flatMap((output) => output.notifications),
  ];
  if (input.options.base !== undefined) {
    notifications.push({
      code: "change-checks-not-in-check",
      level: "note",
      message:
        "Graph diff and test plan need a base snapshot and are not part of causoryn check; run causoryn_verify_change in an MCP host for them.",
    });
  }
  return {
    toolName: input.toolName,
    toolVersion: input.toolVersion,
    findings,
    totals: addTotals(countFindings(findings), omitted),
    notifications,
    checks: [...status.entries()].map(([name, value]) => ({ name, status: value })),
  };
}
