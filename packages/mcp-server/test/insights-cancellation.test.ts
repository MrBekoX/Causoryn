import type { GitReader } from "@causoryn/domain/ports";
import { createGitReader } from "@causoryn/workspace/git";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CallCancelledError, runWithCallScope } from "../src/call-scope.js";
import { gitInsightsTool, type GitInsightsToolInput } from "../src/tools/git-insights/index.js";
import { insightsTool, type InsightsToolInput } from "../src/tools/insights/index.js";
import {
  commitHistory,
  connectWorkspace,
  createInsightsWorkspace,
  type Connected,
  type InsightsWorkspace,
} from "./insights-fixture.js";

/**
 * WP2 call scope: the insights handlers stop at their phase boundaries when the call
 * was cancelled or ran out of budget. The git runner ignores the signal, so the
 * boundaries are: before the first git process, between the git processes, and before
 * the pure computation that follows a git read. Nothing is ever written.
 */

function spyReader(onCall: () => void = () => undefined): { readonly reader: GitReader; readonly calls: string[][] } {
  const inner = createGitReader();
  const calls: string[][] = [];
  const reader: GitReader = {
    readGitTree: inner.readGitTree.bind(inner),
    readGitBlob: async (...args) => {
      calls.push(["readGitBlob", String(args[2])]);
      const out = await inner.readGitBlob(...args);
      onCall();
      return out;
    },
    ...(inner.resolveGitCommitRef === undefined
      ? {}
      : {
          resolveGitCommitRef: async (...args) => {
            calls.push(["resolveGitCommitRef", String(args[1])]);
            const out = await (inner.resolveGitCommitRef as NonNullable<GitReader["resolveGitCommitRef"]>)(...args);
            onCall();
            return out;
          },
        }),
    runGit: async (...args) => {
      calls.push([...args[1]]);
      const out = await (inner.runGit as NonNullable<GitReader["runGit"]>)(...args);
      onCall();
      return out;
    },
  };
  return { reader, calls };
}

describe("insights handlers honour the call scope", { timeout: 120_000 }, () => {
  let workspace: InsightsWorkspace;
  let conn: Connected;

  beforeAll(async () => {
    workspace = createInsightsWorkspace();
    commitHistory(workspace);
    conn = await connectWorkspace(workspace.root);
  }, 120_000);

  afterAll(async () => {
    await conn.close();
    workspace.dispose();
  });

  const GIT_CALLS: readonly GitInsightsToolInput[] = [{ mode: "churn" }, { mode: "coupling" }, { mode: "ownership" }];

  const GRAPH_CALLS: readonly InsightsToolInput[] = [
    { mode: "dead_code" },
    { mode: "dependencies" },
    { mode: "rename_preview", symbol: "x", newName: "y" },
    { mode: "delete_preview", symbol: "x" },
  ];

  it.each(GRAPH_CALLS)("causoryn_insights %j rejects with CallCancelledError under an aborted call", async (args) => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      runWithCallScope(controller.signal, () => insightsTool(conn.context, "req-1", args)),
    ).rejects.toBeInstanceOf(CallCancelledError);
  });

  it.each(GIT_CALLS)(
    "causoryn_git_insights %j starts no git process under an already aborted call",
    async (args) => {
      const controller = new AbortController();
      controller.abort();
      const { reader, calls } = spyReader();
      await expect(
        runWithCallScope(controller.signal, () => gitInsightsTool(conn.context, "req-2", args, { gitReader: reader })),
      ).rejects.toBeInstanceOf(CallCancelledError);
      expect(calls).toEqual([]);
    },
  );

  it.each(GIT_CALLS)(
    "causoryn_git_insights %j answers no envelope when the call is cancelled while git was reading",
    async (args) => {
      const controller = new AbortController();
      const { reader, calls } = spyReader(() => controller.abort());
      // The git runner cannot be interrupted, so the read completes; the handler then
      // sees the cancelled call at the boundary before the computation and stops there.
      await expect(
        runWithCallScope(controller.signal, () => gitInsightsTool(conn.context, "req-3", args, { gitReader: reader })),
      ).rejects.toBeInstanceOf(CallCancelledError);
      expect(calls.length).toBeGreaterThan(0);
    },
  );

  it("a call that is not cancelled is unaffected by the scope", async () => {
    const controller = new AbortController();
    const envelope = await runWithCallScope(controller.signal, () =>
      insightsTool(conn.context, "req-4", { mode: "dead_code" }),
    );
    expect(envelope.error).toBeNull();
    expect(workspace.git(["status", "--porcelain", "--untracked-files=all"]).trim()).toBe("");
  });
});
