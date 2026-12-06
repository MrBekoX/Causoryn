import { GraphRepositoryError } from "@causoryn/domain/ports";

import { CausorynToolError, type ErrorGuidance } from "../../errors.js";
import { graphErrorToToolError } from "./graph-errors.js";

/**
 * Error mapping of the insights tools (`causoryn_insights`, `causoryn_git_insights`).
 *
 * No new error code: the library errors of the graph and git-history insights map to
 * the existing codes. Messages that can carry a path or git's own stderr are replaced
 * by fixed text and the original goes to the server log; messages the libraries build
 * from schema issues (field name, bound) pass through, clipped.
 */

const GIT_GUIDANCE: ErrorGuidance = {
  retryable: false,
  userAction:
    "Run this mode in a workspace that is a git repository with a readable history and an installed git (2.24 or newer; 2.31 for mergePolicy first-parent), and pass a ref that exists; the analysed workspace root must be the repository root (a subdirectory of a repository is not read); shallow clones only hold the commits they fetched",
};

const GIT_STOPPED_GUIDANCE: ErrorGuidance = {
  retryable: false,
  userAction:
    "Lower maxCommits or maxAgeDays so git has less history to read (churn and coupling), or retry when the machine is less busy; the ownership mode reads one file and has no such limit",
};

const CODEOWNERS_GUIDANCE: ErrorGuidance = {
  retryable: false,
  userAction:
    "Fix the CODEOWNERS file at the requested ref: keep it under 3 MiB, free of NUL bytes and within the rule limit",
};

const CODEOWNERS_NOT_REGULAR_GUIDANCE: ErrorGuidance = {
  retryable: false,
  userAction:
    "CODEOWNERS must be a regular file inside the workspace (links are not followed); fix or replace it, or read a committed ref instead of working-tree",
};

const GIT_QUERY_PREFIX = "git does not understand part of the history query.";
/**
 * What the git launcher writes into the message of a process that was stopped (its time
 * limit ran out, or a signal ended it); the git readers may relabel the code around it
 * (ref-not-found, blob-not-found), so the phrase is what identifies a stop. Pinned by a
 * test that drives a stopped process through the real launcher.
 */
const GIT_STOPPED_PHRASE = "was stopped before it finished";
const GIT_SAID_MARKER = " (git said:";
const MAX_PASS_THROUGH_CHARS = 300;

function clip(message: string): string {
  return message.length <= MAX_PASS_THROUGH_CHARS ? message : `${message.slice(0, MAX_PASS_THROUGH_CHARS)}...`;
}

/** The version advice of the library's own message, without what git said (which may hold paths). */
function gitVersionAdvice(message: string): string | undefined {
  if (!message.startsWith(GIT_QUERY_PREFIX)) return undefined;
  const said = message.indexOf(GIT_SAID_MARKER);
  return clip(said === -1 ? message : message.slice(0, said));
}

function gitFailure(message: string, log: ((line: string) => void) | undefined, code: string, original: string): CausorynToolError {
  log?.(`insights git failure ${code} mapped to INVALID_REVISION: ${original}`);
  return CausorynToolError.withGuidance({
    code: "INVALID_REVISION",
    message,
    guidance: GIT_GUIDANCE,
  });
}

export function insightsErrorToToolError(
  error: { readonly code: string; readonly message: string },
  log?: (message: string) => void,
): CausorynToolError {
  if (error.message.includes(GIT_STOPPED_PHRASE)) {
    // A resource bound, not a bad ref: tell the caller to ask for less history.
    log?.(`insights git process stopped (${error.code}) mapped to LIMIT_EXCEEDED: ${error.message}`);
    return CausorynToolError.withGuidance({
      code: "LIMIT_EXCEEDED",
      message: "git was stopped before it finished (its time limit ran out or it was ended by a signal)",
      guidance: GIT_STOPPED_GUIDANCE,
    });
  }
  switch (error.code) {
    case "graph/insights-invalid-input":
    case "insights/invalid-options":
    case "insights/invalid-input":
      return new CausorynToolError("INVALID_ARGUMENT", clip(error.message));
    case "graph/insights-snapshot-state":
      return new CausorynToolError("INDEX_NOT_READY", clip(error.message));
    case "insights/git-output-too-large":
      return new CausorynToolError(
        "LIMIT_EXCEEDED",
        "the git history output exceeded the byte budget; lower maxCommits or maxAgeDays",
      );
    case "insights/codeowners-rejected":
    case "compare/blob-too-large":
      // The CODEOWNERS file is the only blob the insights read; its content is the problem.
      log?.(`insights CODEOWNERS rejected (${error.code}): ${error.message}`);
      return CausorynToolError.withGuidance({
        code: "POLICY_INVALID",
        message: "the CODEOWNERS file cannot be used (over 3 MiB, a NUL byte, or too many rules)",
        guidance: CODEOWNERS_GUIDANCE,
      });
    case "compare/invalid-blob-path":
      // working-tree reads refuse a link, a directory or a path that leaves the root: the
      // workspace content is at fault, not the caller's arguments (PATH_DENIED, like a refused layout).
      log?.(`insights CODEOWNERS path refused (${error.code}): ${error.message}`);
      return CausorynToolError.withGuidance({
        code: "PATH_DENIED",
        message:
          "the CODEOWNERS file was refused: it must be a regular file inside the workspace (links are not followed)",
        guidance: CODEOWNERS_NOT_REGULAR_GUIDANCE,
      });
    case "insights/git-log-failed": {
      const advice = gitVersionAdvice(error.message);
      return gitFailure(
        advice ?? "git could not read the history of this repository (the reason is in the server log)",
        log,
        error.code,
        error.message,
      );
    }
    case "compare/ref-not-found":
      return gitFailure("the git ref could not be resolved in this repository", log, error.code, error.message);
    case "compare/git-unexpected-output":
      return gitFailure(
        "git answered in a form this server could not read (the reason is in the server log)",
        log,
        error.code,
        error.message,
      );
    case "compare/git-unavailable":
    case "compare/git-command-failed":
      return gitFailure(
        "git could not read this workspace's repository (the reason is in the server log)",
        log,
        error.code,
        error.message,
      );
    default:
      return graphErrorToToolError(error, log);
  }
}

export function runInsights<T>(logger: (message: string) => void, work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof GraphRepositoryError) throw insightsErrorToToolError(error, logger);
    throw error;
  }
}

export async function runInsightsAsync<T>(
  logger: (message: string) => void,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof GraphRepositoryError) throw insightsErrorToToolError(error, logger);
    throw error;
  }
}
