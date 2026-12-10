import { describe, expect, it } from "vitest";
import { DEFAULT_REQUEST_TIMEOUT_MS, requestDeadlineMs, requestTimeoutMs, resolveRequestTimeoutMs } from "../src/index.js";

const MIB = 1024 * 1024;

describe("requestTimeoutMs", () => {
  it("never goes below the 30 second floor (an empty request)", () => {
    expect(requestTimeoutMs(0)).toBe(30_000);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
  });

  it("keeps the floor for a small request and adds about 15 s to 16 s for 1 MB of source", () => {
    expect(requestTimeoutMs(1_000)).toBe(30_000);
    expect(requestTimeoutMs(500_000)).toBe(30_000);
    expect(requestTimeoutMs(1_000_000)).toBe(35_259);
    expect(requestTimeoutMs(MIB)).toBe(36_000);
  });

  it("grows with the source size: 20 s plus the bytes at 64 KiB per second (64 MiB -> 1,044 s)", () => {
    expect(requestTimeoutMs(64 * MIB)).toBe(1_044_000);
    expect(requestTimeoutMs(40 * MIB)).toBe(20_000 + 40 * 16 * 1000);
  });

  it("rounds a fraction of a millisecond up and is monotonic", () => {
    const sizes = [0, 1, 1_000, 655_360, 655_361, 10_000_000, 64_000_000];
    let previous = 0;
    for (const size of sizes) {
      const value = requestTimeoutMs(size);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
    // 655,360 bytes = 10 x 64 KiB -> exactly 30 s; one more byte rounds up to 30,001 ms.
    expect(requestTimeoutMs(655_360)).toBe(30_000);
    expect(requestTimeoutMs(655_361)).toBe(30_001);
  });

  it("treats a negative or non-finite size as an empty request", () => {
    expect(requestTimeoutMs(-5)).toBe(30_000);
    expect(requestTimeoutMs(Number.NaN)).toBe(30_000);
    expect(requestTimeoutMs(Number.POSITIVE_INFINITY)).toBe(30_000);
  });
});

describe("requestDeadlineMs", () => {
  it("leaves the larger of 5 s and 20 % of the request time for serializing and sending the response", () => {
    expect(requestDeadlineMs(30_000)).toBe(24_000);
    expect(requestDeadlineMs(36_000)).toBe(28_800);
    expect(requestDeadlineMs(100_000)).toBe(80_000);
    expect(requestDeadlineMs(1_044_000)).toBe(835_200);
  });

  it("uses the 5 s reserve while it is the larger one", () => {
    expect(requestDeadlineMs(25_000)).toBe(20_000);
    expect(requestDeadlineMs(12_000)).toBe(7_000);
  });

  it("never gives the worker less than half of a short request time", () => {
    expect(requestDeadlineMs(10_000)).toBe(5_000);
    expect(requestDeadlineMs(8_000)).toBe(4_000);
    expect(requestDeadlineMs(700)).toBe(350);
    expect(requestDeadlineMs(1)).toBe(1);
  });

  it("stays inside the range the worker accepts and is monotonic", () => {
    expect(requestDeadlineMs(Number.MAX_SAFE_INTEGER)).toBe(3_600_000);
    let previous = 0;
    for (const timeout of [1, 2, 700, 8_000, 10_000, 12_000, 30_000, 36_000, 1_044_000, 20_000_000]) {
      const value = requestDeadlineMs(timeout);
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(3_600_000);
      expect(value).toBeLessThan(Math.max(timeout, 2));
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });

  it("falls back to the request time floor for a size that is not a positive number", () => {
    expect(requestDeadlineMs(Number.NaN)).toBe(24_000);
    expect(requestDeadlineMs(-1)).toBe(24_000);
  });

  it("leaves the response at least the reserve once the request time is long enough", () => {
    for (const timeout of [30_000, 60_000, 200_000, 1_044_000]) {
      expect(timeout - requestDeadlineMs(timeout)).toBeGreaterThanOrEqual(5_000);
      expect(timeout - requestDeadlineMs(timeout)).toBeGreaterThanOrEqual(timeout * 0.2 - 1);
    }
  });
});

describe("resolveRequestTimeoutMs", () => {
  it("scales with the request when no timeout or the port default is given, and honours any other explicit value", () => {
    expect(resolveRequestTimeoutMs(undefined, 64 * MIB)).toBe(1_044_000);
    expect(resolveRequestTimeoutMs(DEFAULT_REQUEST_TIMEOUT_MS, 64 * MIB)).toBe(1_044_000);
    expect(resolveRequestTimeoutMs(700, 64 * MIB)).toBe(700);
    expect(resolveRequestTimeoutMs(120_000, 0)).toBe(120_000);
  });
});
