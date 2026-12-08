/**
 * Which concrete classes run a test that an abstract class, an interface or a concrete class declares. A framework runs an inherited test method once for each concrete class that inherits it;
 * a class that overrides the method does not inherit it:
 *  - JUnit Jupiter discovers the methods of a class with the overridden ones left out (`ReflectionUtils.findMethods`), and an override that carries no test annotation is no test, so a test
 *    that every concrete subclass overrides is not run (table row JU-INH-05);
 *  - TestNG finds the `@Test` of an overridden method through the override, so an override without an annotation of its own still runs the test, and an override that carries its own `@Test`
 *    replaces it (a `@Test(enabled = false)` switches it off).
 * Methods are the same method when their parameter types are the same (`signatureRelation`: the erased classes, which is how both frameworks match them); a pair that may be one method makes the
 * answer unsure. The answer is a set of runners and a set of classes that may or may not run the test.
 */
import type { OutlineFile, SymbolDecl, TestDecl } from "../types.js";
import type { ConcreteSubtypes } from "./concrete-subtypes.js";
import type { Hierarchy } from "./hierarchy.js";
import { signatureRelation } from "./overloads.js";
import { TESTNG_PACKAGE, resolveAnnotation } from "./test-annotations.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** The concrete classes that run an inherited test. */
export interface Runners {
  /** The classes that run the test: the declaring class when it is concrete, and each concrete subtype that inherits the method. */
  readonly runners: readonly SymbolEntry[];
  /** The concrete subtypes that may or may not inherit the method (a method of the same name whose parameter types cannot be compared, or an annotation that may be the one that replaces it). */
  readonly maybe: readonly SymbolEntry[];
  /**
   * The runners that run the test through an override that has no test annotation of its own (TestNG finds the annotation of the overridden method): `@Ignore` of such a class does
   * not reach the test the way it reaches an inherited one, so whether the test runs there is not decided by it.
   */
  readonly overridden: readonly SymbolEntry[];
}

/** Most concrete subtypes of one class that are looked at (the number `ConcreteSubtypes.below` stops at). */
const MAX_SUBTYPES = 256;

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

export class TestInheritance {
  private readonly closures = new Map<string, ReadonlyMap<string, SymbolEntry> | undefined>();
  private readonly methods = new Map<OutlineFile, Map<string, SymbolDecl[]>>();
  private readonly known = new Map<string, Runners | undefined>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly subtypes: ConcreteSubtypes,
  ) {}

  /** The methods a type declares under a name, with the type that declares them. */
  private declared(entry: SymbolEntry, name: string): SymbolDecl[] {
    let table = this.methods.get(entry.file);
    if (table === undefined) {
      table = new Map();
      for (const symbol of entry.file.symbols) {
        if (symbol.kind !== "Method" || symbol.parent === undefined || symbol.isConstructor === true) continue;
        const key = `${symbol.parent}\u0000${symbol.name}`;
        const list = table.get(key);
        if (list === undefined) table.set(key, [symbol]);
        else list.push(symbol);
      }
      this.methods.set(entry.file, table);
    }
    return table.get(`${entry.symbol.qualifiedName}\u0000${name}`) ?? [];
  }

  /** The type `start` and every type of the request above it, by key; `undefined` when the work budget ran out. */
  private closureOf(start: SymbolEntry): ReadonlyMap<string, SymbolEntry> | undefined {
    const key = entryKey(start);
    if (this.closures.has(key)) return this.closures.get(key);
    const found = new Map<string, SymbolEntry>();
    const stack = [start];
    let spent = false;
    while (stack.length > 0) {
      const entry = stack.pop() as SymbolEntry;
      const at = entryKey(entry);
      if (found.has(at)) continue;
      if (!this.index.budget.charge()) {
        spent = true;
        break;
      }
      found.set(at, entry);
      stack.push(...this.hierarchy.supertypesOf(entry).inset);
    }
    const closure = spent ? undefined : found;
    this.closures.set(key, closure);
    return closure;
  }

  /** The method symbol that declares `test`: the one of its name whose lines are the test's; `undefined` when it cannot be told from the other overloads. */
  private methodOf(file: OutlineFile, test: TestDecl): SymbolDecl | undefined {
    const named = file.symbols.filter((symbol) => symbol.kind === "Method" && symbol.qualifiedName === test.qualifiedName && symbol.isConstructor !== true);
    if (named.length === 1) return named[0];
    const same = named.filter((symbol) => symbol.span.startLine === test.span.startLine);
    return same.length === 1 ? same[0] : undefined;
  }

  /** Whether the override `method` replaces the test of the framework `framework`: `yes`, `no` (the test is inherited through it), or `maybe`. */
  private replaces(framework: string, method: SymbolEntry): "yes" | "no" | "maybe" {
    if (framework === "junit5") return "yes";
    if (framework !== "testng") return "maybe";
    let answer: "no" | "maybe" = "no";
    for (const annotation of method.symbol.annotations ?? []) {
      if (lastSegment(annotation.name) !== "Test") continue;
      const target = resolveAnnotation(this.index, method, annotation.name, method.file.imports);
      if (target.kind === "external" && target.names.length === 1 && target.proven && target.names[0] === `${TESTNG_PACKAGE}.Test`) return "yes";
      if (target.kind === "declared" || target.names.includes(`${TESTNG_PACKAGE}.Test`)) answer = "maybe";
    }
    return answer;
  }

  /**
   * The runners of the test `test` that the class `owner` declares in `file`, or `undefined` when the answer cannot be given from the symbols (the method is not found, or the framework has no
   * method to compare: a Kotest spec).
   */
  of(file: OutlineFile, test: TestDecl, owner: SymbolEntry): Runners | undefined {
    const at = `${file.path}\u0000${test.qualifiedName}\u0000${String(test.span.startLine)}`;
    if (this.known.has(at)) return this.known.get(at);
    const answer = this.compute(file, test, owner);
    this.known.set(at, answer);
    return answer;
  }

  private compute(file: OutlineFile, test: TestDecl, owner: SymbolEntry): Runners | undefined {
    if (test.framework === "kotest") return undefined;
    const method = this.methodOf(file, test);
    if (method === undefined) return undefined;
    const self: SymbolEntry = { symbol: method, file };
    const concrete = owner.symbol.kind === "Class" && owner.symbol.abstractType !== true && owner.symbol.annotationType !== true;
    const candidates = this.subtypes.below(owner);
    const runners: SymbolEntry[] = concrete ? [owner] : [];
    const maybe: SymbolEntry[] = [];
    const overridden: SymbolEntry[] = [];
    // A subtype list that was cut is not every subtype: the owner's own run is the only certain one.
    const cut = candidates.length >= MAX_SUBTYPES;
    for (const candidate of candidates) {
      const state = this.inherits(self, test.framework, owner, candidate);
      if (state === "yes" || state === "overridden") runners.push(candidate);
      if (state === "overridden") overridden.push(candidate);
      else if (state === "maybe") maybe.push(candidate);
    }
    if (cut) maybe.push(owner);
    return { runners, maybe, overridden };
  }

  /** Whether the concrete class `candidate` inherits the method `self` that `owner` declares: no type between them (inclusive of the candidate) overrides it. */
  private inherits(self: SymbolEntry, framework: string, owner: SymbolEntry, candidate: SymbolEntry): "yes" | "overridden" | "no" | "maybe" {
    const closure = this.closureOf(candidate);
    if (closure === undefined) return "maybe";
    const ownerKey = entryKey(owner);
    let answer: "yes" | "overridden" | "maybe" = "yes";
    for (const type of closure.values()) {
      if (entryKey(type) === ownerKey) continue;
      const above = this.closureOf(type);
      if (above === undefined) return "maybe";
      // A type that is not below the owner (another branch of the hierarchy) does not declare an override of the owner's method.
      if (!above.has(ownerKey)) continue;
      for (const symbol of this.declared(type, self.symbol.name)) {
        // A method that takes another number of arguments is an overload, not an override.
        if (symbol === self.symbol || symbol.isStatic === true || (symbol.arity !== undefined && self.symbol.arity !== undefined && symbol.arity !== self.symbol.arity)) continue;
        const relation = signatureRelation(this.index, self, { symbol, file: type.file });
        if (relation === "different") continue;
        // A method of the package that the owner declares is overridden only from the same package (JLS 8.4.8.1).
        const reachable = self.symbol.access !== "package" || this.index.namespaceOf(type) === this.index.namespaceOf(owner);
        if (relation === "maybe" || !reachable) {
          answer = "maybe";
          continue;
        }
        const replaced = this.replaces(framework, { symbol, file: type.file });
        if (replaced === "yes") return "no";
        if (replaced === "maybe") answer = "maybe";
        else if (answer === "yes") answer = "overridden";
      }
    }
    return answer;
  }
}
