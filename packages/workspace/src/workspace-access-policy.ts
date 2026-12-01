import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import {
  compileIgnoreRuleSet,
  IGNORE_MATCH_WORK_BUDGET,
  type IgnoreMatchBudget,
  type IgnoreRuleSet,
} from "./ignore-matcher.js";
import {
  MAX_ON_DISK_SPELLING_STEPS,
  NODE_ON_DISK_SPELLING_FS,
  resolveOnDiskSpelling,
  type OnDiskSpellingFs,
} from "./on-disk-spelling.js";
import {
  describeLinkInspectionFailure,
  inspectLinkTargets,
  isUncOrDevicePath,
  LINK_TARGET_INSPECTION_ENABLED,
  normalizeRootLevelAlias,
  pathCrossesLink,
  readRootLevelLinks,
  type PolicyEnvironment,
} from "./path-safety.js";
import {
  ignoreRuleSetInputOf,
  parseWorkspacePolicyConfig,
  type WorkspacePolicyConfig,
} from "./policy-config.js";
import { WorkspacePolicyError } from "./policy-error.js";
import {
  CHECK_NATIVE_NAME_ALIASES,
  CHECK_ON_DISK_SPELLING_BY_DEFAULT,
  checkFileExtensionAndSize,
  comparablePath,
  deny,
  existsAsFile,
  IGNORE_BUDGET_DENY_REASON,
  IS_WIN,
  isInside,
  isLexicalEscape,
  nativeRealpath,
  ON_DISK_SPELLING_DENY_REASON,
  rememberBounded,
  resolvePartialRealpath,
  ROOT_NOT_DECLARED_REASON,
  stripWin32DevicePrefix,
  toPosixRelative,
  uniquePaths,
  windowsSegmentDeny,
  type IgnoreRuleOutcome,
  type IgnoreWorkMeter,
  type PolicyAllow,
  type PolicyCheckOptions,
  type PolicyDecision,
  type PolicyDeny,
} from "./workspace-access-policy-helpers.js";

export type {
  IgnoreWorkMeter,
  PolicyAllow,
  PolicyCheckOptions,
  PolicyDecision,
  PolicyDeny,
};

/**
 * WorkspaceAccessPolicy — Workspace Gateway'in erişim karar mercii
 * (TŞ v2.1 §5 WorkspaceAccess modülü, §9 "explicit izin olmadan indeksleme
 * başlamaz", §19 tehdit modeli, §25/2; sprint-1 görev 2).
 *
 * Karar sırası her aday için sabittir (determinizm, TŞ §6):
 *   1. kök yetkilendirmesi (önce leksik allowlist, sonra realpath canonicalization + allowlist)
 *   2. null byte reddi
 *   3. leksik `..`/mutlak yol sarmalama kontrolü (OWASP normalize)
 *   4. ignore kuralları (atalar dahil; geçiş başına iş bütçesi, aşımda red)
 *   5. realpath (symlink/junction) sarmalama kontrolü (CWE-59; TŞ §19)
 *   5b. kanonik gerçek yola ignore kurallarının YENİDEN uygulanması
 *       (kök-içi symlink'in secret-deny listini bypass etmesi engellenir)
 *   5c. Windows/macOS: native long-name path'e ignore re-check
 *   5d. elsewhere, for caller-supplied paths: ignore re-check on the on-disk
 *       spelling from the directory listings (F44)
 *   6. uzantı filtresi + boyut limiti (yalnızca checkFile)
 */
export class WorkspaceAccessPolicy {
  private readonly canonicalRoots: readonly string[];
  /** The ignore decision (every rule exactly, then the folded rules with look-alike folding). */
  private readonly ignoreRules: IgnoreRuleSet;
  /**
   * Lexical forms of the declared allowRoots. Their components were inspected for
   * UNC/device link targets once, in the constructor (they are the user's own
   * configuration); paths below them are inspected again on every call.
   */
  private readonly declaredRoots: readonly string[];
  /** The filesystem root's own links (see {@link readRootLevelLinks}); empty on Windows. */
  private readonly rootLinks: ReadonlyMap<string, string>;
  /**
   * The authorized area for the lexical gate and the confined link walk: every
   * allowRoot in its declared and canonical forms, and both again with a leading
   * root-level link alias normalized (macOS `/var` -> `/private/var`).
   */
  private readonly areaRoots: readonly string[];
  /** canonicalRoot → native canonical (long-name, on-disk case) root. */
  private readonly nativeRoots = new Map<string, string>();
  /** The on-disk spelling re-check of caller-supplied paths (F44), or undefined when off. */
  private readonly onDiskSpelling: { readonly fs: OnDiskSpellingFs; readonly maxSteps: number } | undefined;

  private constructor(readonly config: WorkspacePolicyConfig, environment: PolicyEnvironment) {
    this.canonicalRoots = config.allowRoots.map((root) => {
      if (isUncOrDevicePath(root)) {
        throw new WorkspacePolicyError(
          "workspace/policy-invalid",
          `allowRoot must not be a UNC or Win32 device path (rejected before filesystem access): ${root}`,
        );
      }
      if (LINK_TARGET_INSPECTION_ENABLED) {
        const inspection = inspectLinkTargets(root);
        if (!inspection.ok) {
          throw new WorkspacePolicyError(
            "workspace/policy-invalid",
            `allowRoot is not usable (${root}): ${describeLinkInspectionFailure(inspection, { within: root })}`,
          );
        }
      }
      try {
        return realpathSync(root);
      } catch {
        // Declared root missing on disk: keep lexical normalized form; authorizeRoot still denies.
        return path.resolve(root);
      }
    });
    this.declaredRoots = config.allowRoots.map((root) => path.resolve(root));
    // Read once, after the allowRoots were validated: public system configuration,
    // never anything derived from a caller's path.
    this.rootLinks = environment.rootLinks ?? (IS_WIN ? new Map<string, string>() : readRootLevelLinks());
    this.areaRoots = uniquePaths([
      ...this.declaredRoots,
      ...this.canonicalRoots,
      ...[...this.declaredRoots, ...this.canonicalRoots].map((root) => normalizeRootLevelAlias(root, this.rootLinks)),
    ]);
    const ignoreInput = ignoreRuleSetInputOf(config);
    this.ignoreRules = compileIgnoreRuleSet(ignoreInput.patterns, { foldedPatterns: ignoreInput.foldedPatterns });
    const spelling = environment.onDiskSpelling;
    this.onDiskSpelling =
      (spelling?.enabled ?? CHECK_ON_DISK_SPELLING_BY_DEFAULT)
        ? {
            fs: spelling?.fs ?? NODE_ON_DISK_SPELLING_FS,
            maxSteps: spelling?.maxSteps ?? MAX_ON_DISK_SPELLING_STEPS,
          }
        : undefined;
  }

  /**
   * Validates the schema and builds the policy; invalid config throws POLICY_INVALID.
   * `environment.rootLinks` replaces the filesystem root's links read at creation.
   */
  static create(input: unknown, environment: PolicyEnvironment = {}): WorkspaceAccessPolicy {
    const parsed = parseWorkspacePolicyConfig(input);
    if (!parsed.ok) {
      throw new WorkspacePolicyError(
        parsed.code,
        `Invalid policy configuration (POLICY_INVALID): ${parsed.issues.join("; ")}`,
      );
    }
    return new WorkspaceAccessPolicy(parsed.config, environment);
  }

  /**
   * Authorizes a root path against user-declared allowRoots (lexical gate first
   * per F21, then link target inspection, realpath containment, and directory check).
   */
  authorizeRoot(rootPath: string): PolicyDecision {
    if (rootPath.length === 0) {
      return deny("workspace/root-not-authorized", "root path is empty");
    }
    if (rootPath.includes("\0")) {
      return deny("workspace/root-not-authorized", "root path contains a null byte");
    }
    if (isUncOrDevicePath(rootPath)) {
      return deny(
        "workspace/root-not-authorized",
        "root path must not be a UNC or Win32 device path (rejected before filesystem access)",
        "unc-or-device-path",
      );
    }
    const aliasDeny = windowsSegmentDeny("workspace/root-not-authorized", rootPath, "root path is not usable");
    if (aliasDeny !== undefined) {
      return aliasDeny;
    }
    // Lexical gate: nothing below touches the filesystem for a root spelled outside
    // the declared area.
    const gate = this.lexicalAreaOf(path.resolve(rootPath));
    if (gate === undefined) {
      return deny("workspace/root-not-authorized", ROOT_NOT_DECLARED_REASON);
    }
    const { lexical: lexicalRoot, area: trustedStart } = gate;
    const linkDeny = this.inspectRootLinks(lexicalRoot, trustedStart);
    if (linkDeny !== undefined) {
      return linkDeny;
    }
    let canonical: string;
    try {
      canonical = realpathSync(lexicalRoot);
    } catch {
      // A root below a link that cannot be resolved (a dangling link planted in
      // the repository) gets the same answer as any root outside the allowRoots,
      // so the reason never tells whether a link target outside them exists.
      if (pathCrossesLink(lexicalRoot, trustedStart)) {
        return deny("workspace/root-not-authorized", ROOT_NOT_DECLARED_REASON);
      }
      return deny(
        "workspace/root-not-authorized",
        "root could not be resolved to a real path (missing or inaccessible); an unverifiable root cannot be trusted",
      );
    }
    // Containment before the type check: the type of a link target outside the
    // allowRoots is never reported.
    const declared = this.canonicalRoots.find((canonicalRoot) => isInside(canonicalRoot, canonical));
    if (declared === undefined) {
      return deny("workspace/root-not-authorized", ROOT_NOT_DECLARED_REASON);
    }
    let isDirectory = true;
    try {
      isDirectory = statSync(canonical).isDirectory();
    } catch {
      return deny("workspace/root-not-authorized", "root status could not be read");
    }
    if (!isDirectory) {
      return deny("workspace/root-not-authorized", "root is not a directory");
    }
    return { allowed: true, canonicalRoot: canonical, relativePath: "." };
  }

  private lexicalAreaOf(resolvedRoot: string): { readonly lexical: string; readonly area: string } | undefined {
    const normalized = normalizeRootLevelAlias(resolvedRoot, this.rootLinks);
    for (const lexical of normalized === resolvedRoot ? [resolvedRoot] : [resolvedRoot, normalized]) {
      const area = this.areaRoots.find((areaRoot) => isInside(areaRoot, lexical));
      if (area !== undefined) {
        return { lexical, area };
      }
    }
    return undefined;
  }

  /** Path access decision: root auth -> null byte -> traversal -> ignore -> symlink escape. */
  checkPath(rootPath: string, candidatePath: string, options: PolicyCheckOptions = {}): PolicyDecision {
    const meter = options.ignoreWork;
    const rootDecision = this.authorizeRoot(rootPath);
    if (!rootDecision.allowed) {
      return rootDecision;
    }
    if (candidatePath.includes("\0")) {
      return deny("workspace/path-denied", "candidate path contains a null byte (OWASP %00 bypass)");
    }
    if (isUncOrDevicePath(candidatePath)) {
      return deny(
        "workspace/path-denied",
        "candidate path must not be a UNC or Win32 device path (rejected before filesystem access)",
        "unc-or-device-path",
      );
    }
    // 2b) Windows name aliases: `a.pem::$DATA`, `a.pem.`, `a.pem ` and device names.
    const aliasDeny = windowsSegmentDeny("workspace/path-denied", candidatePath, "candidate path is not usable");
    if (aliasDeny !== undefined) {
      return aliasDeny;
    }

    // 3) Lexical resolution: normalize `..` and absolute paths before IO.
    const candidateNormalized = stripWin32DevicePrefix(candidatePath);
    let absolute = path.isAbsolute(candidateNormalized)
      ? path.resolve(candidateNormalized)
      : path.resolve(rootDecision.canonicalRoot, candidateNormalized);
    let relative = path.relative(rootDecision.canonicalRoot, absolute);
    if (isLexicalEscape(relative) && path.isAbsolute(candidateNormalized)) {
      const lexicalRoot = path.resolve(stripWin32DevicePrefix(rootPath));
      if (lexicalRoot !== rootDecision.canonicalRoot) {
        const relativeFromCallerRoot = path.relative(lexicalRoot, absolute);
        if (!isLexicalEscape(relativeFromCallerRoot)) {
          relative = relativeFromCallerRoot;
          absolute = path.resolve(rootDecision.canonicalRoot, relativeFromCallerRoot);
        }
      }
    }
    if (isLexicalEscape(relative)) {
      return deny(
        "workspace/path-denied",
        "candidate path escapes the root after lexical resolution (`..` traversal or a different root)",
        "..",
      );
    }

    // 3b) Reject UNC/device link targets below the canonical root via lstat/readlink.
    if (LINK_TARGET_INSPECTION_ENABLED) {
      const inspection = inspectLinkTargets(absolute, { startDir: rootDecision.canonicalRoot });
      if (!inspection.ok) {
        return deny(
          "workspace/path-denied",
          `candidate path is not usable: ${describeLinkInspectionFailure(inspection, { within: rootDecision.canonicalRoot })}`,
          inspection.reason,
        );
      }
    }

    // 4) Ignore rules (candidate and ancestors under per-pass work budget F32).
    const lexicalPosix = toPosixRelative(relative);
    if (lexicalPosix !== ".") {
      const outcome = this.matchIgnoreRules(lexicalPosix, absolute, meter);
      if (outcome.kind === "budget-exhausted") {
        return deny("workspace/path-denied", IGNORE_BUDGET_DENY_REASON, "ignore-match-budget");
      }
      if (outcome.kind === "matched") {
        return deny("workspace/path-denied", "candidate path matches an ignore rule", outcome.pattern);
      }
    }

    // 5) Symlink/junction escape containment (CWE-59).
    const resolved = resolvePartialRealpath(absolute);
    if (resolved === undefined) {
      return deny("workspace/path-denied", "the real path of the candidate could not be resolved");
    }
    if (!isInside(rootDecision.canonicalRoot, resolved)) {
      return deny(
        "workspace/path-denied",
        "the real path of the candidate (symlink/junction) escapes the root",
        "realpath-containment",
      );
    }
    // 5b) Re-check ignore rules on canonical real path (prevents in-root symlink bypass).
    const canonicalRelative = path.relative(rootDecision.canonicalRoot, resolved);
    const canonicalPosix = toPosixRelative(canonicalRelative);
    if (canonicalPosix !== "." && canonicalPosix !== lexicalPosix) {
      const outcome = this.matchIgnoreRules(canonicalPosix, resolved, meter);
      if (outcome.kind === "budget-exhausted") {
        return deny("workspace/path-denied", IGNORE_BUDGET_DENY_REASON, "ignore-match-budget");
      }
      if (outcome.kind === "matched") {
        return deny(
          "workspace/path-denied",
          "the canonical real path matches an ignore rule (ignore bypass through a symlink was blocked)",
          outcome.pattern,
        );
      }
    }
    // 5c) Native long-name re-check (Windows 8.3 short names & Windows/macOS letter case).
    if (CHECK_NATIVE_NAME_ALIASES) {
      const nativeDeny = this.checkNativeNameAliases(
        rootDecision.canonicalRoot,
        absolute,
        canonicalPosix,
        meter,
      );
      if (nativeDeny !== undefined) {
        return nativeDeny;
      }
    }
    // 5d) On-disk spelling re-check (F44) for caller-supplied paths where no native realpath exists.
    if (this.onDiskSpelling !== undefined && options.namesFromDirectoryListing !== true && canonicalPosix !== ".") {
      const spellingDeny = this.checkOnDiskSpelling(rootDecision.canonicalRoot, canonicalPosix, lexicalPosix, meter);
      if (spellingDeny !== undefined) {
        return spellingDeny;
      }
    }
    return {
      allowed: true,
      canonicalRoot: rootDecision.canonicalRoot,
      relativePath: canonicalPosix,
    };
  }

  /**
   * File access decision: checkPath + extension filter + size limit.
   * When `sizeBytes` is omitted, reads the file's actual size if it exists.
   */
  checkFile(
    rootPath: string,
    candidatePath: string,
    sizeBytes?: number,
    options: PolicyCheckOptions = {},
  ): PolicyDecision {
    if (sizeBytes !== undefined && (!Number.isFinite(sizeBytes) || sizeBytes < 0)) {
      return deny(
        "workspace/path-denied",
        "invalid sizeBytes: a finite, non-negative number is expected",
        "sizeBytes",
      );
    }
    const decision = this.checkPath(rootPath, candidatePath, options);
    if (!decision.allowed) {
      return decision;
    }
    return checkFileExtensionAndSize(this.config, decision, sizeBytes);
  }

  private matchIgnoreRules(
    posixRelative: string,
    absoluteForFileCheck: string,
    meter: IgnoreWorkMeter | undefined,
  ): IgnoreRuleOutcome {
    const lastIsDirectory = !existsAsFile(absoluteForFileCheck);
    const budget: IgnoreMatchBudget = { remaining: IGNORE_MATCH_WORK_BUDGET };
    const outcome = this.ignoreRules.match(posixRelative, lastIsDirectory, budget);
    if (meter !== undefined) {
      meter.steps += IGNORE_MATCH_WORK_BUDGET - budget.remaining;
      if (outcome.kind === "budget-exhausted") {
        meter.budgetDenials += 1;
      }
    }
    return outcome;
  }

  private inspectRootLinks(lexicalRoot: string, trustedStart: string): PolicyDeny | undefined {
    if (!LINK_TARGET_INSPECTION_ENABLED) {
      return undefined;
    }
    const inspection = inspectLinkTargets(lexicalRoot, {
      startDir: trustedStart,
      confineTo: this.areaRoots,
    });
    if (!inspection.ok && inspection.reason === "link-leaves-area") {
      return deny("workspace/root-not-authorized", ROOT_NOT_DECLARED_REASON);
    }
    if (!inspection.ok) {
      return deny(
        "workspace/root-not-authorized",
        `root path is not usable: ${describeLinkInspectionFailure(inspection, { within: trustedStart })}`,
        inspection.reason,
      );
    }
    return undefined;
  }

  /** Native canonical form of an authorized canonical root (cached per instance). */
  private nativeRootOf(canonicalRoot: string): string | undefined {
    const cached = this.nativeRoots.get(canonicalRoot);
    if (cached !== undefined) {
      return cached;
    }
    let nativeRoot: string;
    try {
      nativeRoot = nativeRealpath(canonicalRoot);
    } catch {
      return undefined;
    }
    rememberBounded(this.nativeRoots, canonicalRoot, nativeRoot);
    return nativeRoot;
  }

  private checkNativeNameAliases(
    canonicalRoot: string,
    absolute: string,
    canonicalPosix: string,
    meter: IgnoreWorkMeter | undefined,
  ): PolicyDeny | undefined {
    const nativeRoot = this.nativeRootOf(canonicalRoot);
    const nativeResolved = resolvePartialRealpath(absolute, nativeRealpath);
    if (nativeRoot === undefined || nativeResolved === undefined) {
      return deny(
        "workspace/path-denied",
        "the native canonical path of the candidate could not be resolved",
        "native-realpath",
      );
    }
    if (!isInside(nativeRoot, nativeResolved)) {
      return deny(
        "workspace/path-denied",
        "the native canonical path of the candidate escapes the root",
        "realpath-containment",
      );
    }
    const nativePosix = toPosixRelative(path.relative(nativeRoot, nativeResolved));
    if (nativePosix === "." || comparablePath(nativePosix) === comparablePath(canonicalPosix)) {
      return undefined;
    }
    const outcome = this.matchIgnoreRules(nativePosix, nativeResolved, meter);
    if (outcome.kind === "budget-exhausted") {
      return deny("workspace/path-denied", IGNORE_BUDGET_DENY_REASON, "ignore-match-budget");
    }
    if (outcome.kind === "none") {
      return undefined;
    }
    return deny(
      "workspace/path-denied",
      "the native canonical long-name path matches an ignore rule (a short-name or letter-case alias was blocked)",
      outcome.pattern,
    );
  }

  private checkOnDiskSpelling(
    canonicalRoot: string,
    canonicalPosix: string,
    lexicalPosix: string,
    meter: IgnoreWorkMeter | undefined,
  ): PolicyDeny | undefined {
    const spelling = this.onDiskSpelling;
    if (spelling === undefined) return undefined;
    const stored = resolveOnDiskSpelling(canonicalRoot, canonicalPosix, spelling.fs, spelling.maxSteps);
    if (stored.kind === "unverified") {
      return deny("workspace/path-denied", `${ON_DISK_SPELLING_DENY_REASON}: ${stored.reason}`, "on-disk-spelling");
    }
    if (stored.kind === "verbatim" || stored.posixRelative === lexicalPosix) {
      return undefined;
    }
    const storedAbsolute = path.join(canonicalRoot, ...stored.posixRelative.split("/"));
    const outcome = this.matchIgnoreRules(stored.posixRelative, storedAbsolute, meter);
    if (outcome.kind === "budget-exhausted") {
      return deny("workspace/path-denied", IGNORE_BUDGET_DENY_REASON, "ignore-match-budget");
    }
    if (outcome.kind === "none") {
      return undefined;
    }
    return deny(
      "workspace/path-denied",
      "the on-disk spelling of the candidate matches an ignore rule (a letter-case or short-name alias was blocked)",
      outcome.pattern,
    );
  }
}
