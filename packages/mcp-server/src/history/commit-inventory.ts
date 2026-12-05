import path from "node:path";

import { sha256Hex, utf8Encode } from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import { TIMELINE_SNAPSHOT_BLOB_PATH } from "@causoryn/graph";
import { isBuildInputPath, type InventoryEntry } from "@causoryn/indexing";
import {
  compileIgnoreRuleSet,
  IGNORE_MATCH_WORK_BUDGET,
  ignoreRuleSetInputOf,
  type WorkspacePolicyConfig,
} from "@causoryn/workspace";
import {
  assertValidBlobPath,
  readGitBlob,
  readGitTree,
} from "@causoryn/workspace/git";

import type { ServiceDeps } from "../tools/shared/service-deps.js";
import {
  CommitAnalysisLimitError,
  type CommitAnalysisMeter,
  type PathRuling,
} from "./types.js";

const BLOB_READ_CONCURRENCY = 6;
/** The synchronous policy checks yield to the event loop after this many tree entries. */
const POLICY_YIELD_EVERY = 64;
/**
 * Ignore-matching steps after which the commit inventory walk yields as well
 * (about 40-50 ms of matching on current hardware).
 */
const POLICY_YIELD_WORK = 2_000_000;
const SYMLINK_MODE = "120000";

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Path-only part of the workspace policy for a file path: "excluded" when an
 * ignore rule matches the file or one of its directories, or the extension
 * filter excludes it; "undecided" when the ignore decision runs out of its work
 * budget (the caller reports the path as not analyzed, never drops it silently);
 * "included" otherwise. The ignore decision is the policy's own
 * (compileIgnoreRuleSet over ignoreRuleSetInputOf: the folded configuration,
 * secret / VCS and core.ignorecase rules, a work budget per decision). Matcher
 * steps are added to `work.steps` when given. Exported for tests.
 */
export function pathRuleFilter(
  config: WorkspacePolicyConfig,
  work?: { steps: number },
): (relativePath: string) => PathRuling {
  const ignoreInput = ignoreRuleSetInputOf(config);
  const ignoreRules = compileIgnoreRuleSet(ignoreInput.patterns, { foldedPatterns: ignoreInput.foldedPatterns });
  return (relativePath) => {
    const budget = { remaining: IGNORE_MATCH_WORK_BUDGET };
    const outcome = ignoreRules.match(relativePath, false, budget);
    if (work !== undefined) work.steps += IGNORE_MATCH_WORK_BUDGET - Math.max(0, budget.remaining);
    if (outcome.kind === "budget-exhausted") {
      return "undecided";
    }
    if (outcome.kind === "matched") {
      return "excluded";
    }
    const extension = path.posix.extname(relativePath).toLowerCase();
    if (config.extensionFilterMode === "blacklist") {
      return extension !== "" && config.binaryExtensions.includes(extension) ? "excluded" : "included";
    }
    return config.allowedExtensions.includes(extension) ? "included" : "excluded";
  };
}

/**
 * Policy-allowed files of `commitSha`, read from git objects into inventory
 * entries (same hash as the on-disk inventory: sha256 of the UTF-8 re-encoded
 * text). Throws CommitAnalysisLimitError above `maxFiles` and
 * HistoryBudgetError when `meter` stops the analysis (a byte budget, or the
 * deadline: checked between tree entries and blob reads; a git process
 * killed by its deadline-bounded timeout is reported as the deadline).
 *
 * `buildInputPaths` are the tree's regular blobs (no symlink, no gitlink, a
 * path the read API accepts) the analyzers treat as build/project files
 * (isBuildInputPath), sorted: the analyzers read those regardless of the
 * ignore rules, so they are listed before the ignore rules apply; the content
 * is read by readCommitBuildInputs.
 */
export async function collectCommitInventory(
  deps: Pick<ServiceDeps, "policy">,
  canonicalRoot: string,
  commitSha: string,
  maxFiles: number,
  meter: CommitAnalysisMeter,
): Promise<{
  readonly entries: InventoryEntry[];
  readonly skippedFiles: number;
  readonly buildInputPaths: string[];
}> {
  meter.checkDeadline();
  let tree: Awaited<ReturnType<typeof readGitTree>>;
  try {
    tree = await readGitTree(canonicalRoot, commitSha, { timeoutMs: meter.gitTimeoutMs() });
  } catch (error) {
    meter.checkDeadline();
    throw error;
  }
  const maxFileBytes = deps.policy.config.maxFileBytes;
  // Ignore-matching work of this walk: besides every POLICY_YIELD_EVERY entries,
  // the walk also yields once POLICY_YIELD_WORK matcher steps were spent, so a
  // crafted ignore configuration cannot hold the event loop for seconds.
  const ignoreWork = { steps: 0, budgetDenials: 0 };
  const ruleOf = pathRuleFilter(deps.policy.config, ignoreWork);
  const candidates: string[] = [];
  const buildInputPaths: string[] = [];
  let skippedFiles = 0;
  let visited = 0;
  let stepsAtYield = 0;
  for (const entry of tree) {
    visited += 1;
    if (visited % POLICY_YIELD_EVERY === 0 || ignoreWork.steps - stepsAtYield >= POLICY_YIELD_WORK) {
      stepsAtYield = ignoreWork.steps;
      await yieldToEventLoop();
      meter.checkDeadline();
    }
    // Submodules (gitlinks) are "commit" entries; symlinks are blobs with mode 120000.
    if (entry.type !== "blob" || entry.mode === SYMLINK_MODE) continue;
    if (entry.path === TIMELINE_SNAPSHOT_BLOB_PATH) continue;
    // A path git can hold but the read API refuses (':', '\', control
    // characters, leading '-') never reaches the policy's filesystem checks.
    try {
      assertValidBlobPath(entry.path);
    } catch {
      skippedFiles += 1;
      continue;
    }
    if (isBuildInputPath(entry.path)) buildInputPaths.push(entry.path);
    // Ignore rules and extension filter on the commit's own path: such a file
    // is not part of the inventory in any checkout, so it is left out silently.
    // A path the ignore rules cannot decide within their budget is reported.
    const ruling = ruleOf(entry.path);
    if (ruling === "excluded") continue;
    if (ruling === "undecided") {
      skippedFiles += 1;
      continue;
    }
    // The full policy decision also depends on the working tree (a link on the
    // path, a Windows name alias): a file it refuses is reported as skipped.
    // Content comes from git objects, so the working tree's on-disk spelling is
    // not what is read (namesFromDirectoryListing skips that re-check).
    const decision = deps.policy.checkFile(canonicalRoot, path.resolve(canonicalRoot, entry.path), 0, {
      ignoreWork,
      namesFromDirectoryListing: true,
    });
    if (!decision.allowed) {
      skippedFiles += 1;
      continue;
    }
    candidates.push(entry.path);
    if (candidates.length > maxFiles) {
      throw new CommitAnalysisLimitError(
        `the commit has more than index.maxFiles (${String(maxFiles)}) files the workspace rules would analyze`,
      );
    }
  }

  const read: Array<InventoryEntry | undefined> = new Array<InventoryEntry | undefined>(candidates.length);
  let next = 0;
  // The first failure stops every reader at its next file; it is rethrown
  // once all readers have returned, so no read outlives the analysis.
  const state: { failure?: { readonly error: unknown } } = {};
  const readNext = async (): Promise<void> => {
    while (state.failure === undefined) {
      const index = next;
      next += 1;
      const relativePath = candidates[index];
      if (relativePath === undefined) return;
      let content: string;
      try {
        meter.checkDeadline();
        content = await readGitBlob(canonicalRoot, commitSha, relativePath, {
          maxBufferBytes: maxFileBytes,
          timeoutMs: meter.gitTimeoutMs(),
        });
      } catch (error) {
        if (error instanceof GraphRepositoryError && /maxBuffer/i.test(error.message)) {
          skippedFiles += 1;
          continue;
        }
        state.failure ??= { error: meter.deadlineError() ?? error };
        return;
      }
      const sizeBytes = Buffer.byteLength(content, "utf8");
      if (sizeBytes > maxFileBytes) {
        skippedFiles += 1;
        continue;
      }
      try {
        meter.acceptBytes(sizeBytes);
      } catch (error) {
        state.failure ??= { error };
        return;
      }
      read[index] = { relativePath, sizeBytes, contentHash: sha256Hex(utf8Encode(content)), content };
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(BLOB_READ_CONCURRENCY, candidates.length) }, () => readNext()),
  );
  if (state.failure !== undefined) throw state.failure.error;
  return {
    entries: read.filter((entry): entry is InventoryEntry => entry !== undefined),
    skippedFiles,
    buildInputPaths: buildInputPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}
