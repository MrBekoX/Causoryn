import { describe, expect, it } from "vitest";

import { toolCallBudgetMs } from "../src/call-budgets.js";
import { CALL_LIMIT_MAXIMA, CallLimiter, DEFAULT_CALL_LIMITS } from "../src/call-limiter.js";
import { CausorynToolError } from "../src/errors.js";
import { DEFAULT_HISTORY_RESOURCE_LIMITS, HISTORY_CALL_BUDGET_MARGIN_MS } from "../src/history-commit-analysis.js";

/**
 * Per-tool wall-clock budgets (C3): the default call budget must not pre-empt
 * the history tools' own longer partial-result budgets nor the writers that do
 * not observe cancellation.
 */

const NO_ENV: NodeJS.ProcessEnv = {};

describe("toolCallBudgetMs", () => {
  it("leaves graph-reading tools on the plain call budget", () => {
    for (const name of ["causoryn_find_symbols", "causoryn_trace", "causoryn_verify_change", "causoryn_status"]) {
      expect(toolCallBudgetMs(name, DEFAULT_CALL_LIMITS, NO_ENV), name).toBeUndefined();
    }
  });

  it("gives the history tools request deadline + slot wait + margin when that exceeds the call budget", () => {
    const expected =
      DEFAULT_HISTORY_RESOURCE_LIMITS.maxRequestMs +
      DEFAULT_HISTORY_RESOURCE_LIMITS.busyWaitMs +
      HISTORY_CALL_BUDGET_MARGIN_MS;
    for (const name of ["causoryn_compare_architecture", "causoryn_architecture_timeline"]) {
      expect(toolCallBudgetMs(name, DEFAULT_CALL_LIMITS, NO_ENV), name).toBe(expected);
      expect(expected).toBeGreaterThan(DEFAULT_CALL_LIMITS.callBudgetMs);
    }
  });

  it("adds the configured first-index wait (CAUSORYN_INDEX_WAIT_MS) to the history budget (L2)", () => {
    // The call first waits up to the index wait, then the history request clock starts: the call
    // budget must cover both or it expires before the history deadline.
    const indexWaitMs = 90_000;
    const expected =
      DEFAULT_HISTORY_RESOURCE_LIMITS.maxRequestMs +
      DEFAULT_HISTORY_RESOURCE_LIMITS.busyWaitMs +
      indexWaitMs +
      HISTORY_CALL_BUDGET_MARGIN_MS;
    for (const name of ["causoryn_compare_architecture", "causoryn_architecture_timeline"]) {
      expect(toolCallBudgetMs(name, DEFAULT_CALL_LIMITS, NO_ENV, indexWaitMs), name).toBe(expected);
    }
    // No index wait configured (0): the earlier formula.
    expect(toolCallBudgetMs("causoryn_architecture_timeline", DEFAULT_CALL_LIMITS, NO_ENV, 0)).toBe(
      expected - indexWaitMs,
    );
  });

  it("follows CAUSORYN_HISTORY_MAX_REQUEST_MS and never goes below an operator's larger call budget", () => {
    const env = { CAUSORYN_HISTORY_MAX_REQUEST_MS: "600000", CAUSORYN_HISTORY_BUSY_WAIT_MS: "0" };
    expect(toolCallBudgetMs("causoryn_architecture_timeline", DEFAULT_CALL_LIMITS, env)).toBe(
      600_000 + HISTORY_CALL_BUDGET_MARGIN_MS,
    );
    const generous = { ...DEFAULT_CALL_LIMITS, callBudgetMs: 3_000_000 };
    expect(toolCallBudgetMs("causoryn_architecture_timeline", generous, NO_ENV)).toBe(3_000_000);
  });

  it("gives the writers that do not observe cancellation the hard maximum", () => {
    for (const name of ["causoryn_wiki_build", "causoryn_export_documentation"]) {
      expect(toolCallBudgetMs(name, DEFAULT_CALL_LIMITS, NO_ENV), name).toBe(CALL_LIMIT_MAXIMA.callBudgetMs);
    }
  });
});

describe("CallLimiter per-call budget", () => {
  it("budgetMs replaces callBudgetMs for one call: a longer one outlives the default, a shorter one stops sooner", async () => {
    const limiter = new CallLimiter({ ...DEFAULT_CALL_LIMITS, callBudgetMs: 40 });
    const controller = new AbortController();

    // A 120 ms job under a 40 ms default budget is stopped ...
    const stopped = limiter.run(controller.signal, async (signal) => {
      await new Promise((resolve) => setTimeout(resolve, 120));
      return signal.aborted ? "aborted" : "finished";
    });
    await expect(stopped).rejects.toBeInstanceOf(CausorynToolError);

    // ... the same job under its own 2 s budget finishes.
    const finished = await limiter.run(
      controller.signal,
      async (signal) => {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return signal.aborted ? "aborted" : "finished";
      },
      { budgetMs: 2_000 },
    );
    expect(finished).toBe("finished");
  });

  it("names the budget that applied in its LIMIT_EXCEEDED message", async () => {
    const limiter = new CallLimiter({ ...DEFAULT_CALL_LIMITS, callBudgetMs: 5_000 });
    const error = await limiter
      .run(new AbortController().signal, () => new Promise<never>(() => undefined), { budgetMs: 30 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CausorynToolError);
    expect((error as CausorynToolError).message).toContain("30 ms");
    expect((error as CausorynToolError).guidance?.retryable).toBe(false);
  });
});
