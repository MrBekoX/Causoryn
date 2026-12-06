import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  assertValidGitRef,
  readGitBlob,
  resolveGitCommitRef,
  WORKING_TREE_REF,
} from "@causoryn/workspace/git";

import { CausorynToolError } from "../../errors.js";
import { graphErrorToToolError } from "../shared/graph-errors.js";

/**
 * Read-only git helpers shared by the architecture guard inputs and the contracts check of
 * causoryn_verify_change. Both only ever run the allowlisted `rev-parse` / `cat-file` argv reads of
 * `@causoryn/workspace/git` (no shell, no checkout): a ref is resolved to a commit SHA once and every
 * blob is then read by that SHA, so a ref that moves while the tool runs cannot split one report
 * across two commits.
 */

/**
 * Resolves the trusted commit rules and contract specs are read from.
 *
 * - An explicit `baseRef` is validated hard: `working-tree` and malformed refs throw
 *   INVALID_ARGUMENT, a ref that does not resolve throws the mapped graph error.
 * - A default ref (the preflight manifest head, else HEAD) that cannot be resolved (no git, no commit)
 *   is not an error: the result is undefined and each caller reports what it could not read.
 */
export async function resolveTrustedCommit(
  canonicalRoot: string,
  trustedBaseRef: string,
  explicitBaseRef: string | undefined,
): Promise<string | undefined> {
  if (explicitBaseRef !== undefined) {
    if (explicitBaseRef === WORKING_TREE_REF) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        "baseRef must be a git commit, branch, or tag ref (working-tree cannot be used as a trusted base ref)",
      );
    }
    assertValidGitRef(explicitBaseRef);
    try {
      return await resolveGitCommitRef(canonicalRoot, explicitBaseRef);
    } catch (error) {
      if (error instanceof GraphRepositoryError) {
        throw graphErrorToToolError(error);
      }
      throw error;
    }
  }
  if (trustedBaseRef === WORKING_TREE_REF) return undefined;
  try {
    assertValidGitRef(trustedBaseRef);
    return await resolveGitCommitRef(canonicalRoot, trustedBaseRef);
  } catch (error) {
    if (!(error instanceof GraphRepositoryError)) throw error;
    return undefined;
  }
}

export type TrustedGitBlobRead =
  | { readonly status: "ok"; readonly text: string }
  | { readonly status: "missing" }
  | { readonly status: "too-large" }
  | { readonly status: "unreadable" };

/**
 * Reads one blob of a trusted commit by SHA. The outcome is data, never an exception, for every
 * condition a repository can legitimately be in: no such blob (`missing`), over `maxBytes`
 * (`too-large`), git or the commit unavailable (`unreadable`). Errors that point at a bug in this
 * server (anything else) still propagate.
 */
export async function readTrustedGitBlob(
  canonicalRoot: string,
  commit: string,
  blobPath: string,
  maxBytes: number,
): Promise<TrustedGitBlobRead> {
  try {
    const text = await readGitBlob(canonicalRoot, commit, blobPath, { maxBufferBytes: maxBytes });
    if (Buffer.byteLength(text, "utf8") > maxBytes) return { status: "too-large" };
    return { status: "ok", text };
  } catch (error) {
    if (error instanceof GraphRepositoryError) {
      if (/maxBuffer/i.test(error.message)) return { status: "too-large" };
      if (error.code === "compare/blob-not-found") return { status: "missing" };
      if (
        error.code === "compare/ref-not-found" ||
        error.code === "compare/git-unavailable" ||
        error.code === "compare/git-command-failed"
      ) {
        return { status: "unreadable" };
      }
    }
    throw error;
  }
}
