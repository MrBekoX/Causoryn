import { beforeEach, describe, expect, it, vi } from "vitest";

import { ContractDiscoveryError } from "@causoryn/contracts";

/**
 * `discoverOne` never throws. The discovery is replaced by a stub that raises every
 * kind of error a real run could (and some it should not); each must come out as the same fixed answer,
 * "this text is not a readable spec", with nothing of the error reaching the caller.
 */

const discover = vi.hoisted(() => vi.fn());

vi.mock("@causoryn/contracts", async (importOriginal) => {
  const original = await importOriginal<typeof import("@causoryn/contracts")>();
  return { ...original, discoverContractsFromTexts: discover };
});

const { discoverOne } = await import("../src/tools/verify/contract-spec-compare.js");

describe("discoverOne never throws", () => {
  beforeEach(() => {
    discover.mockReset();
  });

  it.each([
    ["a ContractDiscoveryError", () => new ContractDiscoveryError("contracts/limit-exceeded", "secret detail /etc/passwd")],
    ["a plain Error", () => new Error("boom with secret detail")],
    ["a TypeError (a bug in a reader)", () => new TypeError("Cannot read properties of undefined")],
    ["a RangeError (stack or size)", () => new RangeError("Maximum call stack size exceeded")],
    ["a thrown string", () => "just a string"],
    ["a thrown null", () => null],
  ])("%s gives undefined", (_label, make) => {
    discover.mockImplementation(() => {
      throw make();
    });
    expect(discoverOne("default", "specs/x.yaml", "openapi: 3.1.0\n")).toBeUndefined();
  });

  it("writes nothing to stdout or stderr for a failure (no error text leaves the function)", () => {
    const stdout = vi.spyOn(process.stdout, "write");
    const stderr = vi.spyOn(process.stderr, "write");
    discover.mockImplementation(() => {
      throw new Error("secret detail");
    });

    discoverOne("default", "specs/x.yaml", "openapi: 3.1.0\n");

    expect(stdout).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    stdout.mockRestore();
    stderr.mockRestore();
  });

  it("an unrecognised text (diagnostics, no contract) is undefined, not an empty contract list", () => {
    discover.mockReturnValue({ contracts: [], diagnostics: [{ code: "contracts/unsupported-spec" }] });
    expect(discoverOne("default", "specs/x.yaml", "hello")).toBeUndefined();
  });

  it("a readable spec with no contract and no diagnostic is an empty result, not undefined", () => {
    discover.mockReturnValue({ contracts: [], diagnostics: [] });
    expect(discoverOne("default", "specs/x.yaml", "openapi: 3.1.0\n")).toEqual({ contracts: [], diagnostics: [] });
  });

  it("returns the diagnostics of the discovery with the contracts (the engine reads the target ones)", () => {
    const contracts = [{ id: "c1" }];
    const diagnostics = [
      { relativePath: "db/001.sql", code: "contracts/sql-drop-column", message: "ALTER TABLE t DROP COLUMN a", line: 3 },
    ];
    discover.mockReturnValue({ contracts, diagnostics });
    expect(discoverOne("default", "db/001.sql", "CREATE TABLE t (a INT);")).toEqual({ contracts, diagnostics });
  });
});
