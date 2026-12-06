import { describe, expect, it } from "vitest";

import {
  MAX_QUALIFIED_NAME_CHARS,
  discoverContractsFromTexts,
  type ContractCandidate,
} from "@causoryn/contracts";

import { skipOverlongNames } from "../src/tools/verify/contract-identity.js";
import { openApi } from "./support/verify-contracts-fixture.js";

/**
 * The size boundary of the contracts read from spec text. Pure function: no file system, no git. Names are
 * never rewritten here; they are neutralised where the report prints them (see the verification core tests).
 */

function contractsOf(text: string): readonly ContractCandidate[] {
  return discoverContractsFromTexts("default", [{ relativePath: "specs/x.yaml", text }]).contracts;
}

describe("skipOverlongNames", () => {
  it("a clean spec is returned untouched (same objects)", () => {
    const contracts = contractsOf(openApi());
    const bounded = skipOverlongNames(contracts);
    expect(bounded.skippedIds).toEqual([]);
    expect(bounded.contracts).toHaveLength(contracts.length);
    bounded.contracts.forEach((contract, index) => expect(contract).toBe(contracts[index]));
  });

  it("control characters in a name are left as written: the contract is the same object, not a sanitised copy", () => {
    const contracts = contractsOf(openApi().replace("operationId: createOrder", 'operationId: "create\\u0007\\u2028Order"'));
    const raw = contracts.find((contract) => contract.qualifiedName.includes("create"));
    expect(raw).toBeDefined();
    const kept = skipOverlongNames(contracts).contracts.find((contract) => contract.contractId === raw?.contractId);
    expect(kept).toBe(raw);
    expect(/[\p{Cc}]/u.test(kept?.qualifiedName ?? "")).toBe(true);
  });

  it("two contracts whose names differ only in a control character stay two contracts with two ids", () => {
    const text = openApi()
      .replace("operationId: createOrder", 'operationId: "same\\u0001name"')
      .replace("operationId: getOrder", 'operationId: "same\\u0002name"');
    const kept = skipOverlongNames(contractsOf(text)).contracts.filter((contract) => contract.qualifiedName.startsWith("same"));
    expect(kept).toHaveLength(2);
    expect(new Set(kept.map((contract) => contract.contractId)).size).toBe(2);
    expect(new Set(kept.map((contract) => contract.qualifiedName)).size).toBe(2);
  });

  it("a name over the identity limit is skipped and counted (never clipped); one at the limit is kept", () => {
    const atLimit = "n".repeat(MAX_QUALIFIED_NAME_CHARS);
    const over = "n".repeat(MAX_QUALIFIED_NAME_CHARS + 1);
    const keptSpec = contractsOf(openApi().replace("operationId: createOrder", `operationId: ${atLimit}`));
    expect(skipOverlongNames(keptSpec).skippedIds).toEqual([]);
    const overSpec = contractsOf(openApi().replace("operationId: createOrder", `operationId: ${over}`));
    const bounded = skipOverlongNames(overSpec);
    expect(bounded.skippedIds).toHaveLength(1);
    expect(bounded.contracts).toHaveLength(overSpec.length - 1);
    expect(bounded.contracts.some((contract) => contract.qualifiedName.length > MAX_QUALIFIED_NAME_CHARS)).toBe(false);
  });
});
