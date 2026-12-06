import { describe, expect, it } from "vitest";
import type { WorkerRunOutcome } from "@causoryn/sidecar-ipc";
import { runWithRestarts } from "../src/restart.js";

const PATHS = ["src/A.java", "src/Huge.java", "src/Z.java"];

function ok(response: unknown): WorkerRunOutcome {
  return { status: "ok", response, stderr: "", detail: "" };
}

function aborted(path: string): WorkerRunOutcome {
  return ok({ id: "r", status: "partial", abortedPath: path, nodes: [], edges: [] });
}

function ready(): WorkerRunOutcome {
  return ok({ id: "r", status: "ready", nodes: [], edges: [] });
}

describe("runWithRestarts", () => {
  it("returns the first outcome when nothing aborted, with one run", async () => {
    const seen: (readonly string[])[] = [];
    const result = await runWithRestarts({
      requestPaths: PATHS,
      runOnce: async (skip) => {
        seen.push(skip);
        return ready();
      },
    });
    expect(seen).toEqual([[]]);
    expect(result.restarts).toBe(0);
    expect(result.notes).toEqual([]);
    expect(result.outcome).toEqual(ready());
  });

  it("re-sends the whole request to a fresh run with the aborted path in skipPaths", async () => {
    const seen: (readonly string[])[] = [];
    const result = await runWithRestarts({
      requestPaths: PATHS,
      runOnce: async (skip) => {
        seen.push([...skip]);
        return skip.includes("src/Huge.java") ? ready() : aborted("src/Huge.java");
      },
    });
    expect(seen).toEqual([[], ["src/Huge.java"]]);
    expect(result.restarts).toBe(1);
    expect(result.skipped).toEqual(["src/Huge.java"]);
    expect(result.notes[0]).toContain("src/Huge.java");
    expect(result.outcome.status).toBe("ok");
  });

  it("restarts at most 3 times and then returns the partial outcome with a note", async () => {
    const seen: (readonly string[])[] = [];
    const result = await runWithRestarts({
      requestPaths: ["a", "b", "c", "d", "e"],
      runOnce: async (skip) => {
        seen.push([...skip]);
        const next = ["a", "b", "c", "d", "e"].find((p) => !skip.includes(p)) ?? "e";
        return aborted(next);
      },
    });
    expect(seen).toHaveLength(4);
    expect(seen[3]).toEqual(["a", "b", "c"]);
    expect(result.restarts).toBe(3);
    expect(result.notes.at(-1)).toContain("restart limit");
    expect((result.outcome.response as { abortedPath: string }).abortedPath).toBe("d");
  });

  it("does not loop on an aborted path that was already skipped or is not a request path", async () => {
    let runs = 0;
    const again = await runWithRestarts({
      requestPaths: PATHS,
      runOnce: async () => {
        runs += 1;
        return aborted("src/Huge.java");
      },
    });
    expect(runs).toBe(2);
    expect(again.notes.join("\n")).toContain("again after it was skipped");

    runs = 0;
    const foreign = await runWithRestarts({
      requestPaths: PATHS,
      runOnce: async () => {
        runs += 1;
        return aborted("not/in/request.java");
      },
    });
    expect(runs).toBe(1);
    expect(foreign.notes.join("\n")).toContain("not a path of the request");
  });

  it("keeps the previous partial outcome when a restart cannot run", async () => {
    let runs = 0;
    const result = await runWithRestarts({
      requestPaths: PATHS,
      runOnce: async () => {
        runs += 1;
        return runs === 1 ? aborted("src/Huge.java") : { status: "timeout", response: null, stderr: "", detail: "timed out" };
      },
    });
    expect(result.outcome).toEqual(aborted("src/Huge.java"));
    expect(result.notes.join("\n")).toContain("could not run");
    expect(result.notes.join("\n")).toContain("timed out");
  });

  it("ignores an abortedPath of a response that is not partial or not a string", async () => {
    let runs = 0;
    const result = await runWithRestarts({
      requestPaths: PATHS,
      runOnce: async () => {
        runs += 1;
        return ok({ id: "r", status: "ready", abortedPath: "src/Huge.java" });
      },
    });
    expect(runs).toBe(1);
    expect(result.restarts).toBe(0);
  });
});
