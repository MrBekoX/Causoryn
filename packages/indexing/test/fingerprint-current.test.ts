import { describe, expect, it } from "vitest";

import { isFingerprintCurrent } from "../src/fingerprint.js";

const BASE = "fp4|ts-adapter@0.1.0|roslyn-worker@0.1.0|refpack=a@1@net8.0|refsrc=dotnet|opts=0123456789abcdef";

describe("isFingerprintCurrent", () => {
  it("accepts an identical fingerprint", () => {
    expect(isFingerprintCurrent(BASE, BASE)).toBe(true);
  });

  it("ignores segments that only the workers can know at run time", () => {
    const degraded =
      "fp4|ts-adapter@0.1.0|roslyn-worker@0.1.0|refpack=unavailable|refsrc=worker-unavailable|opts=0123456789abcdef";
    expect(isFingerprintCurrent(degraded, BASE)).toBe(true);
    expect(
      isFingerprintCurrent(
        "fp4|ts-adapter@0.1.0|python-worker@1.0.0|pystate=ready|pyopts=aaaaaaaaaaaaaaaa|go-worker@1.0.0|gostate=ready|goopts=bbbbbbbbbbbbbbbb|rust-worker@1.0.0|ruststate=ready|rustopts=cccccccccccccccc",
        "fp4|ts-adapter@0.1.0|python-worker@1.0.0|pystate=worker-unavailable|pyopts=aaaaaaaaaaaaaaaa|go-worker@1.0.0|gostate=worker-unavailable|goopts=bbbbbbbbbbbbbbbb|rust-worker@1.0.0|ruststate=sync-run-degraded|rustopts=cccccccccccccccc",
      ),
    ).toBe(true);
  });

  it("rejects another schema version", () => {
    expect(isFingerprintCurrent(BASE.replace("fp4|", "fp3|"), BASE)).toBe(false);
  });

  it("rejects another analyzer version", () => {
    expect(isFingerprintCurrent(BASE.replace("roslyn-worker@0.1.0", "roslyn-worker@0.0.9"), BASE)).toBe(
      false,
    );
  });

  it("rejects other worker settings", () => {
    expect(isFingerprintCurrent(BASE.replace("opts=0123456789abcdef", "opts=ffffffffffffffff"), BASE)).toBe(
      false,
    );
  });

  it("rejects a different language set", () => {
    expect(isFingerprintCurrent("fp4|ts-adapter@0.1.0", BASE)).toBe(false);
  });
});
