/**
 * Working-tree NuGet restore output versus the commit being analyzed.
 *
 * History tools analyze a git commit from its objects, but `obj/project.assets.json`
 * and the restored packages are not in git: they describe whatever the working
 * tree was last restored for. For a commit analysis an assets file is therefore
 * used only when it provably belongs to the commit (gate 8):
 *
 * 1. the commit has exactly one project file in the assets file's directory and
 *    it is the project the file was restored for;
 * 2. the commit's declared direct PackageReferences (project file and nearest
 *    Directory.Build.props, literal versions only) equal the restored direct,
 *    non-implicit package dependencies, id by id and normalized version by
 *    normalized version, for every target framework;
 * 3. the declared ProjectReferences equal the restored ones;
 * 4. every referenced project passes the same checks (fixpoint, so reference
 *    cycles are tolerated).
 *
 * An assets file that fails (or cannot be checked: conditions, expressions,
 * central package management ...) is not used and one `build inputs:` note
 * says why - bounded, sorted, free of paths outside the workspace.
 * Accepted files go through the normal, confined extraction
 * (nuget-discovery.ts), so every path/size/probe bound still applies.
 *
 * `fingerprintRestoreOutputs` describes the working tree's restore state
 * (file, size, mtime) for the history cache key: a cached commit analysis must
 * not survive a re-restore, because that can change which files are used.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { posix as pathPosix } from "node:path";
import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";
import {
  assetsDisplayPath,
  createNugetProbeBudget,
  extractAssetsFileDirs,
  finishReferenceDirs,
  findProjectAssetsFiles,
  openNugetDiscoveryRoot,
  probeBudgetExhaustedWarning,
  readAssetsContent,
  scanProjectAssetsFiles,
  type NugetDiscoveryRoot,
} from "./nuget-discovery.js";
import type { NugetTrustOptions } from "./nuget-roots.js";
import { declaredInputsOf, normalizeNuGetVersion, type DeclaredProjectInputs } from "./package-references.js";
import type { ProjectFileSource } from "./project-file-source.js";
import { snippet } from "./msbuild-eval.js";
import { resolveSafeRealRoot } from "./safe-fs.js";
import { MAX_PROJECT_ASSETS_BYTES, type NugetReferenceDiscoveryResult } from "./types.js";

const MAX_NOTES = 8;
const MAX_NOTE_CHARS = 400;
const MAX_FRAMEWORKS = 64;
const MAX_DEPENDENCIES_PER_FRAMEWORK = 5000;
const MAX_RESTORED_PROJECT_REFERENCES = 1024;
const MAX_DIFFERENCES_SHOWN = 3;

/* ------------------------------------------------------------------ */
/* Restore summary                                                     */
/* ------------------------------------------------------------------ */

interface FrameworkRestore {
  /** Lower-case package id -> normalized restored version ('?' when it is not a plain minimum version). */
  readonly packages: Map<string, string>;
  /** Lower-case package id -> id as written in the assets file (for messages). */
  readonly packageIds: Map<string, string>;
  /** Normalized lower-case workspace-relative project paths. */
  readonly projectReferences: Set<string>;
}

interface RestoreSummary {
  readonly displayPath: string;
  /** Workspace-relative directory of the project ('' for the root). */
  readonly directory: string;
  readonly projectFileName: string | undefined;
  readonly frameworks: ReadonlyMap<string, FrameworkRestore>;
  /** The target frameworks the restore was made for (as the project wrote them), lower-case. */
  readonly targetFrameworks: ReadonlySet<string>;
  /** Set when the file cannot be compared at all. */
  readonly problem: string | undefined;
}

const MAX_TARGET_FRAMEWORK_CHARS = 100;

function lowerFrameworkName(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TARGET_FRAMEWORK_CHARS
    ? value.trim().toLowerCase()
    : undefined;
}

/**
 * The target frameworks of a restore: `restore.originalTargetFrameworks` (the
 * frameworks as the project file wrote them), else each framework's
 * `targetAlias`, else its key.
 */
function restoredTargetFrameworks(
  restore: Record<string, unknown>,
  frameworkRecords: Record<string, unknown>,
  restoreFrameworks: Record<string, unknown>,
  names: readonly string[],
): ReadonlySet<string> {
  const original = own(restore, "originalTargetFrameworks");
  if (Array.isArray(original) && original.length > 0 && original.length <= MAX_FRAMEWORKS) {
    const listed = original.map(lowerFrameworkName);
    if (listed.every((name) => name !== undefined)) return new Set(listed as string[]);
  }
  const frameworks = new Set<string>();
  for (const name of names) {
    const record = frameworkRecords[name];
    const restoreRecord = restoreFrameworks[name];
    const alias =
      (isRecord(record) ? lowerFrameworkName(own(record, "targetAlias")) : undefined) ??
      (isRecord(restoreRecord) ? lowerFrameworkName(own(restoreRecord, "targetAlias")) : undefined);
    frameworks.add(alias ?? name.toLowerCase());
  }
  return frameworks;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function ownRecord(record: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const value = own(record, key);
  return isRecord(value) ? value : undefined;
}

function segmentsOf(path: string): string[] | null {
  const parts = path.replace(/\\/g, "/").split("/").filter((part) => part.length > 0 && part !== ".");
  return parts.includes("..") ? null : parts;
}

/** Workspace-relative lower-case path of an absolute project path, given the absolute project directory. */
function workspaceRelative(projectAbsoluteDir: string, directory: string, targetAbsolute: string): string | null {
  const from = segmentsOf(projectAbsoluteDir);
  const to = segmentsOf(targetAbsolute);
  if (from === null || to === null) return null;
  let common = 0;
  while (common < from.length && common < to.length && from[common]?.toLowerCase() === to[common]?.toLowerCase()) {
    common += 1;
  }
  const relative = [...Array<string>(from.length - common).fill(".."), ...to.slice(common)].join("/");
  const joined = pathPosix.normalize(directory.length === 0 ? relative : `${directory}/${relative}`);
  return joined === ".." || joined.startsWith("../") ? null : joined.toLowerCase();
}

function restoredVersion(raw: unknown): string {
  if (typeof raw !== "string") return "?";
  // NuGet writes the declared minimum version as "[1.2.3, )".
  const match = /^\[\s*([^,\s\]()[]{1,120})\s*,\s*\)$/.exec(raw.trim());
  return (match?.[1] === undefined ? undefined : normalizeNuGetVersion(match[1])) ?? "?";
}

/**
 * What an assets file's `content` (read once by the caller; null when it could
 * not be read safely) says about the project it was restored for.
 */
function summarizeRestore(displayPath: string, content: string | null): RestoreSummary {
  const directory = pathPosix.dirname(pathPosix.dirname(displayPath));
  const base = { displayPath, directory: directory === "." ? "" : directory };
  const failed = (problem: string): RestoreSummary => ({
    ...base,
    projectFileName: undefined,
    frameworks: new Map(),
    targetFrameworks: new Set(),
    problem,
  });

  if (content === null) {
    return failed(`it could not be read safely (not a regular file, or larger than ${String(MAX_PROJECT_ASSETS_BYTES)} bytes)`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return failed("it is not valid JSON");
  }
  const project = isRecord(parsed) ? ownRecord(parsed, "project") : undefined;
  const restore = project === undefined ? undefined : ownRecord(project, "restore");
  const projectPath = restore === undefined ? undefined : own(restore, "projectPath");
  if (project === undefined || restore === undefined || typeof projectPath !== "string") {
    return failed("it has no project/restore section that can be compared");
  }
  const absolutePath = projectPath.replace(/\\/g, "/");
  const projectFileName = absolutePath.slice(absolutePath.lastIndexOf("/") + 1);
  const projectAbsoluteDir = absolutePath.slice(0, Math.max(0, absolutePath.lastIndexOf("/")));

  const frameworkRecords = ownRecord(project, "frameworks") ?? {};
  const restoreFrameworks = ownRecord(restore, "frameworks") ?? {};
  const names = [...new Set([...Object.keys(frameworkRecords), ...Object.keys(restoreFrameworks)])].sort();
  if (names.length === 0) return failed("it lists no target framework");
  if (names.length > MAX_FRAMEWORKS) return failed(`it lists more than ${String(MAX_FRAMEWORKS)} target frameworks`);

  const frameworks = new Map<string, FrameworkRestore>();
  for (const name of names) {
    const packages = new Map<string, string>();
    const packageIds = new Map<string, string>();
    const projectReferences = new Set<string>();
    const framework = frameworkRecords[name];
    const dependencies = isRecord(framework) ? ownRecord(framework, "dependencies") : undefined;
    if (dependencies !== undefined) {
      const ids = Object.keys(dependencies);
      if (ids.length > MAX_DEPENDENCIES_PER_FRAMEWORK) {
        return failed(`it lists more than ${String(MAX_DEPENDENCIES_PER_FRAMEWORK)} direct dependencies in one target framework`);
      }
      for (const id of ids) {
        const entry = dependencies[id];
        if (!isRecord(entry) || own(entry, "target") !== "Package" || own(entry, "autoReferenced") === true) continue;
        packages.set(id.toLowerCase(), restoredVersion(own(entry, "version")));
        packageIds.set(id.toLowerCase(), id);
      }
    }
    const restoreFramework = restoreFrameworks[name];
    const references = isRecord(restoreFramework) ? ownRecord(restoreFramework, "projectReferences") : undefined;
    if (references !== undefined) {
      const keys = Object.keys(references);
      if (keys.length > MAX_RESTORED_PROJECT_REFERENCES) {
        return failed(`it lists more than ${String(MAX_RESTORED_PROJECT_REFERENCES)} project references`);
      }
      for (const key of keys) {
        projectReferences.add(workspaceRelative(projectAbsoluteDir, base.directory, key) ?? `?${key.length}`);
      }
    }
    frameworks.set(name, { packages, packageIds, projectReferences });
  }
  return {
    ...base,
    projectFileName,
    frameworks,
    targetFrameworks: restoredTargetFrameworks(restore, frameworkRecords, restoreFrameworks, names),
    problem: undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Gate                                                                */
/* ------------------------------------------------------------------ */

/** An assets file that matches the commit locally; small on purpose (no restore content is kept). */
interface Candidate {
  readonly displayPath: string;
  readonly projectPath: string;
  readonly declared: DeclaredProjectInputs;
}

function describeDifferences(restored: FrameworkRestore, declared: DeclaredProjectInputs): string[] {
  const differences: string[] = [];
  for (const id of [...new Set([...restored.packages.keys(), ...declared.packages.keys()])].sort()) {
    const restoredVersion = restored.packages.get(id);
    const declaredVersion = declared.packages.get(id);
    if (restoredVersion === declaredVersion) continue;
    const shown = snippet(restored.packageIds.get(id) ?? declared.packageIds.get(id) ?? id).slice(0, 60);
    differences.push(
      restoredVersion === undefined
        ? `${shown} is declared (${declaredVersion ?? "?"}) but was not restored`
        : declaredVersion === undefined
          ? `${shown} was restored (${restoredVersion}) but is not declared`
          : `${shown} restored ${restoredVersion}, declared ${declaredVersion}`,
    );
  }
  return differences;
}

function sameSet(a: ReadonlySet<string>, b: readonly string[]): boolean {
  return a.size === b.length && b.every((value) => a.has(value));
}

/** The reason a summary does not belong to the commit, or the candidate when it does (locally). */
function checkLocally(source: ProjectFileSource, summary: RestoreSummary): Candidate | string {
  if (summary.problem !== undefined) return summary.problem;
  const directoryLabel = summary.directory.length === 0 ? "the workspace root" : `'${snippet(summary.directory)}'`;
  const projectFiles = source.listProjectFiles(summary.directory);
  if (projectFiles === "unsafe") return `the commit's project files in ${directoryLabel} could not be listed safely`;
  if (projectFiles.length === 0) return `the commit has no project file in ${directoryLabel}`;
  if (projectFiles.length > 1) return `the commit has several project files in ${directoryLabel}`;
  const projectFile = projectFiles[0] ?? "";
  if (summary.projectFileName?.toLowerCase() !== projectFile.toLowerCase()) {
    return "it was restored for another project file than the commit's";
  }
  const projectPath = summary.directory.length === 0 ? projectFile : `${summary.directory}/${projectFile}`;
  const declared = declaredInputsOf(source, projectPath);
  if (declared.unverifiable !== undefined) {
    return `the commit's references cannot be compared: ${declared.unverifiable}`;
  }
  if (!sameSet(summary.targetFrameworks, declared.targetFrameworks)) {
    const restoredNames = [...summary.targetFrameworks].sort().join(", ");
    return `it was restored for target frameworks ${snippet(restoredNames)}, the commit declares ${snippet(declared.targetFrameworks.join(", "))}`;
  }
  for (const restored of summary.frameworks.values()) {
    const differences = describeDifferences(restored, declared);
    if (differences.length > 0) {
      const shown = differences.slice(0, MAX_DIFFERENCES_SHOWN).join("; ");
      const more = differences.length > MAX_DIFFERENCES_SHOWN ? ` (+${String(differences.length - MAX_DIFFERENCES_SHOWN)} more)` : "";
      return `its package references differ from the commit's: ${shown}${more}`;
    }
    if (!sameSet(restored.projectReferences, declared.projectReferences)) {
      return "its project references differ from the commit's";
    }
  }
  return { displayPath: summary.displayPath, projectPath, declared };
}

function limitNote(text: string): string {
  const note = `${BUILD_INPUT_NOTE_PREFIX}${text}`;
  return note.length > MAX_NOTE_CHARS ? `${note.slice(0, MAX_NOTE_CHARS - 3)}...` : note;
}

/** What one assets file contributes once it matches the commit locally (extracted from the content read for the gate). */
interface Extracted {
  readonly candidate: Candidate;
  readonly dirs: Set<string>;
  readonly warnings: string[];
}

/** The sorted, bounded `build inputs:` notes of the rejected assets files. */
function rejectionNotes(rejected: ReadonlyMap<string, string>): string[] {
  const sortedRejected = [...rejected].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const notes = sortedRejected
    .slice(0, MAX_NOTES)
    .map(([displayPath, reason]) => limitNote(`${snippet(displayPath)} was not used: ${reason}`));
  if (sortedRejected.length > MAX_NOTES) {
    notes.push(limitNote(`${String(sortedRejected.length - MAX_NOTES)} more restore outputs were not used`));
  }
  return notes;
}

/* ------------------------------------------------------------------ */
/* Entry points                                                        */
/* ------------------------------------------------------------------ */

/**
 * Compile-time DLL directories from the working tree's restore outputs that
 * match the commit held in `source`; the notes of the outputs that do not are
 * the `build inputs:` entries of `warnings`.
 */
export function discoverCommitNugetReferenceDirs(
  rootDir: string,
  source: ProjectFileSource,
  trustOptions: NugetTrustOptions = {},
): NugetReferenceDiscoveryResult {
  const root = openNugetDiscoveryRoot(rootDir, trustOptions);
  if (root === null) return { referenceDirs: [], warnings: [] };

  // Each assets file is read once. What it says is compared with the commit and,
  // when it matches locally, its directories are extracted from the very same
  // content before the next file is read: no second read to race with, and only
  // small per-file results (never the files themselves) are kept for the closure.
  const files = findProjectAssetsFiles(root);
  const budget = createNugetProbeBudget();
  const rejected = new Map<string, string>();
  const passing = new Map<string, Extracted>();
  for (const [index, assetsPath] of files.entries()) {
    const displayPath = assetsDisplayPath(root, assetsPath);
    const content = readAssetsContent(root, assetsPath);
    const outcome = checkLocally(source, summarizeRestore(displayPath, content));
    if (typeof outcome === "string" || content === null) {
      rejected.set(displayPath, typeof outcome === "string" ? outcome : "it could not be read safely");
      continue;
    }
    const extracted: Extracted = { candidate: outcome, dirs: new Set(), warnings: [] };
    if (!budget.exhausted) {
      extractAssetsFileDirs(root, displayPath, content, files.length - index, extracted.dirs, budget, extracted.warnings);
    }
    passing.set(outcome.projectPath.toLowerCase(), extracted);
  }

  // Closure: a project whose referenced project has no accepted output is rejected too.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [key, { candidate }] of passing) {
      const missing = candidate.declared.projectReferences.find((reference) => !passing.has(reference));
      if (missing === undefined) continue;
      rejected.set(
        candidate.displayPath,
        `the referenced project '${snippet(missing)}' has no restore output that matches the commit`,
      );
      passing.delete(key);
      changed = true;
    }
  }

  const discovered = new Set<string>();
  const warnings = rejectionNotes(rejected);
  for (const { dirs, warnings: fileWarnings } of passing.values()) {
    for (const dir of dirs) discovered.add(dir);
    warnings.push(...fileWarnings);
  }
  if (budget.exhausted) warnings.push(probeBudgetExhaustedWarning());
  return { referenceDirs: finishReferenceDirs(discovered), warnings };
}

/**
 * Directory entries the fingerprint scan lists at most. It runs on the MCP
 * server's main thread (the history cache key), so it is bounded in work, not
 * only in directories visited: a tree past it has no fingerprint.
 */
export const MAX_FINGERPRINT_SCAN_ENTRIES = 50_000;

/**
 * Digest of the working tree's restore state: every `obj/project.assets.json`
 * the discovery would consider, with its size and modification time. `none`
 * when there is no restore output or the root is unusable. Throws (the state
 * is unknown, so nothing may be cached under it) when the scan would list more
 * than `maxEntries` directory entries.
 */
export function fingerprintRestoreOutputs(
  rootDir: string,
  options: { readonly maxEntries?: number } = {},
): string {
  const realRoot = resolveSafeRealRoot(rootDir);
  if (realRoot === null) return "none";
  const root: NugetDiscoveryRoot = { realRoot, trustedRoots: [] };
  const maxEntries = options.maxEntries ?? MAX_FINGERPRINT_SCAN_ENTRIES;
  const scan = scanProjectAssetsFiles(root, maxEntries);
  if (scan.exhausted) {
    throw new Error(
      `the workspace lists more than ${String(maxEntries)} directory entries near its root, so its NuGet restore state cannot be fingerprinted within its limit`,
    );
  }
  const lines: string[] = [];
  for (const assetsPath of scan.files) {
    try {
      const stat = lstatSync(assetsPath);
      lines.push(`${assetsDisplayPath(root, assetsPath)}\t${String(stat.size)}\t${String(stat.mtimeMs)}`);
    } catch {
      lines.push(`${assetsDisplayPath(root, assetsPath)}\tunreadable`);
    }
  }
  if (lines.length === 0) return "none";
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}
