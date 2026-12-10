/**
 * A name that only an import on demand would bind, read after the work budget was spent, is an open name: the scan of the imports was cut, so the binding is not known (JLS 6.4.1,
 * 7.5.2: an import on demand binds a name that no single import, no member type and no type of the package binds). It never falls through to a type of another package that happens to
 * share the simple name (here a class of the unnamed package, whose qualified name is the simple name), and it is not a resolution that looks definite: `open` is the answer, the same one
 * that a cut walk of the enclosing classes gives (`tree-sitter-worker-budget-edges.test.ts`).
 */
import { describe, expect, it } from "vitest";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const FILES = [
  { path: "Foo.java", content: "class Foo { void m() {} }\n" },
  { path: "w/Foo.java", content: "package w;\npublic class Foo { public void m() {} }\n" },
  { path: "p/B.java", content: "package p;\nimport w.*;\nclass B extends Foo { void r() { m(); } }\n" },
];

describe("Java: a type name read after the budget was spent", () => {
  it("the full run binds the class of the import on demand", async () => {
    const { response } = await measureWork("java", FILES);
    expect(response.edges.filter((edge) => edge.kind === "INHERITS").map((edge) => `${edge.to.qualifiedName} ${edge.resolution}`)).toEqual(["w.Foo verified"]);
  });

  it("no cut run points the supertype at the class of the unnamed package, whatever step the budget ends at", async () => {
    for (const limit of [0, 1, 2, 3, 5, 8, 12, 20]) {
      const { response } = await measureWork("java", FILES, limit);
      for (const edge of response.edges.filter((entry) => entry.kind === "INHERITS")) {
        // A cut run says what it does not know: the edge reaches the class of the import on demand, or a name outside the request; never the class of the unnamed package.
        expect(["w.Foo", "Foo"].includes(edge.to.qualifiedName), `limit ${String(limit)}`).toBe(true);
        if (edge.to.qualifiedName === "Foo") expect(edge.to.kind, `limit ${String(limit)}`).toBe("UnknownExternal");
      }
    }
  });
});
