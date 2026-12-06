import { describe, expect, it } from "vitest";
import { DEFAULT_REQUEST_TIMEOUT_MS, requestTimeoutMs, resolveRequestTimeoutMs } from "../src/index.js";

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

describe("resolveRequestTimeoutMs", () => {
  it("scales with the request when no timeout or the port default is given, and honours any other explicit value", () => {
    expect(resolveRequestTimeoutMs(undefined, 64 * MIB)).toBe(1_044_000);
    expect(resolveRequestTimeoutMs(DEFAULT_REQUEST_TIMEOUT_MS, 64 * MIB)).toBe(1_044_000);
    expect(resolveRequestTimeoutMs(700, 64 * MIB)).toBe(700);
    expect(resolveRequestTimeoutMs(120_000, 0)).toBe(120_000);
  });
});
