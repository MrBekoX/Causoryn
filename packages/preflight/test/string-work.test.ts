import { describe, expect, it } from "vitest";

import { measureStringWork } from "./string-work.js";

/** The work meter replaces wall-clock assertions, so it must tell linear from quadratic scans. */

function linearCount(text: string): number {
  let count = 0;
  for (let at = text.indexOf("x"); at !== -1; at = text.indexOf("x", at + 1)) count += 1;
  return count;
}

/** Deliberately quadratic: re-scans from the start for every occurrence. */
function quadraticCount(text: string): number {
  let count = 0;
  let found = 0;
  for (let at = text.indexOf("x"); at !== -1; at = text.indexOf("x", found)) {
    count += 1;
    found = at + 1;
    // Mistake under test: the scan restarts from the previous match plus one, but the slice
    // copies the whole remaining text every time.
    text.slice(found);
  }
  return count;
}

describe("measureStringWork", () => {
  const text = "ab".repeat(20_000) + "x".repeat(20_000);

  it("keeps a linear scan within a small constant factor of the input", () => {
    const { value, work } = measureStringWork(() => linearCount(text));
    expect(value).toBe(20_000);
    expect(work).toBeLessThan(10 * text.length);
  });

  it("makes a quadratic scan stand out by orders of magnitude", () => {
    const { value, work } = measureStringWork(() => quadraticCount(text));
    expect(value).toBe(20_000);
    expect(work).toBeGreaterThan(100 * text.length);
  });

  it("restores String.prototype even when the measured code throws", () => {
    const before = [String.prototype.indexOf, String.prototype.slice, String.prototype.charCodeAt];
    expect(() =>
      measureStringWork(() => {
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect([String.prototype.indexOf, String.prototype.slice, String.prototype.charCodeAt]).toEqual(before);
  });
});
