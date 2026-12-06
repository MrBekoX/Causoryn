import os from "node:os";
import path from "node:path";

import type { GraphNode, SnapshotGraph } from "@causoryn/domain";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import { describe, expect, it } from "vitest";

import { CAUSORYN_TOOL_ERROR_CODES, CausorynToolError } from "../src/errors.js";
import { refactorTargetError } from "../src/tools/insights/target-errors.js";
import { insightsErrorToToolError, runInsightsAsync } from "../src/tools/shared/insights-errors.js";

/**
 * CD4: the insights add no error code. Library errors map to the existing codes with
 * fixed, path-free messages; the original text goes to the server log only.
 */

const ABSOLUTE = path.join(os.tmpdir(), "secret-repo");

interface Row {
  readonly code: string;
  readonly expected: (typeof CAUSORYN_TOOL_ERROR_CODES)[number];
}

/** Messages the libraries build from schema issues carry no path and are passed through (clipped). */
const PASS_THROUGH: ReadonlyArray<Row & { readonly message: string }> = [
  {
    code: "graph/insights-invalid-input",
    expected: "INVALID_ARGUMENT",
    message: "findDeadCode: invalid options (maxResults: Number must be less than or equal to 500)",
  },
  {
    code: "insights/invalid-options",
    expected: "INVALID_ARGUMENT",
    message: "Invalid churn options: minRevisions: Number must be greater than or equal to 1",
  },
  {
    code: "insights/invalid-input",
    expected: "INVALID_ARGUMENT",
    message: "gitReader must provide runGit for history insights",
  },
  {
    code: "graph/insights-snapshot-state",
    expected: "INDEX_NOT_READY",
    message: "dead-code analysis only runs on a ready or partial snapshot; snapshot state: building",
  },
];

const ROWS: readonly Row[] = [
  { code: "insights/git-output-too-large", expected: "LIMIT_EXCEEDED" },
  { code: "insights/git-log-failed", expected: "INVALID_REVISION" },
  { code: "insights/codeowners-rejected", expected: "POLICY_INVALID" },
  { code: "compare/git-unavailable", expected: "INVALID_REVISION" },
  { code: "compare/git-command-failed", expected: "INVALID_REVISION" },
  { code: "compare/ref-not-found", expected: "INVALID_REVISION" },
  { code: "compare/repository-refused", expected: "PATH_DENIED" },
  { code: "compare/git-command-not-allowed", expected: "INTERNAL_ERROR" },
  { code: "compare/git-unexpected-output", expected: "INVALID_REVISION" },
  { code: "compare/invalid-blob-path", expected: "PATH_DENIED" },
  { code: "compare/blob-too-large", expected: "POLICY_INVALID" },
  { code: "insights/something-new", expected: "INTERNAL_ERROR" },
];

/** What the git runner puts into the message of a process that was stopped (time limit or signal). */
const STOPPED_MESSAGE = `git log failed: the git process was stopped before it finished (it ran past its time limit or was ended by a signal) in ${ABSOLUTE}`;

describe("insightsErrorToToolError", () => {
  it.each(PASS_THROUGH)("$code passes its schema message through as $expected", ({ code, expected, message }) => {
    const mapped = insightsErrorToToolError({ code, message });
    expect(mapped.code).toBe(expected);
    expect(mapped.message).toBe(message);
  });

  it("clips a very long pass-through message", () => {
    const mapped = insightsErrorToToolError({ code: "insights/invalid-options", message: "x".repeat(5000) });
    expect(mapped.message.length).toBeLessThan(400);
  });

  it.each(ROWS)("$code becomes $expected with a path-free message", ({ code, expected }) => {
    const logged: string[] = [];
    const mapped = insightsErrorToToolError(
      { code, message: `failed in ${ABSOLUTE} (git said: fatal: not a git repository ${ABSOLUTE})` },
      (line) => logged.push(line),
    );
    expect(mapped).toBeInstanceOf(CausorynToolError);
    expect(mapped.code).toBe(expected);
    expect(mapped.message).not.toContain(ABSOLUTE);
    expect(mapped.message).not.toContain("secret-repo");
    expect(mapped.message).not.toContain("git said");
    expect(mapped.message.length).toBeGreaterThan(10);
    expect(mapped.message.length).toBeLessThan(400);
    if (expected === "INTERNAL_ERROR" || expected === "INVALID_REVISION" || expected === "PATH_DENIED") {
      // The original text is kept for the operator.
      expect(logged.join("\n")).toContain("secret-repo");
    }
  });

  // The git readers relabel a failed process as ref-not-found / blob-not-found, keeping its text.
  it.each(["insights/git-log-failed", "compare/git-command-failed", "compare/ref-not-found", "compare/blob-not-found"])(
    "%s of a git process that was stopped is LIMIT_EXCEEDED and says to lower maxCommits or maxAgeDays, not to pass another ref",
    (code) => {
      const logged: string[] = [];
      const mapped = insightsErrorToToolError({ code, message: STOPPED_MESSAGE }, (line) => logged.push(line));
      expect(mapped.code).toBe("LIMIT_EXCEEDED");
      expect(mapped.message).not.toContain("secret-repo");
      expect(mapped.message).toMatch(/stopped|time limit/i);
      expect(mapped.guidance?.userAction).toContain("maxCommits");
      expect(mapped.guidance?.userAction).toContain("maxAgeDays");
      expect(mapped.guidance?.userAction).not.toMatch(/pass a ref/i);
      expect(logged.join("\n")).toContain("secret-repo");
    },
  );

  it("a git failure that is not a stop stays INVALID_REVISION", () => {
    const mapped = insightsErrorToToolError({
      code: "compare/git-command-failed",
      message: "git log failed: fatal: bad object",
    });
    expect(mapped.code).toBe("INVALID_REVISION");
  });

  it("states that the analysed workspace root must be the repository root in every git failure guidance", () => {
    for (const code of [
      "compare/git-unavailable",
      "compare/git-command-failed",
      "compare/ref-not-found",
      "compare/git-unexpected-output",
      "insights/git-log-failed",
    ]) {
      const mapped = insightsErrorToToolError({ code, message: "x" });
      expect(mapped.code, code).toBe("INVALID_REVISION");
      expect(mapped.guidance?.userAction, code).toMatch(/workspace root must be the repository root/i);
    }
  });

  it("blames the CODEOWNERS file, not the caller's arguments, when it is a link, a directory or too large", () => {
    const refused = insightsErrorToToolError({
      code: "compare/invalid-blob-path",
      message: "Blob path is a symbolic link (links are not followed): CODEOWNERS",
    });
    expect(refused.code).toBe("PATH_DENIED");
    expect(refused.guidance?.userAction).toMatch(/CODEOWNERS must be a regular file inside the workspace/);
    expect(refused.guidance?.userAction).not.toMatch(/invalid input argument/i);

    const tooLarge = insightsErrorToToolError({ code: "insights/codeowners-rejected", message: "too large" });
    expect(tooLarge.code).toBe("POLICY_INVALID");
    expect(tooLarge.guidance?.userAction).toMatch(/CODEOWNERS/);
  });

  it("gives git failures their own guidance that names no tool of another profile", () => {
    for (const code of ["compare/git-unavailable", "compare/git-command-failed", "insights/git-log-failed"]) {
      const mapped = insightsErrorToToolError({ code, message: "x" });
      expect(mapped.guidance?.userAction).toMatch(/git/i);
      const named = mapped.guidance?.userAction.match(/causoryn_[a-z_]+/g) ?? [];
      expect(named).toEqual([]);
    }
  });

  it("keeps the git version advice of insights/git-log-failed and drops what git said", () => {
    const mapped = insightsErrorToToolError({
      code: "insights/git-log-failed",
      message: `git does not understand part of the history query. The history insights need git 2.24 or newer; upgrade git. (git said: unknown option in ${ABSOLUTE})`,
    });
    expect(mapped.message).toContain("git 2.24");
    expect(mapped.message).not.toContain("secret-repo");
  });

  it("runInsightsAsync maps library errors and lets everything else through", async () => {
    await expect(
      runInsightsAsync(
        () => undefined,
        () => Promise.reject(new GraphRepositoryError("insights/git-output-too-large", "too big")),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    const boom = new Error("plain");
    await expect(runInsightsAsync(() => undefined, () => Promise.reject(boom))).rejects.toBe(boom);
  });
});

function node(id: string, qualifiedName: string, relativePath: string): GraphNode {
  return {
    id,
    kind: "Function",
    qualifiedName,
    language: "typescript",
    attributes: {},
    location: { relativePath, startLine: 1, endLine: 2 },
  } as unknown as GraphNode;
}

describe("refactorTargetError", () => {
  const snapshot = {
    nodes: [node("n1", "dup", "src/a.ts"), node("n2", "dup", "src/b.ts")],
    edges: [],
  } as unknown as SnapshotGraph;

  it("is undefined for a resolved target and for the statuses that stay normal results", () => {
    for (const status of ["ok", "invalid-name", "unsupported-kind", "conflicting"] as const) {
      expect(refactorTargetError({ status, candidates: [], candidateCount: 0 }, snapshot, "dup")).toBeUndefined();
    }
  });

  it("maps an unresolved target to SYMBOL_NOT_FOUND", () => {
    const error = refactorTargetError(
      { status: "unresolved-target", candidates: [], candidateCount: 0 },
      snapshot,
      "nope",
    );
    expect(error?.code).toBe("SYMBOL_NOT_FOUND");
  });

  it("maps an ambiguous target to AMBIGUOUS_SYMBOL with described candidates", () => {
    const error = refactorTargetError(
      { status: "ambiguous-target", candidates: ["n1", "n2"], candidateCount: 2 },
      snapshot,
      "dup",
    );
    expect(error?.code).toBe("AMBIGUOUS_SYMBOL");
    const candidates = (error?.details as { candidates: ReadonlyArray<Record<string, unknown>> }).candidates;
    expect(candidates.map((candidate) => candidate["symbolId"])).toEqual(["n1", "n2"]);
    expect(candidates[0]).toMatchObject({ qualifiedName: "dup", kind: "Function", relativePath: "src/a.ts" });
  });

  it("states the real candidate count when the list was capped", () => {
    const error = refactorTargetError(
      { status: "ambiguous-target", candidates: ["n1"], candidateCount: 450 },
      snapshot,
      "dup",
    );
    expect(error?.message).toContain("450");
  });
});
