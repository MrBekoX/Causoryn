import { sha256Hex, utf8Encode } from "@causoryn/domain";
import {
  GraphRepositoryError,
  type GitReader,
  type ReadGitTreeOptions,
  type RunGitOptions,
} from "@causoryn/domain/ports";

import type { CompareContentSet, CompareNode } from "./compare.js";
import {
  GuardError,
  parseArchitectureBaseline,
  parseArchitecturePolicy,
} from "./guard-policy-schema.js";
import {
  assertValidGitRef,
  describeManifestShapeError,
  MAX_TAG_PEEL_DEPTH,
  SHA_PATTERN,
  TIMELINE_BASELINE_BLOB_PATH,
  TIMELINE_POLICY_BLOB_PATH,
  TIMELINE_SNAPSHOT_BLOB_PATH,
  TIMELINE_TRUST_WARNING_COMMITTED_GIT_BLOB,
  WORKING_TREE_REF,
  type ReadTimelinePointOptions,
  type ReconstructFileContentSetOptions,
  type TimelineGitOptions,
  type TimelinePointContent,
  type TimelineReconstructUnanalyzed,
  type TimelineTrendBaselineResult,
  type TimelineTrendPolicyResult,
} from "./timeline-types.js";

function isReconstructUnanalyzed(
  value: CompareContentSet | TimelineReconstructUnanalyzed,
): value is TimelineReconstructUnanalyzed {
  const record = value as unknown as Record<string, unknown>;
  return record.status === "unanalyzed" && typeof record.reason === "string";
}

export function assertGitReader(options: TimelineGitOptions | undefined): GitReader {
  if (
    options === undefined ||
    options === null ||
    typeof options !== "object" ||
    options.gitReader === undefined ||
    options.gitReader === null ||
    typeof options.gitReader.readGitBlob !== "function" ||
    typeof options.gitReader.readGitTree !== "function"
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "options.gitReader is required",
    );
  }
  return options.gitReader;
}

function toRunGitOptions(options: RunGitOptions): RunGitOptions {
  return {
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxBufferBytes === undefined ? {} : { maxBufferBytes: options.maxBufferBytes }),
  };
}

function toReadGitTreeOptions(options: ReadGitTreeOptions): ReadGitTreeOptions {
  return {
    ...toRunGitOptions(options),
    ...(options.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
  };
}

function requireGitRun(gitReader: GitReader): NonNullable<GitReader["runGit"]> {
  if (typeof gitReader.runGit !== "function") {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "gitReader must provide runGit for timeline commit and range resolution",
    );
  }
  return gitReader.runGit.bind(gitReader);
}

function requireResolveGitCommitRef(
  gitReader: GitReader,
): NonNullable<GitReader["resolveGitCommitRef"]> {
  if (typeof gitReader.resolveGitCommitRef !== "function") {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "gitReader must provide resolveGitCommitRef for snapshotLookup commit resolution",
    );
  }
  return gitReader.resolveGitCommitRef.bind(gitReader);
}

function parseCommitParents(rawCommit: string): string[] {
  const parents: string[] = [];
  for (const line of rawCommit.split("\n")) {
    if (line === "") break;
    if (line.startsWith("parent ")) {
      const sha = line.slice("parent ".length).trim();
      if (SHA_PATTERN.test(sha)) parents.push(sha);
    }
  }
  return parents;
}

function parseTagObjectTarget(rawTag: string): string {
  for (const line of rawTag.split("\n")) {
    if (line === "") break;
    if (line.startsWith("object ")) {
      const sha = line.slice("object ".length).trim();
      if (SHA_PATTERN.test(sha)) return sha;
      break;
    }
  }
  throw new GraphRepositoryError(
    "timeline/invalid-range",
    "Annotated tag object has no valid 'object' header",
  );
}

/**
 * Bir ref'i türü commit olan bir adresleyiciye (sha veya ref adı) peel eder.
 */
export async function resolveCommitId(
  repoRoot: string,
  ref: string,
  options: TimelineGitOptions,
): Promise<string> {
  assertValidGitRef(ref);
  const runGit = requireGitRun(assertGitReader(options));
  const gitOptions = toRunGitOptions(options);
  let current = ref;
  for (let depth = 0; depth <= MAX_TAG_PEEL_DEPTH; depth++) {
    let type: string;
    try {
      type = (await runGit(repoRoot, ["cat-file", "-t", current], gitOptions)).trim();
    } catch (error) {
      if (
        error instanceof GraphRepositoryError &&
        error.code === "compare/git-command-failed"
      ) {
        throw new GraphRepositoryError(
          "compare/ref-not-found",
          `Ref could not be resolved: ${ref}`,
        );
      }
      throw error;
    }
    if (type === "commit") return current;
    if (type === "tag") {
      const raw = await runGit(repoRoot, ["cat-file", "tag", current], gitOptions);
      current = parseTagObjectTarget(raw);
      continue;
    }
    throw new GraphRepositoryError(
      "timeline/invalid-range",
      `Ref is not a commit or tag (type: ${type}): ${ref}`,
    );
  }
  throw new GraphRepositoryError(
    "timeline/invalid-range",
    `Tag chain exceeded depth ${MAX_TAG_PEEL_DEPTH}: ${ref}`,
  );
}

/**
 * Bounded history-range: `to`'dan `from`'a ilk-ebeveyn zinciri yürüyüşü.
 */
export async function resolveRangeCommitChain(
  repoRoot: string,
  from: string,
  to: string,
  maxRangeWalk: number,
  options: TimelineGitOptions,
): Promise<string[]> {
  if (from === to) {
    throw new GraphRepositoryError(
      "timeline/invalid-range",
      `Range endpoints must differ: ${from}`,
    );
  }
  const runGit = requireGitRun(assertGitReader(options));
  const gitOptions = toRunGitOptions(options);
  const fromId = await resolveCommitId(repoRoot, from, options);
  const fromRaw = await runGit(repoRoot, ["cat-file", "commit", fromId], gitOptions);
  const tipId = await resolveCommitId(repoRoot, to, options);
  const chain: string[] = [tipId];
  let cursorId = tipId;
  let cursorRaw = await runGit(repoRoot, ["cat-file", "commit", cursorId], gitOptions);
  while (cursorRaw !== fromRaw) {
    const parents = parseCommitParents(cursorRaw);
    const firstParent = parents[0];
    if (firstParent === undefined) {
      throw new GraphRepositoryError(
        "timeline/invalid-range",
        `from ('${from}') was not found on the first-parent chain of '${to}' (reached the root commit)`,
      );
    }
    cursorId = firstParent;
    chain.push(cursorId);
    if (chain.length > maxRangeWalk) {
      throw new GraphRepositoryError(
        "timeline/invalid-range",
        `History walk exceeded maxRangeWalk=${maxRangeWalk}; from ('${from}') was not found within that limit`,
      );
    }
    cursorRaw = await runGit(repoRoot, ["cat-file", "commit", cursorId], gitOptions);
  }
  chain.reverse();
  return chain;
}

/**
 * Reconstructs a structural file-level `CompareContentSet` directly from
 * hardened read-only `readGitTree` / `readGitBlob` access.
 */
export async function reconstructFileContentSetFromGitTree(
  repoRoot: string,
  ref: string,
  options: ReconstructFileContentSetOptions,
): Promise<CompareContentSet> {
  const gitReader = assertGitReader(options);
  const treeOptions = toReadGitTreeOptions(options);
  const blobOptions = toRunGitOptions(options);
  const entries = await gitReader.readGitTree(repoRoot, ref, treeOptions);
  const nodes: CompareNode[] = [];
  for (const entry of entries) {
    if (entry.type !== "blob") continue;
    if (entry.path === TIMELINE_SNAPSHOT_BLOB_PATH) continue;
    const blobSha =
      entry.sha ??
      sha256Hex(utf8Encode(await gitReader.readGitBlob(repoRoot, ref, entry.path, blobOptions)));
    nodes.push({
      kind: "File",
      qualifiedName: entry.path,
      relativePath: entry.path,
      attributes: { blobSha },
    });
  }
  return { nodes, edges: [] };
}

/**
 * Resolves a timeline point for `ref` using a strict trust hierarchy.
 */
export async function readTimelinePointFromGit(
  repoRoot: string,
  ref: string,
  options: ReadTimelinePointOptions,
): Promise<TimelinePointContent> {
  if (
    options?.snapshotLookup !== undefined &&
    typeof options.snapshotLookup !== "function"
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "snapshotLookup must be a function",
    );
  }
  if (
    options?.reconstructFromGitTree !== undefined &&
    typeof options.reconstructFromGitTree !== "function"
  ) {
    throw new GraphRepositoryError(
      "timeline/invalid-input",
      "reconstructFromGitTree must be a function",
    );
  }
  const gitReader = assertGitReader(options);
  const gitOptions = toRunGitOptions(options);

  let commitSha: string | undefined;
  if (options.snapshotLookup !== undefined && ref !== WORKING_TREE_REF) {
    commitSha =
      options.commitSha !== undefined && SHA_PATTERN.test(options.commitSha)
        ? options.commitSha
        : SHA_PATTERN.test(ref)
          ? ref
          : await requireResolveGitCommitRef(gitReader)(repoRoot, ref, gitOptions);
    const lookedUp = await options.snapshotLookup(commitSha, ref);
    if (lookedUp !== undefined) {
      const shapeError = describeManifestShapeError(lookedUp);
      if (shapeError !== null) {
        return {
          status: "unanalyzed",
          reason: `snapshot-lookup-invalid-shape: ${shapeError}`,
        };
      }
      return { status: "analyzed", contentSet: lookedUp };
    }
  }

  let reconstructReason: string | undefined;
  if (options.reconstructFromGitTree !== undefined) {
    const knownSha =
      ref === WORKING_TREE_REF
        ? undefined
        : (commitSha ??
          (options.commitSha !== undefined && SHA_PATTERN.test(options.commitSha)
            ? options.commitSha
            : SHA_PATTERN.test(ref)
              ? ref
              : undefined));
    const reconstructed = await options.reconstructFromGitTree(repoRoot, ref, knownSha);
    if (reconstructed !== undefined) {
      if (isReconstructUnanalyzed(reconstructed)) {
        reconstructReason = reconstructed.reason;
      } else {
        const shapeError = describeManifestShapeError(reconstructed);
        if (shapeError !== null) {
          return {
            status: "unanalyzed",
            reason: `git-tree-reconstruct-invalid-shape: ${shapeError}`,
          };
        }
        return { status: "analyzed", contentSet: reconstructed };
      }
    }
  }

  const unanalyzed = (tier3Reason: string): TimelinePointContent => ({
    status: "unanalyzed",
    reason:
      reconstructReason === undefined
        ? tier3Reason
        : `${reconstructReason}; committed snapshot fallback: ${tier3Reason}`,
  });
  let raw: string;
  try {
    raw = await gitReader.readGitBlob(repoRoot, ref, TIMELINE_SNAPSHOT_BLOB_PATH, gitOptions);
  } catch (error) {
    if (
      error instanceof GraphRepositoryError &&
      error.code === "compare/blob-not-found"
    ) {
      return reconstructReason === undefined
        ? unanalyzed(`manifest-not-found: ${TIMELINE_SNAPSHOT_BLOB_PATH}`)
        : { status: "unanalyzed", reason: reconstructReason };
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return unanalyzed(`manifest-not-json: ${detail}`);
  }

  const shapeError = describeManifestShapeError(parsed);
  if (shapeError !== null) {
    return unanalyzed(`manifest-invalid-shape: ${shapeError}`);
  }
  const set = parsed as CompareContentSet;
  return {
    status: "analyzed",
    contentSet: set,
    trustWarning: TIMELINE_TRUST_WARNING_COMMITTED_GIT_BLOB,
  };
}

export async function readTimelineTrendPolicyFromGit(
  repoRoot: string,
  ref: string,
  options: TimelineGitOptions,
): Promise<TimelineTrendPolicyResult> {
  const gitReader = assertGitReader(options);
  let text: string;
  try {
    text = await gitReader.readGitBlob(
      repoRoot,
      ref,
      TIMELINE_POLICY_BLOB_PATH,
      toRunGitOptions(options),
    );
  } catch (error) {
    if (
      error instanceof GraphRepositoryError &&
      error.code === "compare/blob-not-found"
    ) {
      return { status: "missing" };
    }
    throw error;
  }
  try {
    return { status: "ok", policy: parseArchitecturePolicy(text) };
  } catch (error) {
    if (error instanceof GuardError) {
      return { status: "invalid", reason: `${error.code}: ${error.message}` };
    }
    throw error;
  }
}

export async function readTimelineTrendBaselineFromGit(
  repoRoot: string,
  ref: string,
  options: TimelineGitOptions,
): Promise<TimelineTrendBaselineResult> {
  const gitReader = assertGitReader(options);
  let text: string;
  try {
    text = await gitReader.readGitBlob(
      repoRoot,
      ref,
      TIMELINE_BASELINE_BLOB_PATH,
      toRunGitOptions(options),
    );
  } catch (error) {
    if (
      error instanceof GraphRepositoryError &&
      error.code === "compare/blob-not-found"
    ) {
      return { status: "missing" };
    }
    throw error;
  }
  try {
    return { status: "ok", baseline: parseArchitectureBaseline(text) };
  } catch (error) {
    if (error instanceof GuardError) {
      return { status: "invalid", reason: `${error.code}: ${error.message}` };
    }
    throw error;
  }
}
