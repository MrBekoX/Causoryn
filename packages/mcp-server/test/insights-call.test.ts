import type { SnapshotGraph } from "@causoryn/domain";
import type { SnapshotRead } from "@causoryn/domain/ports";
import { describe, expect, it } from "vitest";

import { finishInsightsEnvelope, type InsightsCallBase } from "../src/tools/shared/insights-call.js";

/**
 * Both insights tools wrap their data through the same helper, so the status and
 * warning rules of their envelopes cannot drift apart.
 */

function callOn(state: "ready" | "partial", stale: boolean): InsightsCallBase<{ readonly mode: string }> {
  const snapshot = {
    meta: { id: "snapshot-1", state },
    nodes: [],
    edges: [],
  } as unknown as SnapshotGraph;
  const read = { snapshot, stale } as unknown as SnapshotRead;
  return {
    deps: {} as InsightsCallBase<unknown>["deps"],
    requestId: "request-1",
    workspaceId: "workspace-1",
    root: "root",
    read,
    input: { mode: "x" },
  };
}

describe("finishInsightsEnvelope", () => {
  it("is ok on a ready, fresh snapshot and carries the snapshot id and the tool's own warnings", () => {
    const envelope = finishInsightsEnvelope(callOn("ready", false), { mode: "x" }, ["own warning"]);
    expect(envelope.status).toBe("ok");
    expect(envelope.snapshotId).toBe("snapshot-1");
    expect(envelope.warnings).toEqual(["own warning"]);
    expect(envelope.data).toEqual({ mode: "x" });
  });

  it("puts the stale and partial-snapshot warnings before the tool's own, and is partial", () => {
    const envelope = finishInsightsEnvelope(callOn("partial", true), null, ["own warning"]);
    expect(envelope.status).toBe("partial");
    expect(envelope.warnings).toHaveLength(3);
    expect(envelope.warnings[0]).toMatch(/stale/i);
    expect(envelope.warnings[1]).toMatch(/partial/i);
    expect(envelope.warnings[2]).toBe("own warning");
  });

  it("forces partial when the tool left part of its input unread, even on a ready snapshot", () => {
    expect(finishInsightsEnvelope(callOn("ready", false), null, [], true).status).toBe("partial");
    expect(finishInsightsEnvelope(callOn("ready", false), null, [], false).status).toBe("ok");
  });
});
