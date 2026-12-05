/**
 * Validation of the single `git log` argv form the history insight engines use
 * (`@causoryn/graph` churn / change coupling through `GitReader.runGit`).
 *
 * `log` is the only history-walking subcommand on the allowlist, so the accepted
 * shape is exact instead of a flag blacklist:
 *
 *   log -z --numstat --no-color --no-ext-diff --no-textconv --no-show-signature
 *       --no-use-mailmap --encoding=UTF-8  (-M | --no-renames)
 *       (--no-merges | --first-parent --diff-merges=first-parent)
 *       --max-count=<n>  --format=<one of two fixed formats>
 *       --end-of-options <full commit SHA>
 *
 * Every flag appears exactly once, in any order. No patch output, no pathspec, no
 * ref name, no range: the revision is one already-resolved full object id, so a
 * hostile ref name can never reach git as an option or a revision expression.
 * `--no-ext-diff`, `--no-textconv`, `--no-show-signature` and `--no-use-mailmap` keep a
 * repository's own configuration from starting a diff driver, a text converter, gpg
 * or a mailmap lookup; the format placeholders are limited to commit id, parent ids,
 * committer timestamp and (optionally) the author address, which the caller reduces
 * to a count and never returns.
 *
 * Minimum git version (verified against the git sources and release notes):
 *
 * - Default form (`--no-merges`): git 2.24. `--end-of-options` arrived in 2.24.0
 *   (Documentation/RelNotes/2.24.0.txt: "The command line parser learned
 *   --end-of-options notation"); every other flag is older. The mailmap switch is
 *   spelled `--no-use-mailmap` on purpose: the shorter `--no-mailmap` is an alias
 *   (`OPT_ALIAS(0, "mailmap", "use-mailmap")` in builtin/log.c) that exists from
 *   v2.28.0 and not in v2.24.0, while `--no-use-mailmap` is accepted by both.
 * - Mainline form (`--first-parent --diff-merges=first-parent`): git 2.31.
 *   `--diff-merges=<how>` is new in 2.31.0 (RelNotes/2.31.0.txt) and v2.30.0 only
 *   accepts `--diff-merges=off`; the `first-parent` value is in diff-merges.c from v2.31.0.
 *
 * `diff.orderFile` and `core.attributesFile` are path-valued keys that this form
 * (and only this subcommand) would read from the repository's own config; the
 * runner overrides both with the null device (see `GIT_HARDENED_CONFIG_FLAGS`).
 * What it cannot switch off is `.git/info/attributes` and a working-tree
 * `.gitattributes`: those can still turn a file's numstat into the binary marker `-`,
 * which the history reader reports as a note.
 */

/** Fixed `--format` values; the second one adds the author address (`%ae`). */
export const GIT_LOG_ALLOWED_FORMATS: ReadonlySet<string> = new Set([
  "--format=%H%x1f%P%x1f%ct",
  "--format=%H%x1f%P%x1f%ct%x1f%ae",
]);

/**
 * Largest accepted `--max-count`: the history reader's `maxCommits` ceiling (10000)
 * plus one extra commit that detects truncation. Keep in step with
 * `GIT_HISTORY_CEILINGS.maxCommits` in `@causoryn/graph`.
 */
export const GIT_LOG_MAX_COUNT_LIMIT = 10_001;

const LOG_COMMIT_ID_PATTERN = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const MAX_COUNT_PATTERN = /^--max-count=([1-9][0-9]{0,6})$/;

const REQUIRED_FLAGS: readonly string[] = [
  "-z",
  "--numstat",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-show-signature",
  "--no-use-mailmap",
  "--encoding=UTF-8",
];
const RENAME_FLAGS: readonly string[] = ["-M", "--no-renames"];
const MERGE_FLAGS: readonly string[] = ["--no-merges", "--first-parent", "--diff-merges=first-parent"];
const KNOWN_FLAGS: ReadonlySet<string> = new Set([...REQUIRED_FLAGS, ...RENAME_FLAGS, ...MERGE_FLAGS]);

/**
 * Returns a human-readable reason when `args` is not the accepted `log` form,
 * `undefined` when it is. Pure; starts nothing.
 */
export function describeLogArgumentViolation(args: readonly string[]): string | undefined {
  if (args[0] !== "log") return "not a git log invocation";
  if (args.length < 5) return "git log needs its fixed flags, --end-of-options and one commit id";
  const commit = args[args.length - 1] as string;
  if (!LOG_COMMIT_ID_PATTERN.test(commit)) {
    return "the revision must be one full lower-case commit id (40 or 64 hex digits)";
  }
  if (args[args.length - 2] !== "--end-of-options") {
    return "--end-of-options must directly precede the commit id";
  }

  const counts = new Map<string, number>();
  let maxCount: number | undefined;
  let format: string | undefined;
  for (const flag of args.slice(1, -2)) {
    if (KNOWN_FLAGS.has(flag)) {
      counts.set(flag, (counts.get(flag) ?? 0) + 1);
      continue;
    }
    const countMatch = MAX_COUNT_PATTERN.exec(flag);
    if (countMatch !== null) {
      if (maxCount !== undefined) return "--max-count may appear only once";
      maxCount = Number(countMatch[1]);
      if (maxCount > GIT_LOG_MAX_COUNT_LIMIT) {
        return `--max-count must be at most ${String(GIT_LOG_MAX_COUNT_LIMIT)}`;
      }
      continue;
    }
    if (GIT_LOG_ALLOWED_FORMATS.has(flag)) {
      if (format !== undefined) return "--format may appear only once";
      format = flag;
      continue;
    }
    return `unsupported git log argument: ${JSON.stringify(flag)}`;
  }

  for (const [flag, count] of counts) {
    if (count > 1) return `${flag} may appear only once`;
  }
  for (const flag of REQUIRED_FLAGS) {
    if (!counts.has(flag)) return `${flag} is required`;
  }
  if (maxCount === undefined) return "--max-count=<n> is required";
  if (format === undefined) return "one of the fixed --format values is required";
  if (RENAME_FLAGS.filter((flag) => counts.has(flag)).length !== 1) {
    return "exactly one of -M and --no-renames is required";
  }
  const mainline = counts.has("--first-parent");
  if (counts.has("--no-merges") === mainline) {
    return "exactly one merge policy is required: --no-merges, or --first-parent with --diff-merges=first-parent";
  }
  if (mainline !== counts.has("--diff-merges=first-parent")) {
    return "--first-parent and --diff-merges=first-parent must be used together";
  }
  return undefined;
}
