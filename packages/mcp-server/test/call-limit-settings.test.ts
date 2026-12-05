import { describe, expect, it } from "vitest";

import { CALL_LIMIT_MAXIMA, DEFAULT_CALL_LIMITS } from "../src/call-limiter.js";
import {
  McpCliUsageError,
  parseMcpCliArgs,
  resolveMcpServerSettings,
} from "../src/runtime-cli.js";

/**
 * Gate 12 / gate 5 settings: the call limits and the opt-in live watcher are
 * configurable through flags and environment variables with the documented
 * precedence (flag > environment > default) and are validated at startup.
 */

function settingsOf(argv: readonly string[], env: Record<string, string> = {}) {
  return resolveMcpServerSettings(parseMcpCliArgs(argv), env, {});
}

describe("call limit settings", () => {
  it("defaults to the documented safe limits", () => {
    expect(settingsOf([]).callLimits).toEqual(DEFAULT_CALL_LIMITS);
    expect(settingsOf(["--root", "x"]).callLimits).toEqual(DEFAULT_CALL_LIMITS);
  });

  it("reads each environment variable", () => {
    expect(
      settingsOf([], {
        CAUSORYN_MAX_CONCURRENT_CALLS: "3",
        CAUSORYN_MAX_QUEUED_CALLS: "5",
        CAUSORYN_QUEUE_WAIT_MS: "2500",
        CAUSORYN_CALL_BUDGET_MS: "90000",
      }).callLimits,
    ).toEqual({ maxConcurrent: 3, maxQueued: 5, queueWaitMs: 2_500, callBudgetMs: 90_000 });
  });

  it("lets flags win over the environment, per setting", () => {
    const settings = settingsOf(
      ["--max-concurrent-calls", "2", "--call-budget-ms=45000"],
      { CAUSORYN_MAX_CONCURRENT_CALLS: "9", CAUSORYN_CALL_BUDGET_MS: "1000", CAUSORYN_MAX_QUEUED_CALLS: "7" },
    );
    expect(settings.callLimits).toEqual({
      ...DEFAULT_CALL_LIMITS,
      maxConcurrent: 2,
      callBudgetMs: 45_000,
      maxQueued: 7,
    });
  });

  it("allows an empty queue (maxQueued 0) but no other zero", () => {
    expect(settingsOf(["--max-queued-calls", "0"]).callLimits.maxQueued).toBe(0);
    for (const flag of ["--max-concurrent-calls", "--queue-wait-ms", "--call-budget-ms"]) {
      expect(() => settingsOf([flag, "0"]), `${flag} 0`).toThrow(McpCliUsageError);
    }
  });

  it.each([
    ["--max-concurrent-calls", String(CALL_LIMIT_MAXIMA.maxConcurrent + 1)],
    ["--max-queued-calls", String(CALL_LIMIT_MAXIMA.maxQueued + 1)],
    ["--queue-wait-ms", String(CALL_LIMIT_MAXIMA.queueWaitMs + 1)],
    ["--call-budget-ms", String(CALL_LIMIT_MAXIMA.callBudgetMs + 1)],
    ["--max-concurrent-calls", "abc"],
    ["--max-concurrent-calls", "1.5"],
    ["--max-concurrent-calls", "-2"],
    ["--call-budget-ms", "1e3"],
  ])("rejects %s %s with a message naming the flag", (flag, value) => {
    expect(() => settingsOf([flag, value])).toThrow(McpCliUsageError);
    expect(() => settingsOf([flag, value])).toThrow(flag);
  });

  it("rejects invalid environment values naming the variable", () => {
    expect(() => settingsOf([], { CAUSORYN_MAX_CONCURRENT_CALLS: "0" })).toThrow(
      /CAUSORYN_MAX_CONCURRENT_CALLS/,
    );
    expect(() => settingsOf([], { CAUSORYN_CALL_BUDGET_MS: "soon" })).toThrow(/CAUSORYN_CALL_BUDGET_MS/);
  });

  it("validates a value that a flag overrides, so a typo never hides", () => {
    expect(() =>
      settingsOf(["--max-concurrent-calls", "2"], { CAUSORYN_MAX_CONCURRENT_CALLS: "zero" }),
    ).toThrow(/CAUSORYN_MAX_CONCURRENT_CALLS/);
  });

  it("requires a value for the value flags", () => {
    expect(() => parseMcpCliArgs(["--max-concurrent-calls"])).toThrow(McpCliUsageError);
    expect(() => parseMcpCliArgs(["--queue-wait-ms", "--root", "x"])).toThrow(McpCliUsageError);
  });
});

describe("live watch settings", () => {
  it("is off by default", () => {
    expect(settingsOf([]).liveWatch).toBe(false);
  });

  it("is switched on by --watch or CAUSORYN_WATCH and off by --no-watch", () => {
    expect(settingsOf(["--watch"]).liveWatch).toBe(true);
    expect(settingsOf([], { CAUSORYN_WATCH: "1" }).liveWatch).toBe(true);
    expect(settingsOf([], { CAUSORYN_WATCH: "true" }).liveWatch).toBe(true);
    expect(settingsOf([], { CAUSORYN_WATCH: "0" }).liveWatch).toBe(false);
    expect(settingsOf(["--no-watch"], { CAUSORYN_WATCH: "1" }).liveWatch).toBe(false);
    expect(settingsOf(["--watch"], { CAUSORYN_WATCH: "0" }).liveWatch).toBe(true);
  });

  it("rejects contradictory flags and unknown environment values", () => {
    expect(() => parseMcpCliArgs(["--watch", "--no-watch"])).toThrow(/--watch.*--no-watch|--no-watch.*--watch/);
    expect(() => parseMcpCliArgs(["--watch=yes"])).toThrow(McpCliUsageError);
    expect(() => settingsOf([], { CAUSORYN_WATCH: "maybe" })).toThrow(/CAUSORYN_WATCH/);
  });
});
