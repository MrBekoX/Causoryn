import path from "node:path";

import { parseGitConfig, type GitConfigEntry } from "@causoryn/workspace/git";

import { MAX_IGNORE_FILE_BYTES, type DiscoveryBudget } from "./budget.js";
import { parseSafeIgnoreFileContent } from "./pattern-parser.js";
import { isVerifiedChildDirectory, readSafeRegularFileText } from "./safe-fs.js";

/** A UTF-8 byte order mark read as Latin-1 text (one character per byte). */
const UTF8_BOM_AS_LATIN1 = String.fromCharCode(0xef, 0xbb, 0xbf);

/** git's limit for a config file it reads as metadata (git-repository-layout). */
const MAX_GIT_CONFIG_BYTES = 1024 * 1024;

/** An integer as git's strtoimax(value, &end, 0) reads it, with an optional k/m/g unit. */
const GIT_INTEGER_RE = /^[+-]?(?:0x[0-9a-f]+|0[0-7]*|[1-9][0-9]*)[kmg]?$/i;

export function readGitInfoExclude(
  canonicalRoot: string,
  maxPatterns: number,
  budget: DiscoveryBudget,
): string[] {
  const gitDir = path.join(canonicalRoot, ".git");
  if (!isVerifiedChildDirectory(gitDir, canonicalRoot)) {
    return [];
  }
  const infoDir = path.join(gitDir, "info");
  if (!isVerifiedChildDirectory(infoDir, canonicalRoot)) {
    return [];
  }
  const excludeFile = path.join(infoDir, "exclude");
  const content = readSafeRegularFileText(excludeFile, canonicalRoot, MAX_IGNORE_FILE_BYTES);
  if (content === null) {
    return [];
  }
  return parseSafeIgnoreFileContent(content, "", maxPatterns, budget);
}

/**
 * A config boolean as git reads it (config.c git_config_bool): no `=` is true;
 * true/yes/on and false/no/off/"" in any case; an integer is true unless it is 0.
 * git refuses any other value; it counts as true here, the side that ignores more.
 */
function gitConfigBool(value: string | null): boolean {
  if (value === null) return true;
  const text = value.toLowerCase();
  if (text === "true" || text === "yes" || text === "on") return true;
  if (text === "" || text === "false" || text === "no" || text === "off") return false;
  if (GIT_INTEGER_RE.test(text)) {
    const digits = text.replace(/[kmg]$/, "").replace(/^[+-]/, "");
    return digits.startsWith("0x") ? Number.parseInt(digits.slice(2), 16) !== 0 : !/^0+$/.test(digits);
  }
  return true;
}

/** The last `[<section>] <key>` entry of `entries` (git: the last value wins), or undefined. */
function lastConfigEntry(entries: readonly GitConfigEntry[], section: string, key: string): GitConfigEntry | undefined {
  let found: GitConfigEntry | undefined;
  for (const entry of entries) {
    if (entry.section === section && entry.subsection === null && entry.key === key) found = entry;
  }
  return found;
}

function readGitConfigEntries(file: string, canonicalRoot: string): readonly GitConfigEntry[] | undefined {
  const content = readSafeRegularFileText(file, canonicalRoot, MAX_GIT_CONFIG_BYTES, "latin1");
  if (content === null) return undefined;
  // git skips a UTF-8 BOM at the start of a config file (config.c).
  const body = content.startsWith(UTF8_BOM_AS_LATIN1) ? content.slice(3) : content;
  return parseGitConfig(body) ?? undefined;
}

/**
 * The workspace repository's own `core.ignorecase`: git matches `.gitignore`
 * patterns case-insensitively when it is true, which clone and init set on
 * case-insensitive filesystems (macOS, Windows). Read only from
 * `<root>/.git/config`, and `<root>/.git/config.worktree` when
 * `extensions.worktreeConfig` is on, when `.git` is a real directory inside the
 * root, with the reader `.git/info/exclude` uses (no link followed, `(dev, ino)`
 * checked); never global or system config, never by running git. Includes are not
 * followed. Undefined when the key is absent or a file is missing, unreadable or
 * not valid git config: the caller then keeps the platform's case rule.
 */
export function readRepositoryIgnoreCase(canonicalRoot: string): boolean | undefined {
  const gitDir = path.join(canonicalRoot, ".git");
  if (!isVerifiedChildDirectory(gitDir, canonicalRoot)) {
    return undefined;
  }
  const entries = readGitConfigEntries(path.join(gitDir, "config"), canonicalRoot);
  if (entries === undefined) {
    return undefined;
  }
  let ignoreCase = lastConfigEntry(entries, "core", "ignorecase");
  const worktreeConfig = lastConfigEntry(entries, "extensions", "worktreeconfig");
  if (worktreeConfig !== undefined && gitConfigBool(worktreeConfig.value)) {
    const worktreeEntries = readGitConfigEntries(path.join(gitDir, "config.worktree"), canonicalRoot);
    ignoreCase = (worktreeEntries === undefined ? undefined : lastConfigEntry(worktreeEntries, "core", "ignorecase")) ?? ignoreCase;
  }
  return ignoreCase === undefined ? undefined : gitConfigBool(ignoreCase.value);
}
