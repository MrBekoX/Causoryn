import type { SnapshotGraph } from "@causoryn/domain";
import { findViolations } from "@causoryn/graph";
import {
  collectInventoryAsync,
  collectInventoryForPathsAsync,
  type InventoryEntry,
} from "@causoryn/indexing";
import type { VerifyRulesProvenance } from "@causoryn/verification";

import type { CausorynContext } from "../context.js";
import { loadGuardInputs, projectWorkingTree } from "../tools/verify/guard-inputs.js";
import { resolveTrustedCommit } from "../tools/verify/trusted-git.js";
import { architectureFindings, MAX_ARCHITECTURE_FINDINGS } from "./architecture-findings.js";
import type { CheckOptions } from "./check-args.js";
import { CheckRuntimeError } from "./check-errors.js";
import type { CheckFinding, CheckName, CheckNotification, CheckStatus, FindingTotals } from "./check-types.js";
import { contractFindings, MAX_CONTRACT_FINDINGS } from "./contract-findings.js";
import { EMPTY_TOTALS, addTotals, capFindings, hasOmitted, truncatedNote } from "./findings-cap.js";
import {
  deadCodeInsight,
  dependencyInsight,
  manifestsSkippedNotification,
  type InsightResult,
} from "./insight-findings.js";
import { selectManifests, type ManifestSelection } from "./manifest-reader.js";
import { redactAbsolutePaths, sanitizeText } from "./sanitize.js";
import {
  buildCommittedScope,
  countUntrackedSourceFiles,
  NOT_COMPARED,
  resolveCommittedTrees,
  selectTrackedCandidatePaths,
  strictBlockers,
  type CommittedScope,
  type TrackedFilesSummary,
} from "./tracked-files.js";

/**
 * The stages of one `causoryn check` run (Ring 3): the shared analysis (inventory, scratch
 * index, tracked-file comparison), the architecture check, the contract check and the
 * insights. Each stage returns plain data; `check-runner.ts` assembles the report.
 *
 * Strict mode is the CI gate: an explicit `--checks` turns "not evaluated", rules read from
 * the working tree and tracked source files that were not analysed into a runtime error
 * (exit code 2) instead of a notification.
 */

export interface StageEnv {
  readonly options: CheckOptions;
  readonly context: CausorynContext;
  readonly canonicalRoot: string;
  readonly strict: boolean;
  /** stderr logger (never stdout). */
  readonly log: (message: string) => void;
}

export interface StageOutput {
  /** The findings to write (capped, severest first). */
  readonly findings: readonly CheckFinding[];
  /** Findings that are not written but are part of the totals. */
  readonly omitted: FindingTotals;
  readonly notifications: readonly CheckNotification[];
  readonly statuses: readonly (readonly [CheckName, CheckStatus])[];
}

export interface Analysis {
  readonly snapshot: SnapshotGraph;
  readonly manifests: ManifestSelection;
  readonly notifications: readonly CheckNotification[];
  /** Tracked source files that were not analysed, or `undefined` when they could not be compared. */
  readonly tracked: TrackedFilesSummary | undefined;
}

export interface SelectedChecks {
  readonly architecture: boolean;
  readonly contracts: boolean;
  readonly deadCode: boolean;
  readonly dependencies: boolean;
}

export function selectChecks(options: CheckOptions): SelectedChecks {
  return {
    architecture: options.checks === undefined || options.checks.includes("architecture"),
    contracts: options.checks === undefined ? options.contracts.length > 0 : options.checks.includes("contracts"),
    deadCode: options.insights.includes("dead-code"),
    dependencies: options.insights.includes("dependencies"),
  };
}

const MAX_LOGGED_WARNINGS = 20;

/** Prints the index warnings on stderr, sanitised and capped; the report carries only a count. */
export function logIndexWarnings(
  warnings: readonly string[],
  log: (message: string) => void,
  workspaceRoot?: string,
): void {
  for (const warning of warnings.slice(0, MAX_LOGGED_WARNINGS)) {
    log(`[causoryn] index warning: ${sanitizeText(redactAbsolutePaths(warning, workspaceRoot), 300)}`);
  }
  if (warnings.length > MAX_LOGGED_WARNINGS) {
    log(`[causoryn] ${String(warnings.length - MAX_LOGGED_WARNINGS)} more index warning(s) were not printed.`);
  }
}

/**
 * Lists the committed tree (`HEAD`, plus `--base` when given) first so only tracked
 * working-tree paths are read — avoiding walking massive untracked build/artifact trees.
 * Falls back to a full workspace walk only when `HEAD` or `--base` cannot be listed.
 */
export async function prepareAnalysis(env: StageEnv): Promise<Analysis> {
  const { context, canonicalRoot } = env;
  const inventoryWarnings: string[] = [];
  const trees = await resolveCommittedTrees(canonicalRoot, env.options.base);
  let scope: CommittedScope;
  if (trees !== undefined) {
    const candidatePaths = selectTrackedCandidatePaths(canonicalRoot, trees.head);
    const trackedEntries = await collectInventoryForPathsAsync(
      context.policy,
      canonicalRoot,
      candidatePaths,
      context.config.index.maxFiles,
    );
    const untracked = countUntrackedSourceFiles(canonicalRoot, context.policy, trees.head);
    scope = buildCommittedScope({
      canonicalRoot,
      policy: context.policy,
      analysed: trackedEntries,
      untracked,
      tree: trees.head,
      ...(trees.base === undefined ? {} : { base: trees.base }),
    });
  } else {
    const walked = await collectInventoryAsync(
      context.policy,
      canonicalRoot,
      context.config.index.maxFiles,
      undefined,
      undefined,
      undefined,
      { onWarning: (warning) => inventoryWarnings.push(warning) },
    );
    scope = { analysed: walked, summary: undefined, notifications: [NOT_COMPARED] };
  }
  const entries: readonly InventoryEntry[] = scope.analysed;
  const projection = await projectWorkingTree(context, canonicalRoot, {
    inventorySource: () => Promise.resolve(entries),
  });
  const allWarnings = [...inventoryWarnings, ...projection.warnings];
  const notifications: CheckNotification[] = [];
  if (allWarnings.length > 0) {
    logIndexWarnings(allWarnings, env.log, canonicalRoot);
    notifications.push({
      code: "index-warnings",
      level: "note",
      message: `The index reported ${String(allWarnings.length)} warning(s); some files may not be analysed (they are printed on stderr).`,
    });
  }
  notifications.push(...scope.notifications);
  return { snapshot: projection.snapshot, manifests: selectManifests(entries), notifications, tracked: scope.summary };
}

/**
 * The strict gate for coverage: with an explicit `--checks`, a comparison that could not be
 * made, or tracked source files that were not analysed for a reason a change can use to hide a
 * file (too large, link or special, other, colliding paths, or an ignored file the change added
 * or modified since `--base`), are an error. Files that only the operator's ignore list left out
 * and that are unchanged since `--base` are counted in the report but do not fail the run.
 */
export function enforceStrictCoverage(strict: boolean, summary: TrackedFilesSummary | undefined): void {
  if (!strict) return;
  if (summary === undefined) {
    throw new CheckRuntimeError("the tracked source files could not be compared with the analysed files (explicit --checks)");
  }
  const blockers = strictBlockers(summary);
  if (blockers > 0) {
    throw new CheckRuntimeError(
      `${String(blockers)} tracked source file(s) were not analysed for a reason a change can use to hide a file (too large: ${String(summary.tooLarge)}, link or special: ${String(summary.linkOrSpecial)}, other: ${String(summary.other)}, changed since --base: ${String(summary.changedIgnored)}); an explicit --checks does not accept that`,
    );
  }
}

function rulesSourceNotification(provenance: VerifyRulesProvenance | undefined): CheckNotification {
  const message =
    provenance?.source === "git-ref"
      ? `Architecture rules were read from git ref ${sanitizeText(provenance.ref ?? "HEAD", 200)} (commit ${(provenance.commit ?? "unknown").slice(0, 12)}).`
      : "Architecture rules were read from the working tree.";
  return { code: "rules-source", level: "note", message };
}

function untrustedRulesNotification(fallbackReason: string | undefined): CheckNotification {
  const reason =
    fallbackReason === "rules-not-in-ref"
      ? "the rules file does not exist at the base ref"
      : "the base ref could not be read";
  return {
    code: "rules-untrusted-working-tree",
    level: "warning",
    message: `The architecture rules were loaded from the working tree because ${reason}; a change can weaken rules it is checked against, so a clean result is not trusted.`,
  };
}

function notEvaluated(message: string): StageOutput {
  return {
    findings: [],
    omitted: EMPTY_TOTALS,
    notifications: [{ code: "architecture-rules-missing", level: "warning", message }],
    statuses: [["architecture", "not_evaluated"]],
  };
}

export async function runArchitecture(env: StageEnv, snapshot: SnapshotGraph): Promise<StageOutput> {
  const { options, context, canonicalRoot, strict } = env;
  const trustedCommit = await resolveTrustedCommit(canonicalRoot, options.base ?? "HEAD", options.base);
  const guard = await loadGuardInputs(
    context,
    canonicalRoot,
    true,
    options.base ?? "HEAD",
    options.base === undefined ? "default-head" : "explicit",
    trustedCommit,
  );
  const base = sanitizeText(options.base ?? "", 200);
  // An explicit --base is a promise about where the rules come from: never fall back to the working tree.
  const fellBack = options.base !== undefined && guard.provenance?.source === "working-tree";
  if (guard.guardPolicy === undefined || fellBack) {
    if (strict) {
      throw new CheckRuntimeError(
        fellBack
          ? `architecture rules could not be read at --base ${base}; working-tree rules are never used for an explicit --base`
          : "architecture rules were found neither at the base ref nor in the workspace (.causoryn/architecture.rules.yaml)",
      );
    }
    return notEvaluated(
      fellBack
        ? `The architecture check was not evaluated: .causoryn/architecture.rules.yaml could not be read at --base ${base}; working-tree rules are never used for an explicit --base.`
        : "The architecture check was not evaluated: .causoryn/architecture.rules.yaml was found neither at the base ref nor in the workspace.",
    );
  }
  if (strict && guard.provenance?.source === "working-tree") {
    throw new CheckRuntimeError(
      "architecture rules came from the working tree, which a change can edit; give --base <ref> for a ref that holds them (explicit --checks)",
    );
  }
  const violations = findViolations(snapshot, guard.guardPolicy, guard.guardBaseline ?? { version: 1, suppressions: [] });
  const capped = capFindings(architectureFindings(snapshot, guard.guardPolicy, violations), MAX_ARCHITECTURE_FINDINGS);
  const notifications: CheckNotification[] = [rulesSourceNotification(guard.provenance)];
  if (hasOmitted(capped.omitted)) {
    notifications.push(truncatedNote("architecture-findings-truncated", "architecture", capped.omitted));
  }
  if (guard.provenance?.source === "working-tree") {
    notifications.push(untrustedRulesNotification(guard.provenance.fallbackReason));
  }
  return { findings: capped.kept, omitted: capped.omitted, notifications, statuses: [["architecture", "evaluated"]] };
}

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).map((entry) => sanitizeText(entry, 200));
  return paths.length > 5 ? `${shown.join(", ")} (+${String(paths.length - 5)} more)` : shown.join(", ");
}

export async function runContracts(env: StageEnv): Promise<StageOutput> {
  const { options, context, canonicalRoot, strict } = env;
  if (options.base === undefined) {
    throw new CheckRuntimeError("the contracts check needs --base");
  }
  const result = await contractFindings({
    canonicalRoot,
    workspaceId: context.config.workspaceId,
    policy: context.policy,
    baseRef: options.base,
    contractPaths: options.contracts,
    maxFileBytes: context.config.maxFileBytes,
  });
  if (strict && result.unrecognised.length > 0) {
    throw new CheckRuntimeError(
      `a listed contract file yielded no contract (unsupported or empty spec): ${listPaths(result.unrecognised)}`,
    );
  }
  const capped = capFindings(result.findings, MAX_CONTRACT_FINDINGS);
  const notifications: CheckNotification[] = [];
  if (hasOmitted(capped.omitted)) {
    notifications.push(truncatedNote("contracts-findings-truncated", "contract", capped.omitted));
  }
  if (result.unrecognised.length > 0) {
    notifications.push({
      code: "contracts-file-not-recognised",
      level: "warning",
      message: `${String(result.unrecognised.length)} listed contract file(s) yielded no contract and were not evaluated: ${listPaths(result.unrecognised)}.`,
    });
  }
  if (result.changedCount > 0) {
    notifications.push({
      code: "contracts-consumers-not-scanned",
      level: "note",
      message: "Contract consumers were not scanned: the check reports contract changes, not the code that consumes them.",
    });
  }
  const nothingRead = result.unrecognised.length === result.listed;
  return {
    findings: capped.kept,
    omitted: capped.omitted,
    notifications,
    statuses: [["contracts", nothingRead ? "not_evaluated" : "evaluated"]],
  };
}

export function runInsights(analysis: Analysis, selected: SelectedChecks): StageOutput {
  const findings: CheckFinding[] = [];
  const notifications: CheckNotification[] = [];
  const statuses: (readonly [CheckName, CheckStatus])[] = [];
  let omitted: FindingTotals = EMPTY_TOTALS;
  const absorb = (part: InsightResult, name: CheckName): void => {
    findings.push(...part.findings);
    notifications.push(...part.notifications);
    statuses.push([name, part.evaluated ? "evaluated" : "not_evaluated"]);
    omitted = addTotals(omitted, part.omitted);
  };
  if (selected.deadCode) absorb(deadCodeInsight(analysis.snapshot, analysis.manifests), "dead-code");
  if (selected.dependencies) absorb(dependencyInsight(analysis.snapshot, analysis.manifests), "dependencies");
  // One note for both insights: they read the same manifests.
  const skipped = manifestsSkippedNotification(analysis.manifests);
  if (skipped !== undefined) notifications.push(skipped);
  return { findings, omitted, notifications, statuses };
}
