import path from "node:path";

import { CHECK_USAGE, CheckUsageError, parseCheckArgs, type CheckOptions } from "./check-args.js";
import { CheckRuntimeError, describeError } from "./check-errors.js";
import { runChecks } from "./check-runner.js";
import type { CheckReport } from "./check-types.js";
import { exitCodeForReport } from "./fail-on.js";
import { resolveOutputTarget, writeReportFile } from "./output-writer.js";
import { formatJsonReport } from "./report-json.js";
import { formatTextReport } from "./report-text.js";
import { serializeSarif } from "./sarif.js";

/**
 * Entry of `causoryn check` (Ring 3): parse, validate the output target, run, format,
 * deliver, and return the exit code. stdout carries only the report; every other line goes
 * to stderr. Exit codes: 0 = no finding at or above --fail-on, 1 = findings, 2 = usage or
 * runtime error (nothing is written to stdout then).
 */

export const CHECK_TOOL_NAME = "causoryn";

export interface CheckIo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Writes to stdout and resolves when the text was flushed. */
  readonly stdout: (text: string) => Promise<void>;
  readonly stderr: (text: string) => void;
  /** Package version for `tool.driver.version`. */
  readonly version: string;
}

function render(report: CheckReport, format: CheckOptions["format"]): string {
  if (format === "sarif") return serializeSarif(report);
  if (format === "json") return formatJsonReport(report);
  return formatTextReport(report);
}

/** stdout can fail (a closed pipe, a full disk): that is a runtime error with one fixed line, not a crash. */
async function writeStdout(io: CheckIo, text: string): Promise<void> {
  try {
    await io.stdout(text);
  } catch {
    throw new CheckRuntimeError("the report could not be written to stdout");
  }
}

async function execute(options: CheckOptions, io: CheckIo): Promise<number> {
  // Fail on an unusable --output before the (long) analysis, not after it.
  if (options.output !== undefined) {
    resolveOutputTarget({
      target: options.output,
      cwd: io.cwd,
      workspaceRoot: path.resolve(io.cwd, options.workspace),
    });
  }
  const { report, canonicalRoot } = await runChecks({
    options,
    cwd: io.cwd,
    env: io.env,
    log: (message) => io.stderr(`${message}\n`),
    toolName: CHECK_TOOL_NAME,
    toolVersion: io.version,
  });
  const content = render(report, options.format);
  if (options.output === undefined) {
    await writeStdout(io, content);
  } else {
    writeReportFile({ target: options.output, content, cwd: io.cwd, workspaceRoot: canonicalRoot });
  }
  return exitCodeForReport(report, options.failOn);
}

export async function runCheckCommand(argv: readonly string[], io: CheckIo): Promise<number> {
  let options: CheckOptions;
  try {
    options = parseCheckArgs(argv);
  } catch (error) {
    if (error instanceof CheckUsageError) {
      io.stderr(`[causoryn] error: ${error.message}\nRun \`causoryn check --help\` for usage.\n`);
      return 2;
    }
    throw error;
  }
  try {
    if (options.help) {
      await writeStdout(io, CHECK_USAGE);
      return 0;
    }
    return await execute(options, io);
  } catch (error) {
    const workspaceRoot =
      options.workspace.startsWith("\\\\") || options.workspace.startsWith("//")
        ? undefined
        : path.resolve(io.cwd, options.workspace);
    io.stderr(`[causoryn] error: ${describeError(error, workspaceRoot)}\n`);
    return 2;
  }
}
