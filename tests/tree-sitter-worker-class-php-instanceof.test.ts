/**
 * The `instanceof` answer behind a PHP `Name::m()` call to a non-static method (PHP 8: the call needs a `$this` that is an instance of the named class, `ZEND_INIT_STATIC_METHOD_CALL`;
 * UPGRADING 8.0, "Calling non-static methods statically"). The answer for a pair of types is kept and paid from the work budget once, so it is asked for every caller that needs it:
 * - the class of the code (`$this` is an object of the class, or of a subclass of it): `thisIs` with the class of the method;
 * - the anonymous class (`$this` is an object of the supertypes it names): `thisIs` with those bases;
 * - the subtype question (the named class extends the class of the code, so the object that runs it may be a named one): `instanceOf(named, scope)`.
 * The same pair asked from different methods and in a different order gives the same answer, and a request whose budget is cut never claims more than the full run.
 */
import { describe, expect, it } from "vitest";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const callsFrom = (response: BuiltResponse, caller: string): string[] =>
  response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === caller).map((edge) => `${edge.to.qualifiedName} ${edge.resolution}`).sort();

const SOURCE = (order: "forward" | "backward"): string => {
  const first = ["P::inst2();", "A::inst();", "B::inst3();"];
  const second = order === "forward" ? first : [...first].reverse();
  return lines(
    "<?php",
    "interface I0 {}",
    "class P { public function inst2() {} }",
    "class A { public function inst() {} }",
    "class B extends S { public function inst3() {} }",
    "class S extends P implements I0 {",
    `  public function g() { ${first.join(" ")} }`,
    `  public function h() { ${second.join(" ")} }`,
    "  public function viaAnonymous() { return new class extends P { public function k() { P::inst2(); A::inst(); } }; }",
    "}",
  );
};

describe("PHP: Name::m() to a non-static method asks instanceof for the pair of types, whoever asks", () => {
  for (const order of ["forward", "backward"] as const) {
    it(`the class of the code (${order} order in the second method)`, async () => {
      const { response } = await measureWork("php", [{ path: "a.php", content: SOURCE(order) }]);
      // S extends P: an object of S is a P, so P::inst2() is allowed. S is no A: A::inst() throws, so it binds no declaration. B extends S: the object that runs S::g() may be a B, which is not proven.
      const expected = ["A::inst unresolved", "B.inst3 heuristic", "P.inst2 verified"];
      expect(callsFrom(response, "S.g")).toEqual(expected);
      expect(callsFrom(response, "S.h")).toEqual(expected);
    });
  }

  it("the anonymous class: its $this is an object of the supertype it names", async () => {
    const { response } = await measureWork("php", [{ path: "a.php", content: SOURCE("forward") }]);
    // The body of the anonymous class runs with a `$this` that is an object of P: P::inst2() is allowed, A::inst() throws.
    expect(callsFrom(response, "S.viaAnonymous")).toEqual(["A::inst unresolved", "P.inst2 verified"]);
  });

  it("a budget that is cut at any step never makes the answer stronger than the full run", async () => {
    const full = await measureWork("php", [{ path: "a.php", content: SOURCE("forward") }]);
    const strong = (response: BuiltResponse): Set<string> => new Set(response.edges.filter((edge) => edge.kind === "CALLS" && edge.resolution === "verified").map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`));
    const allowed = strong(full.response);
    for (const limit of [0, 1, 2, 4, 8, 16, 32, 64, 128]) {
      const cut = await measureWork("php", [{ path: "a.php", content: SOURCE("forward") }], limit);
      for (const edge of strong(cut.response)) expect(allowed.has(edge), `limit ${String(limit)}: ${edge}`).toBe(true);
    }
  });
});
