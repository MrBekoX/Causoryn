import { describe, expect, it } from "vitest";

import { hasContractLayer } from "../src/tools/shared/contract-layer.js";

/**
 * The one check that says whether a snapshot was built with the contract layer. It reads the analyzer
 * fingerprint only: the LAST `derive=` segment, split on `+`, tokens matched with /^contracts\d+$/.
 * Verify and preflight use this same function, so they cannot disagree about "no contract index".
 */

describe("hasContractLayer(fingerprint)", () => {
  it.each([
    ["fp4|derive=contracts1+modules1", true],
    ["fp4|ts@1.0.0|derive=contracts2+modules1", true],
    ["fp4|derive=contracts12", true],
    ["fp4|derive=modules1+contracts3", true],
    ["fp4|derive=contracts1|derive=modules1+contracts2", true],
  ])("%s has the layer", (fingerprint, expected) => {
    expect(hasContractLayer(fingerprint)).toBe(expected);
  });

  it.each([
    ["no derive segment", "fp3|ts@1.0.0"],
    ["only modules", "fp4|derive=modules1"],
    ["empty derive", "fp4|derive="],
    ["empty string", ""],
    ["contractsX", "fp4|derive=contractsX+modules1"],
    ["contractsx1", "fp4|derive=contractsx1+modules1"],
    ["xcontracts1", "fp4|derive=xcontracts1+modules1"],
    ["bare contracts", "fp4|derive=contracts+modules1"],
    ["contracts with a suffix", "fp4|derive=contracts1x+modules1"],
    ["token outside a derive segment", "fp4|derive=modules1|contracts1"],
    ["token only as the whole fingerprint", "contracts1"],
    [
      "duplicated derive segment where the last has no contracts token",
      "fp4|derive=contracts1|derive=modules1",
    ],
  ])("%s has no layer", (_label, fingerprint) => {
    expect(hasContractLayer(fingerprint)).toBe(false);
  });
});
