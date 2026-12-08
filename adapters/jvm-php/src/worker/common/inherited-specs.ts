/**
 * The tests that a Kotest spec registers are run for every concrete spec that extends it: a spec declared in a base class (`abstract class Base : FunSpec() { init { test("a") { } } }`) runs
 * once for each concrete subclass, under the name of that subclass, and a concrete spec that is extended runs for itself and for each class below it. The copy of a test lives in the file of
 * the class that runs it, and keeps the evidence of the original; a class that declares a test of the same name itself keeps its own.
 */
import type { TestDecl } from "../types.js";
import type { ConcreteSubtypes } from "./concrete-subtypes.js";
import type { DerivedTest } from "./derived-tests.js";
import type { SymbolIndex } from "./symbols.js";

/** The copies of the Kotest tests of the request for the concrete classes below the class that registers them. */
export function inheritedSpecTests(index: SymbolIndex, subtypes: ConcreteSubtypes): DerivedTest[] {
  if (index.settings.language === "php") return [];
  const out: DerivedTest[] = [];
  // One linear pass finds the tests that are written in a class others inherit; the work that grows with them (the classes below, the copies) is charged.
  const inheritable = (test: TestDecl): boolean => test.framework === "kotest" && test.parent !== undefined && test.requiresBase !== undefined;
  if (!index.files.some((file) => file.tests.some(inheritable))) return out;
  const declared = new Set<string>();
  for (const file of index.files) for (const test of file.tests) declared.add(`${file.path}\u0000${test.qualifiedName}`);
  for (const file of index.files) {
    for (const test of file.tests) {
      if (!inheritable(test) || test.parent === undefined || test.requiresBase === undefined) continue;
      const owner = index.entryOf(file.path, test.parent);
      if (owner === undefined || !index.budget.charge()) continue;
      for (const below of subtypes.below(owner)) {
        const qualified = `${below.symbol.qualifiedName}.${test.name}`;
        const key = `${below.file.path}\u0000${qualified}`;
        if (declared.has(key)) continue;
        declared.add(key);
        const { abstractOwner, ...rest } = test;
        void abstractOwner;
        const copy: TestDecl = {
          ...rest,
          qualifiedName: qualified,
          parent: below.symbol.qualifiedName,
          span: below.file === file ? test.span : below.symbol.span,
          requiresBase: { owner: below.symbol.qualifiedName, baseNames: test.requiresBase.baseNames },
        };
        out.push({ file: below.file, test: copy });
      }
    }
  }
  return out;
}
