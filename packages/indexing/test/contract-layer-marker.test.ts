import { describe, expect, it } from "vitest";

import { hasContractLayer } from "../src/index.js";
import { DERIVED_LAYER_TOKENS, buildAnalyzerFingerprint, derivedLayersSegment } from "../src/fingerprint.js";

/**
 * The one reader of the contract layer marker. The writer (`derivedLayersSegment`) and the reader
 * (`hasContractLayer`) live next to each other and are pinned together here, so a renamed or
 * re-versioned token cannot leave a tool reading a marker nobody writes. Preflight and verify use
 * this same function, so they cannot disagree about "this snapshot has no contract index".
 *
 * Rule: only the LAST `derive=` segment counts, it is split on `+`, and a token must match
 * /^contracts[0-9]+$/.
 */

describe("hasContractLayer(fingerprint) reads what the indexer writes", () => {
  it("is true for a fingerprint built with the real derived-layers segment", () => {
    expect(hasContractLayer(`fp4|ts-adapter@0.1.0|${derivedLayersSegment()}`)).toBe(true);
    expect(hasContractLayer(buildAnalyzerFingerprint({ typescript: null, csharp: null }))).toBe(true);
    expect(
      hasContractLayer(buildAnalyzerFingerprint({ typescript: { analyzerId: "ts-adapter", version: "0.1.0" }, csharp: null })),
    ).toBe(true);
    expect(DERIVED_LAYER_TOKENS.some((token) => /^contracts[0-9]+$/u.test(token))).toBe(true);
  });

  it("is false for a fingerprint whose derived layers do not include the contract layer", () => {
    expect(hasContractLayer(`fp4|ts-adapter@0.1.0|${derivedLayersSegment(["modules1"])}`)).toBe(false);
    expect(hasContractLayer(`fp4|${derivedLayersSegment(["modules1"])}`)).toBe(false);
  });
});

describe("hasContractLayer(fingerprint) token rule", () => {
  it.each([
    ["fp4|derive=contracts1+modules1", true],
    ["fp4|ts-adapter@0.1.0|derive=contracts2+modules1", true],
    ["fp4|derive=contracts12", true],
    ["fp4|derive=modules1+contracts3", true],
    ["fp4|derive=contracts1|derive=modules1+contracts2", true],
    ["fp4|derive=modules1|derive=contracts12+modules1", true],
  ])("%s has the layer", (fingerprint, expected) => {
    expect(hasContractLayer(fingerprint)).toBe(expected);
  });

  it.each([
    ["no derive segment", "fp3|ts@1.0.0"],
    ["a manual fingerprint", "fp-faz-d-manual"],
    ["only modules", "fp4|ts-adapter@0.1.0|derive=modules1"],
    ["empty derive", "fp4|derive="],
    ["empty string", ""],
    ["contractsX", "fp4|derive=contractsX+modules1"],
    ["contractsx1", "fp4|derive=contractsx1+modules1"],
    ["xcontracts1", "fp4|derive=xcontracts1+modules1"],
    ["bare contracts", "fp4|derive=contracts+modules1"],
    ["contracts with a suffix", "fp4|derive=contracts1x+modules1"],
    ["token outside a derive segment", "fp4|derive=modules1|contracts1"],
    ["token before the derive segment", "fp4|contracts2|derive=modules1"],
    ["token only as the whole fingerprint", "contracts1"],
    [
      "duplicated derive segment where the last has no contracts token",
      "fp4|derive=contracts1|derive=modules1",
    ],
  ])("%s has no layer", (_label, fingerprint) => {
    expect(hasContractLayer(fingerprint)).toBe(false);
  });
});
