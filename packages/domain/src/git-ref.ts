/**
 * Git ref grammar check (pure, no I/O).
 *
 * The single source for every package that passes a user-supplied ref to git: a leading `-`
 * would be read as a command-line option, so refs are checked against a linear-time grammar and
 * the `git check-ref-format` rules before they reach an argv. `@causoryn/workspace/git` and the
 * graph timeline re-export this function (tests/git-ref-single-source.test.ts).
 */
import { GraphRepositoryError } from "./ports/graph-repository.js";

const MAX_REF_LENGTH = 200;
const REF_PATTERN = /^[A-Za-z0-9._/-]+(?:[~^][0-9]{0,6})*$/;

/** Validates a Git ref name against linear-time grammar and check-ref-format rules. */
export function assertValidGitRef(ref: string): string {
  if (
    typeof ref !== "string" ||
    ref.length === 0 ||
    ref.length > MAX_REF_LENGTH ||
    !REF_PATTERN.test(ref)
  ) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Invalid ref format (pattern: [A-Za-z0-9._/-]+(?:[~^][0-9]{0,6})*, length 1–${String(MAX_REF_LENGTH)}): ${String(ref)}`,
    );
  }
  if (ref.startsWith("-")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '-' (including '--'; it could be read as a command-line option): ${ref}`,
    );
  }
  if (ref.startsWith(".")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '.': ${ref}`,
    );
  }
  if (ref.startsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not start with '/': ${ref}`,
    );
  }
  if (ref.includes("..")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '..': ${ref}`,
    );
  }
  if (ref.includes("@{")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '@{': ${ref}`,
    );
  }
  if (ref.includes("//")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not contain '//': ${ref}`,
    );
  }
  const suffixStart = ref.search(/[~^]/);
  const baseRef = suffixStart >= 0 ? ref.slice(0, suffixStart) : ref;
  if (baseRef.endsWith("/")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not end with '/': ${ref}`,
    );
  }
  if (baseRef.endsWith(".lock")) {
    throw new GraphRepositoryError(
      "compare/invalid-ref",
      `Ref must not end with '.lock': ${ref}`,
    );
  }
  return ref;
}
