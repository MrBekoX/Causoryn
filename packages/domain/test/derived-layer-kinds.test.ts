import { describe, expect, it } from "vitest";

import {
  DERIVED_LAYER_NODE_KINDS,
  NODE_KINDS,
  isDerivedLayerNode,
  isNameResolvableNode,
} from "../src/index.js";

describe("derived layer node kinds", () => {
  it("are exactly Package and Module, and both are real node kinds", () => {
    expect([...DERIVED_LAYER_NODE_KINDS].sort()).toEqual(["Module", "Package"]);
    for (const kind of DERIVED_LAYER_NODE_KINDS) expect(NODE_KINDS).toContain(kind);
  });

  it("are never name-resolvable; every other kind is", () => {
    for (const kind of NODE_KINDS) {
      const layer = kind === "Package" || kind === "Module";
      expect(isDerivedLayerNode({ kind })).toBe(layer);
      expect(isNameResolvableNode({ kind })).toBe(!layer);
    }
  });
});

describe("one definition of a derived layer node: a layer kind and no source location", () => {
  const location = { relativePath: "src/orders/index.ts", startLine: 1, endLine: 4, sourceHash: "h" };

  it("a Package or Module that carries a location is an ordinary, name-resolvable node", () => {
    for (const kind of ["Package", "Module"]) {
      expect(isDerivedLayerNode({ kind, location })).toBe(false);
      expect(isNameResolvableNode({ kind, location })).toBe(true);
      expect(isDerivedLayerNode({ kind })).toBe(true);
    }
  });

  it("a location never makes another kind a layer node", () => {
    expect(isDerivedLayerNode({ kind: "File", location })).toBe(false);
    expect(isDerivedLayerNode({ kind: "File" })).toBe(false);
  });
});
