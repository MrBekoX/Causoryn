/**
 * CODEOWNERS ownership insight: who owns which files according to the committed
 * CODEOWNERS file, which files nobody owns, and roll-ups per owner and per directory.
 *
 * The file is read through the injected `GitReader` port (`readGitBlob`, argv only) from
 * the first of GitHub's standard locations that exists. Owners come only from that file,
 * exactly as declared there; git authors and committers are never consulted, so no
 * identity of a person who wrote code appears in the result. Matching is the bounded,
 * RegExp-free matcher of `insights-codeowners-match.ts`.
 *
 * Files the step budget could not reach are reported as `notEvaluated`, never as unowned.
 */
import { z } from "zod";

import { GraphRepositoryError, type GitReader } from "@causoryn/domain/ports";

import { compareStrings } from "./compare-types.js";
import {
  CODEOWNERS_DEFAULT_MAX_RULES,
  CODEOWNERS_MAX_BYTES,
  CODEOWNERS_MAX_RULES_CEILING,
  CodeownersBudgetExceeded,
  createMatchBudget,
  findOwningRule,
  parseCodeowners,
  spendMatchBudget,
  type CodeownersRule,
  type CodeownersWarning,
} from "./insights-codeowners-match.js";
import { buildInsightLimits, normalizeInsightPath, parseInsightOptions, type InsightLimits } from "./insights-types.js";
import { WORKING_TREE_REF } from "./timeline-types.js";

/** GitHub's lookup order; the first file that exists is used. */
export const CODEOWNERS_LOCATIONS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export const OWNERSHIP_DEFAULTS = {
  directoryDepth: 1,
  maxUnownedFiles: 200,
  maxFileEntries: 100,
  maxOwners: 100,
  maxDirectories: 100,
  maxFiles: 100_000,
  maxMatchSteps: 20_000_000,
} as const;

export const OWNERSHIP_CEILINGS = {
  directoryDepth: 4,
  maxUnownedFiles: 5000,
  maxFileEntries: 5000,
  maxOwners: 1000,
  maxDirectories: 1000,
  maxFiles: 500_000,
  // About 14 ns of real work per step on the slowest rule shape measured: 60M is roughly 0.85 s.
  maxMatchSteps: 60_000_000,
} as const;

export const OwnershipOptionsSchema = z.strictObject({
  directoryDepth: z.number().int().min(1).max(OWNERSHIP_CEILINGS.directoryDepth).default(OWNERSHIP_DEFAULTS.directoryDepth),
  maxUnownedFiles: z
    .number()
    .int()
    .min(1)
    .max(OWNERSHIP_CEILINGS.maxUnownedFiles)
    .default(OWNERSHIP_DEFAULTS.maxUnownedFiles),
  maxFileEntries: z
    .number()
    .int()
    .min(0)
    .max(OWNERSHIP_CEILINGS.maxFileEntries)
    .default(OWNERSHIP_DEFAULTS.maxFileEntries),
  maxOwners: z.number().int().min(1).max(OWNERSHIP_CEILINGS.maxOwners).default(OWNERSHIP_DEFAULTS.maxOwners),
  maxDirectories: z
    .number()
    .int()
    .min(1)
    .max(OWNERSHIP_CEILINGS.maxDirectories)
    .default(OWNERSHIP_DEFAULTS.maxDirectories),
  maxFiles: z.number().int().min(1).max(OWNERSHIP_CEILINGS.maxFiles).default(OWNERSHIP_DEFAULTS.maxFiles),
  maxRules: z.number().int().min(1).max(CODEOWNERS_MAX_RULES_CEILING).default(CODEOWNERS_DEFAULT_MAX_RULES),
  maxMatchSteps: z
    .number()
    .int()
    .min(1000)
    .max(OWNERSHIP_CEILINGS.maxMatchSteps)
    .default(OWNERSHIP_DEFAULTS.maxMatchSteps),
});

export type OwnershipOptions = z.input<typeof OwnershipOptionsSchema>;
export type ResolvedOwnershipOptions = z.output<typeof OwnershipOptionsSchema>;

export type UnownedReason = "no-rule" | "explicitly-unowned";

export interface OwnershipFileEntry {
  readonly path: string;
  /** Owners of the last matching rule, as written in the file; empty when unowned. */
  readonly owners: readonly string[];
  /** The rule that decided, or `null` when no rule matched. */
  readonly rule: { readonly line: number; readonly pattern: string } | null;
}

export interface OwnershipReport {
  /** Resolved commit id the file was read at; `null` for the working tree or an unresolved reader. */
  readonly commit: string | null;
  /** The ref that was asked for; `null` when the ownership was computed from text. */
  readonly ref: string | null;
  readonly source: {
    /** Location the CODEOWNERS file was read from; `null` when none exists. */
    readonly path: string | null;
    readonly rules: number;
    readonly skippedLines: number;
    readonly skippedByReason: Readonly<Record<string, number>>;
    /** At most 50 entries: line number and reason code, never the line itself. */
    readonly warnings: readonly CodeownersWarning[];
  };
  /** The first `maxFileEntries` evaluated files in path order. */
  readonly files: readonly OwnershipFileEntry[];
  /** Files per owner (a file with several owners counts for each), biggest first. */
  readonly owners: readonly { readonly owner: string; readonly files: number }[];
  /** Files per directory at `directoryDepth` (`.` for the root), biggest first. */
  readonly directories: readonly {
    readonly directory: string;
    readonly files: number;
    readonly owned: number;
    readonly unowned: number;
  }[];
  readonly unowned: {
    readonly total: number;
    readonly byReason: Readonly<Record<UnownedReason, number>>;
    /** First `maxUnownedFiles` unowned files in path order. */
    readonly files: readonly { readonly path: string; readonly reason: UnownedReason }[];
  };
  readonly totals: {
    readonly files: number;
    readonly owned: number;
    readonly unowned: number;
    /** Files the matching budget did not reach; neither owned nor unowned. */
    readonly notEvaluated: number;
  };
  readonly limits: InsightLimits;
}

function directoryOf(path: string, depth: number): string {
  const parts = path.split("/");
  parts.pop();
  return parts.length === 0 ? "." : parts.slice(0, depth).join("/");
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function prepareFiles(
  paths: readonly string[],
  maxFiles: number,
): { readonly files: string[]; readonly invalid: number; readonly duplicates: number; readonly beyondMax: number } {
  const unique = new Set<string>();
  let invalid = 0;
  let duplicates = 0;
  for (const raw of paths) {
    const path = normalizeInsightPath(raw);
    if (path === undefined) invalid += 1;
    else if (unique.has(path)) duplicates += 1;
    else unique.add(path);
  }
  const sorted = [...unique].sort(compareStrings);
  return {
    files: sorted.slice(0, maxFiles),
    invalid,
    duplicates,
    beyondMax: Math.max(0, sorted.length - maxFiles),
  };
}

interface Tally {
  readonly entries: OwnershipFileEntry[];
  readonly unownedFiles: { path: string; reason: UnownedReason }[];
  readonly byOwner: Map<string, number>;
  readonly byDirectory: Map<string, { files: number; owned: number; unowned: number }>;
  readonly byReason: Record<UnownedReason, number>;
  evaluated: number;
  owned: number;
  notEvaluated: number;
}

function evaluateFiles(
  rules: readonly CodeownersRule[],
  files: readonly string[],
  options: ResolvedOwnershipOptions,
): Tally {
  const tally: Tally = {
    entries: [],
    unownedFiles: [],
    byOwner: new Map(),
    byDirectory: new Map(),
    byReason: { "no-rule": 0, "explicitly-unowned": 0 },
    evaluated: 0,
    owned: 0,
    notEvaluated: 0,
  };
  const budget = createMatchBudget(options.maxMatchSteps);
  for (let index = 0; index < files.length; index += 1) {
    const path = files[index] as string;
    let rule: CodeownersRule | undefined;
    try {
      rule = findOwningRule(rules, path, budget);
      // Tallying a rule's owners costs one step each, so a rule with many owners cannot be free.
      spendMatchBudget(budget, rule?.owners.length ?? 0);
    } catch (error) {
      if (!(error instanceof CodeownersBudgetExceeded)) throw error;
      tally.notEvaluated = files.length - index;
      break;
    }
    const owners = rule?.owners ?? [];
    const reason: UnownedReason | undefined =
      owners.length > 0 ? undefined : rule === undefined ? "no-rule" : "explicitly-unowned";
    tally.evaluated += 1;
    if (tally.entries.length < options.maxFileEntries) {
      tally.entries.push({
        path,
        owners,
        rule: rule === undefined ? null : { line: rule.line, pattern: rule.pattern },
      });
    }
    const directoryKey = directoryOf(path, options.directoryDepth);
    const directory = tally.byDirectory.get(directoryKey) ?? { files: 0, owned: 0, unowned: 0 };
    tally.byDirectory.set(directoryKey, directory);
    directory.files += 1;
    if (reason === undefined) {
      tally.owned += 1;
      directory.owned += 1;
      for (const owner of owners) bump(tally.byOwner, owner);
    } else {
      directory.unowned += 1;
      tally.byReason[reason] += 1;
      if (tally.unownedFiles.length < options.maxUnownedFiles) tally.unownedFiles.push({ path, reason });
    }
  }
  return tally;
}

/**
 * Computes ownership of `paths` from CODEOWNERS `text` read from `sourcePath` (`null` =
 * no CODEOWNERS file exists: every file is then unowned). Throws `insights/invalid-options`
 * and `insights/codeowners-rejected` (file over 3 MiB, NUL byte, more rules than `maxRules`).
 */
export function computeCodeownersOwnership(
  text: string,
  sourcePath: string | null,
  paths: readonly string[],
  rawOptions?: OwnershipOptions,
): OwnershipReport {
  const options = parseInsightOptions(OwnershipOptionsSchema, rawOptions, "ownership");
  const parsed = parseCodeowners(sourcePath === null ? "" : text, { maxRules: options.maxRules });
  const prepared = prepareFiles(paths, options.maxFiles);
  const tally = evaluateFiles(parsed.rules, prepared.files, options);

  const unownedTotal = tally.byReason["no-rule"] + tally.byReason["explicitly-unowned"];
  const owners = [...tally.byOwner.entries()]
    .map(([owner, files]) => ({ owner, files }))
    .sort((left, right) => right.files - left.files || compareStrings(left.owner, right.owner));
  const directories = [...tally.byDirectory.entries()]
    .map(([directory, counts]) => ({ directory, ...counts }))
    .sort((left, right) => right.files - left.files || compareStrings(left.directory, right.directory));

  const truncatedBy: string[] = [];
  if (prepared.beyondMax > 0) truncatedBy.push("maxFiles");
  if (tally.notEvaluated > 0) truncatedBy.push("maxMatchSteps");
  if (tally.evaluated > tally.entries.length) truncatedBy.push("maxFileEntries");
  if (unownedTotal > tally.unownedFiles.length) truncatedBy.push("maxUnownedFiles");
  if (owners.length > options.maxOwners) truncatedBy.push("maxOwners");
  if (directories.length > options.maxDirectories) truncatedBy.push("maxDirectories");

  const notes: string[] = [];
  if (sourcePath === null) {
    notes.push(
      `No CODEOWNERS file was found at ${CODEOWNERS_LOCATIONS.join(", ")}; every file is reported as unowned.`,
    );
  }
  if ((parsed.skipped.byReason["section-header-unsupported"] ?? 0) > 0) {
    notes.push(
      "GitLab section headers are not supported: lines that start with [ or ^[ were skipped, so section-based ownership is not reflected.",
    );
  }
  return {
    commit: null,
    ref: null,
    source: {
      path: sourcePath,
      rules: parsed.rules.length,
      skippedLines: parsed.skipped.total,
      skippedByReason: parsed.skipped.byReason,
      warnings: parsed.warnings,
    },
    files: tally.entries,
    owners: owners.slice(0, options.maxOwners),
    directories: directories.slice(0, options.maxDirectories),
    unowned: { total: unownedTotal, byReason: tally.byReason, files: tally.unownedFiles },
    totals: {
      files: prepared.files.length,
      owned: tally.owned,
      unowned: unownedTotal,
      notEvaluated: tally.notEvaluated,
    },
    limits: buildInsightLimits({
      truncatedBy,
      skipped: {
        invalidInputPaths: prepared.invalid,
        duplicatePaths: prepared.duplicates,
        filesBeyondMaxFiles: prepared.beyondMax,
        filesNotEvaluated: tally.notEvaluated,
      },
      notes,
    }),
  };
}

/** A tree listing larger than this is refused rather than buffered (a root tree has far fewer entries). */
const TREE_LISTING_MAX_BYTES = 4 * 1024 * 1024;

interface TreeEntry {
  readonly type: string;
  readonly id: string;
}

function tooLarge(location: string): GraphRepositoryError {
  return new GraphRepositoryError(
    "insights/codeowners-rejected",
    `${location} is larger than ${String(CODEOWNERS_MAX_BYTES)} bytes, which GitHub does not load.`,
  );
}

/** Direct entries of one tree (`git ls-tree -z`, not recursive), by name. */
async function listTree(
  gitReader: GitReader,
  repoRoot: string,
  treeish: string,
): Promise<ReadonlyMap<string, TreeEntry>> {
  const output = await (gitReader.runGit as NonNullable<GitReader["runGit"]>)(repoRoot, ["ls-tree", "-z", treeish], {
    maxBufferBytes: TREE_LISTING_MAX_BYTES,
  });
  const entries = new Map<string, TreeEntry>();
  for (const record of output.split("\0")) {
    if (record.length === 0) continue;
    const tab = record.indexOf("\t");
    const meta = tab < 0 ? [] : record.slice(0, tab).split(" ");
    if (meta.length !== 3) {
      throw new GraphRepositoryError("compare/git-unexpected-output", "ls-tree printed a line without mode, type and id.");
    }
    entries.set(record.slice(tab + 1), { type: meta[1] as string, id: meta[2] as string });
  }
  return entries;
}

/**
 * First CODEOWNERS location that is a file in the tree of `rootRef`. What exists is decided
 * from tree listings, never from the wording of an error message (git's text is translated
 * and a failed read looks the same as a missing file in it).
 */
async function locateCommittedCodeowners(
  gitReader: GitReader,
  repoRoot: string,
  rootRef: string,
): Promise<string | undefined> {
  const listings = new Map<string, ReadonlyMap<string, TreeEntry>>();
  const list = async (treeish: string): Promise<ReadonlyMap<string, TreeEntry>> => {
    const known = listings.get(treeish);
    if (known !== undefined) return known;
    const fresh = await listTree(gitReader, repoRoot, treeish);
    listings.set(treeish, fresh);
    return fresh;
  };
  for (const location of CODEOWNERS_LOCATIONS) {
    const parts = location.split("/");
    let entries: ReadonlyMap<string, TreeEntry> | undefined = await list(rootRef);
    for (const directory of parts.slice(0, -1)) {
      const step: TreeEntry | undefined = entries?.get(directory);
      entries = step?.type === "tree" ? await list(step.id) : undefined;
    }
    if (entries?.get(parts[parts.length - 1] as string)?.type === "blob") return location;
  }
  return undefined;
}

/**
 * First CODEOWNERS location that exists at `ref` (a resolved commit id, or the working tree);
 * `undefined` when none does. Tree listing and blob read use the same `ref`.
 */
async function readFirstCodeowners(
  gitReader: GitReader,
  repoRoot: string,
  ref: string,
): Promise<{ readonly path: string; readonly text: string } | undefined> {
  const readOptions = { maxBufferBytes: CODEOWNERS_MAX_BYTES + 1 };
  if (ref === WORKING_TREE_REF) {
    for (const location of CODEOWNERS_LOCATIONS) {
      try {
        return { path: location, text: await gitReader.readGitBlob(repoRoot, ref, location, readOptions) };
      } catch (error) {
        if (!(error instanceof GraphRepositoryError)) throw error;
        if (error.code === "compare/blob-too-large") throw tooLarge(location);
        // The working-tree reader raises this code only for a file that is not there.
        if (error.code !== "compare/blob-not-found") throw error;
      }
    }
    return undefined;
  }
  const location = await locateCommittedCodeowners(gitReader, repoRoot, ref);
  if (location === undefined) return undefined;
  try {
    return { path: location, text: await gitReader.readGitBlob(repoRoot, ref, location, readOptions) };
  } catch (error) {
    if (!(error instanceof GraphRepositoryError)) throw error;
    if (/maxBuffer/i.test(error.message)) throw tooLarge(location);
    // The file is listed in the tree, so a failed read is a failure, not a reason to try another location.
    throw new GraphRepositoryError(
      "compare/git-command-failed",
      `${location} exists in ${ref} but could not be read: ${error.message}`,
    );
  }
}

/**
 * Reads the CODEOWNERS file at `ref` (a commit-ish, or `working-tree`) and computes the
 * ownership of `paths`. An existing but unusable file is rejected rather than replaced by a
 * later location. Throws `insights/invalid-input`, `insights/invalid-options`,
 * `insights/codeowners-rejected` or the runner's own `compare/*` errors (bad ref, bad root).
 */
export async function readCodeownersOwnership(
  gitReader: GitReader,
  repoRoot: string,
  ref: string,
  paths: readonly string[],
  rawOptions?: OwnershipOptions,
): Promise<OwnershipReport> {
  const options = parseInsightOptions(OwnershipOptionsSchema, rawOptions, "ownership");
  if (typeof gitReader?.readGitBlob !== "function") {
    throw new GraphRepositoryError("insights/invalid-input", "gitReader must provide readGitBlob for ownership insights");
  }
  if (ref !== WORKING_TREE_REF && typeof gitReader.runGit !== "function") {
    throw new GraphRepositoryError(
      "insights/invalid-input",
      "gitReader must provide runGit to read CODEOWNERS from a commit",
    );
  }
  let commit: string | null = null;
  if (ref !== WORKING_TREE_REF && typeof gitReader.resolveGitCommitRef === "function") {
    commit = await gitReader.resolveGitCommitRef(repoRoot, ref);
  }
  const found = await readFirstCodeowners(gitReader, repoRoot, commit ?? ref);
  const report = computeCodeownersOwnership(found?.text ?? "", found?.path ?? null, paths, options);
  return { ...report, commit, ref };
}
