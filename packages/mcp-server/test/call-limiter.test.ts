import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CallCancelledError } from "../src/call-scope.js";
import { CallLimiter, DEFAULT_CALL_LIMITS, type CallLimits } from "../src/call-limiter.js";
import { CausorynToolError } from "../src/errors.js";

/**
 * Gate 12 — the server-wide call limiter. Every test drives the limiter with
 * deferred promises and fake timers: no real waiting, no sleeps as
 * synchronisation.
 */

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const LIMITS: CallLimits = { maxConcurrent: 2, maxQueued: 2, queueWaitMs: 1_000, callBudgetMs: 5_000 };

/** Flushes pending microtasks deterministically (no timers involved). */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    await Promise.resolve();
  }
}

/** Captures the outcome of a promise without leaving it unhandled. */
function track<T>(promise: Promise<T>): { state: "pending" | "ok" | "error"; value?: T; error?: unknown } {
  const box: { state: "pending" | "ok" | "error"; value?: T; error?: unknown } = { state: "pending" };
  promise.then(
    (value) => {
      box.state = "ok";
      box.value = value;
    },
    (error: unknown) => {
      box.state = "error";
      box.error = error;
    },
  );
  return box;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CallLimiter admission", () => {
  it("runs up to maxConcurrent calls and starts queued calls FIFO as slots free", async () => {
    const limiter = new CallLimiter(LIMITS);
    const started: string[] = [];
    const gates = new Map<string, Deferred<string>>();
    const call = (name: string): ReturnType<typeof track<string>> => {
      const gate = deferred<string>();
      gates.set(name, gate);
      return track(
        limiter.run(new AbortController().signal, async () => {
          started.push(name);
          return gate.promise;
        }),
      );
    };
    const a = call("a");
    const b = call("b");
    const c = call("c");
    const d = call("d");
    await settle();
    expect(started).toEqual(["a", "b"]);
    expect(limiter.snapshot()).toEqual({ running: 2, queued: 2 });

    gates.get("a")?.resolve("A");
    await settle();
    expect(started).toEqual(["a", "b", "c"]);
    gates.get("b")?.resolve("B");
    await settle();
    expect(started).toEqual(["a", "b", "c", "d"]);
    gates.get("c")?.resolve("C");
    gates.get("d")?.resolve("D");
    await settle();
    expect([a.value, b.value, c.value, d.value]).toEqual(["A", "B", "C", "D"]);
    expect(limiter.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it("fails fast with a retryable LIMIT_EXCEEDED when the queue is full", async () => {
    const limiter = new CallLimiter(LIMITS);
    const hold = deferred<void>();
    const running = [1, 2].map(() => track(limiter.run(new AbortController().signal, () => hold.promise)));
    const queued = [3, 4].map(() => track(limiter.run(new AbortController().signal, () => hold.promise)));
    const refused = track(limiter.run(new AbortController().signal, () => hold.promise));
    await settle();
    expect(refused.state).toBe("error");
    const error = refused.error as CausorynToolError;
    expect(error).toBeInstanceOf(CausorynToolError);
    expect(error.code).toBe("LIMIT_EXCEEDED");
    expect(error.guidance?.retryable).toBe(true);
    expect(error.guidance?.userAction).toContain("CAUSORYN_MAX_CONCURRENT_CALLS");
    expect(error.message).toContain("2 tool call(s) running");
    expect(error.message).toContain("2 queued");
    hold.resolve();
    await settle();
    expect([...running, ...queued].every((entry) => entry.state === "ok")).toBe(true);
  });

  it("times a waiting call out after queueWaitMs, frees its queue place and never starts it", async () => {
    const limiter = new CallLimiter(LIMITS);
    const hold = deferred<void>();
    for (let i = 0; i < 2; i += 1) void limiter.run(new AbortController().signal, () => hold.promise);
    const started = vi.fn();
    const waiter = track(
      limiter.run(new AbortController().signal, async () => {
        started();
      }),
    );
    await settle();
    expect(limiter.snapshot()).toEqual({ running: 2, queued: 1 });
    await vi.advanceTimersByTimeAsync(LIMITS.queueWaitMs);
    expect(waiter.state).toBe("error");
    const error = waiter.error as CausorynToolError;
    expect(error.code).toBe("LIMIT_EXCEEDED");
    expect(error.guidance?.retryable).toBe(true);
    expect(error.message).toContain(String(LIMITS.queueWaitMs));
    expect(limiter.snapshot()).toEqual({ running: 2, queued: 0 });
    hold.resolve();
    await settle();
    expect(started).not.toHaveBeenCalled();
  });

  it("rejects an already aborted signal without calling the work", async () => {
    const limiter = new CallLimiter(LIMITS);
    const controller = new AbortController();
    controller.abort();
    const work = vi.fn();
    await expect(limiter.run(controller.signal, work)).rejects.toBeInstanceOf(CallCancelledError);
    expect(work).not.toHaveBeenCalled();
    expect(limiter.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it("removes a queued call that is cancelled, without starting it", async () => {
    const limiter = new CallLimiter(LIMITS);
    const hold = deferred<void>();
    for (let i = 0; i < 2; i += 1) void limiter.run(new AbortController().signal, () => hold.promise);
    const controller = new AbortController();
    const work = vi.fn();
    const waiter = track(limiter.run(controller.signal, work));
    await settle();
    expect(limiter.snapshot().queued).toBe(1);
    controller.abort();
    await settle();
    expect(waiter.state).toBe("error");
    expect(waiter.error).toBeInstanceOf(CallCancelledError);
    expect(limiter.snapshot()).toEqual({ running: 2, queued: 0 });
    hold.resolve();
    await settle();
    expect(work).not.toHaveBeenCalled();
  });
});

describe("CallLimiter cancellation and budget of a running call", () => {
  it("hands the work an aborted signal on cancel, answers at once and frees the slot only when the work settles", async () => {
    const limiter = new CallLimiter({ ...LIMITS, maxConcurrent: 1, maxQueued: 1 });
    const controller = new AbortController();
    const workGate = deferred<string>();
    let seen: AbortSignal | undefined;
    const first = track(
      limiter.run(controller.signal, async (signal) => {
        seen = signal;
        return workGate.promise;
      }),
    );
    const nextStarted = vi.fn();
    const second = track(
      limiter.run(new AbortController().signal, async () => {
        nextStarted();
        return "second";
      }),
    );
    await settle();
    expect(seen?.aborted).toBe(false);
    controller.abort();
    await settle();
    expect(seen?.aborted).toBe(true);
    expect(first.state).toBe("error");
    expect(first.error).toBeInstanceOf(CallCancelledError);
    // The work ignored the signal and is still running: the slot is not handed out yet.
    expect(nextStarted).not.toHaveBeenCalled();
    workGate.resolve("late");
    await settle();
    expect(nextStarted).toHaveBeenCalledTimes(1);
    expect(second.value).toBe("second");
    expect(limiter.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it("gives the slot back after the grace period when cancelled work never settles, and logs once", async () => {
    const logger = vi.fn();
    const limiter = new CallLimiter(
      { maxConcurrent: 1, maxQueued: 1, queueWaitMs: 60_000, callBudgetMs: 60_000 },
      { logger },
    );
    const controller = new AbortController();
    void track(limiter.run(controller.signal, () => new Promise<never>(() => undefined)));
    const nextStarted = vi.fn();
    const second = track(
      limiter.run(new AbortController().signal, async () => {
        nextStarted();
        return "second";
      }),
    );
    await settle();
    controller.abort();
    await settle();
    expect(nextStarted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(nextStarted).toHaveBeenCalledTimes(1);
    expect(second.value).toBe("second");
    expect(logger).toHaveBeenCalledTimes(1);
  });

  it("stops a call that exceeds callBudgetMs with a non-retryable LIMIT_EXCEEDED and aborts its signal", async () => {
    const limiter = new CallLimiter(LIMITS);
    const workGate = deferred<string>();
    let seen: AbortSignal | undefined;
    const call = track(
      limiter.run(new AbortController().signal, async (signal) => {
        seen = signal;
        return workGate.promise;
      }),
    );
    await settle();
    await vi.advanceTimersByTimeAsync(LIMITS.callBudgetMs - 1);
    expect(call.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    expect(call.state).toBe("error");
    const error = call.error as CausorynToolError;
    expect(error.code).toBe("LIMIT_EXCEEDED");
    expect(error.guidance?.retryable).toBe(false);
    expect(error.guidance?.userAction).toContain("CAUSORYN_CALL_BUDGET_MS");
    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBe(error);
    workGate.resolve("late");
    await settle();
    expect(limiter.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it("releases the slot exactly once when a cancel races the work settling", async () => {
    const limiter = new CallLimiter({ ...LIMITS, maxConcurrent: 1, maxQueued: 0 });
    const controller = new AbortController();
    const workGate = deferred<string>();
    const call = track(limiter.run(controller.signal, () => workGate.promise));
    await settle();
    workGate.resolve("done");
    controller.abort();
    await settle();
    expect(call.state === "ok" || call.state === "error").toBe(true);
    expect(limiter.snapshot()).toEqual({ running: 0, queued: 0 });
    // The slot is usable again and the counter did not go negative.
    const again = track(limiter.run(new AbortController().signal, async () => "again"));
    await settle();
    const refused = track(limiter.run(new AbortController().signal, () => new Promise<never>(() => undefined)));
    await settle();
    expect(again.value).toBe("again");
    expect(refused.state).toBe("pending");
    expect(limiter.snapshot().running).toBe(1);
  });
});

describe("CallLimiter bypass and burst", () => {
  it("lets bypass calls (status tools) run while the server is saturated, still under the budget", async () => {
    const limiter = new CallLimiter({ ...LIMITS, maxConcurrent: 1, maxQueued: 0 });
    const hold = deferred<void>();
    const holder = track(limiter.run(new AbortController().signal, () => hold.promise));
    const bypass = track(
      limiter.run(new AbortController().signal, async () => "status", { bypassQueue: true }),
    );
    await settle();
    expect(bypass.value).toBe("status");
    expect(limiter.snapshot()).toEqual({ running: 1, queued: 0 });
    const stuck = track(
      limiter.run(new AbortController().signal, () => new Promise<never>(() => undefined), { bypassQueue: true }),
    );
    await vi.advanceTimersByTimeAsync(LIMITS.callBudgetMs);
    expect(stuck.state).toBe("error");
    expect((stuck.error as CausorynToolError).code).toBe("LIMIT_EXCEEDED");
    // The slot holder is bounded by the same budget; its slot was not taken by the bypass call.
    expect(holder.state).toBe("error");
    hold.resolve();
    await settle();
  });

  it("settles every call of a 100-call burst exactly once with bounded running and queued counts", async () => {
    const limits: CallLimits = { maxConcurrent: 3, maxQueued: 10, queueWaitMs: 60_000, callBudgetMs: 60_000 };
    const limiter = new CallLimiter(limits);
    const gate = deferred<void>();
    let peakRunning = 0;
    let running = 0;
    const outcomes = Array.from({ length: 100 }, () =>
      track(
        limiter.run(new AbortController().signal, async () => {
          running += 1;
          peakRunning = Math.max(peakRunning, running);
          await gate.promise;
          running -= 1;
        }),
      ),
    );
    await settle();
    expect(limiter.snapshot()).toEqual({ running: 3, queued: 10 });
    expect(outcomes.filter((o) => o.state === "error")).toHaveLength(87);
    gate.resolve();
    await settle();
    await settle();
    expect(outcomes.filter((o) => o.state === "ok")).toHaveLength(13);
    expect(outcomes.filter((o) => o.state === "pending")).toHaveLength(0);
    expect(peakRunning).toBe(3);
    expect(limiter.snapshot()).toEqual({ running: 0, queued: 0 });
  });
});

describe("CallLimiter timers (L4)", () => {
  it("none of its timers keeps the process alive: queue wait, budget and grace timers are unref'd", async () => {
    // A stuck cancelled call must not delay the exit after stdin EOF by its 5 s grace period or
    // its (up to one hour) budget: every timer the limiter creates is unref'd.
    const created: Array<{ hasRef: () => boolean }> = [];
    const fakeSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((...args: Parameters<typeof setTimeout>) => {
      const timer = fakeSetTimeout(...args);
      created.push(timer as unknown as { hasRef: () => boolean });
      return timer;
    }) as typeof setTimeout);
    try {
      const limiter = new CallLimiter({ maxConcurrent: 1, maxQueued: 2, queueWaitMs: 1_000, callBudgetMs: 5_000 });
      const controller = new AbortController();
      const stuck = track(limiter.run(controller.signal, () => new Promise<never>(() => undefined)));
      const queued = track(limiter.run(new AbortController().signal, () => Promise.resolve("later")));
      await settle();
      controller.abort(); // answers at once; the stuck work never settles, so a grace timer starts
      await settle();
      expect(stuck.state).toBe("error");
      expect(queued.state).toBe("pending");

      // budget timer + queue-wait timer + grace timer
      expect(created.length).toBeGreaterThanOrEqual(3);
      for (const [index, timer] of created.entries()) expect(timer.hasRef(), `timer #${String(index)}`).toBe(false);

      // unref changes nothing else: the timers still fire (queue wait 1 s runs out before the
      // 5 s grace period frees the slot).
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queued.state).toBe("error");
      expect((queued.error as CausorynToolError).code).toBe("LIMIT_EXCEEDED");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("DEFAULT_CALL_LIMITS", () => {
  it("are positive integers with queueWait below the call budget", () => {
    for (const value of Object.values(DEFAULT_CALL_LIMITS)) {
      expect(Number.isInteger(value) && value > 0).toBe(true);
    }
    expect(DEFAULT_CALL_LIMITS.queueWaitMs).toBeLessThan(DEFAULT_CALL_LIMITS.callBudgetMs);
  });
});
