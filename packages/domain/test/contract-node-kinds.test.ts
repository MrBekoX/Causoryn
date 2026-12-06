import { describe, expect, it } from "vitest";

import { INDEXED_CONTRACT_NODE_KINDS, isContractNodeKind, preferCodeNodes } from "../src/index.js";

describe("contract node kinds (WP7b)", () => {
  it("names exactly the three kinds the contract index creates", () => {
    expect([...INDEXED_CONTRACT_NODE_KINDS]).toEqual(["ApiContract", "EventContract", "SchemaContract"]);
    expect(isContractNodeKind("ApiContract")).toBe(true);
    expect(isContractNodeKind("EventContract")).toBe(true);
    expect(isContractNodeKind("SchemaContract")).toBe(true);
    expect(isContractNodeKind("Function")).toBe(false);
    // ContractVersion is in the node catalogue but the index never creates one (see graph-kinds.ts).
    expect(isContractNodeKind("ContractVersion")).toBe(false);
  });

  it("preferCodeNodes drops contract nodes next to a code symbol of the same name", () => {
    const nodes = [
      { id: "a", kind: "ApiContract" },
      { id: "b", kind: "Function" },
      { id: "c", kind: "SchemaContract" },
    ];
    expect(preferCodeNodes(nodes).map((node) => node.id)).toEqual(["b"]);
  });

  it("preferCodeNodes keeps two code symbols (a real ambiguity) and contract-only names", () => {
    const code = [
      { id: "a", kind: "Function" },
      { id: "b", kind: "Class" },
      { id: "c", kind: "ApiContract" },
    ];
    expect(preferCodeNodes(code).map((node) => node.id)).toEqual(["a", "b"]);
    const contractsOnly = [
      { id: "x", kind: "ApiContract" },
      { id: "y", kind: "ApiContract" },
    ];
    expect(preferCodeNodes(contractsOnly).map((node) => node.id)).toEqual(["x", "y"]);
    expect(preferCodeNodes([])).toEqual([]);
  });

  it("ranks a contract node above an UnknownExternal placeholder of the same name (review R2-C3)", () => {
    expect(
      preferCodeNodes([
        { id: "ext", kind: "UnknownExternal" },
        { id: "api", kind: "ApiContract" },
      ]).map((node) => node.id),
    ).toEqual(["api"]);
    // The order of the input does not matter.
    expect(
      preferCodeNodes([
        { id: "api", kind: "EventContract" },
        { id: "ext", kind: "UnknownExternal" },
        { id: "other", kind: "SchemaContract" },
      ]).map((node) => node.id),
    ).toEqual(["api", "other"]);
  });

  it("keeps the placeholder next to a code symbol (callers decide what a placeholder is worth) and drops the contract", () => {
    expect(
      preferCodeNodes([
        { id: "ext", kind: "UnknownExternal" },
        { id: "fn", kind: "Function" },
        { id: "api", kind: "ApiContract" },
      ]).map((node) => node.id),
    ).toEqual(["ext", "fn"]);
    // Without any contract node the list is returned as it is.
    const plain = [
      { id: "ext", kind: "UnknownExternal" },
      { id: "fn", kind: "Function" },
    ];
    expect(preferCodeNodes(plain)).toEqual(plain);
  });

  it("returns a copy, never the caller's array", () => {
    const nodes = [{ id: "a", kind: "Function" }];
    expect(preferCodeNodes(nodes)).not.toBe(nodes);
  });
});
