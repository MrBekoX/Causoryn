/**
 * Tests that no annotation on the method itself declares, found from the types of the request:
 *  - a method that carries a composed annotation (a request annotation type that is itself annotated with a test annotation, at most `MAX_META_DEPTH` levels deep): the framework runs it,
 *    and the evidence rests on a type that was followed, so the test is `heuristic`;
 *  - TestNG, a class that carries a class-level `@Test`: every public `void` method of the class that has no TestNG annotation of its own is a test, statics included (the test annotation
 *    of the class is `@Inherited`): `verified` for the class that carries it, `heuristic` for the methods of a subclass that does not. The nearest class-level `@Test` decides, and one that
 *    carries `enabled = false` makes no test of the plain methods of its class and of the classes below it.
 * Everything is computed from the symbols the readers recorded (`SymbolDecl.annotations` and the access and return flags) and the shared resolution of the names written in a file.
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import type { OutlineFile, RouteAnnotation, SymbolDecl, TestDecl } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import { TESTNG_PACKAGE, candidateTypeNames, discovers, testngMain, isDisabledTestng, isUncertainTestng, resolveAnnotation, testAnnotationNamed } from "./test-annotations.js";
import { bytecodeAccess } from "./jvm-names.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** A test together with the file that declares it. */
export interface DerivedTest {
  readonly file: OutlineFile;
  readonly test: TestDecl;
}

/** The annotation types of `org.testng.annotations` (`@Ignore` apart, which is not one that configures a method): a name that the wildcard import could give but that is not among them (`@Override`) is not TestNG's. */
const TESTNG_ANNOTATIONS: ReadonlySet<string> = new Set([
  "AfterClass", "AfterGroups", "AfterMethod", "AfterSuite", "AfterTest", "BeforeClass", "BeforeGroups", "BeforeMethod", "BeforeSuite", "BeforeTest",
  "CustomAttribute", "DataProvider", "Factory", "Guice", "Listeners", "NoInjection", "ObjectFactory", "Optional", "Parameters", "Test", "TestInstance",
]);

/** Most levels of composed annotations that are followed (an annotation that carries an annotation that carries `@Test`). */
const MAX_META_DEPTH = 4;

interface Found {
  readonly framework: string;
  readonly simple: string;
}

function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** The symbols of a file grouped by the type that declares them. */
function membersByParent(file: OutlineFile): Map<string, SymbolDecl[]> {
  const found = new Map<string, SymbolDecl[]>();
  for (const symbol of file.symbols) {
    if (symbol.parent === undefined) continue;
    const list = found.get(symbol.parent);
    if (list === undefined) found.set(symbol.parent, [symbol]);
    else list.push(symbol);
  }
  return found;
}

/** The test annotation that `annotation`, written on `entry`, names, with whether an import or a qualified name proves it. */
function directTest(index: SymbolIndex, entry: SymbolEntry, annotation: RouteAnnotation): (Found & { readonly proven: boolean }) | undefined {
  const target = resolveAnnotation(index, entry, annotation.name, entry.file.imports);
  if (target.kind !== "external") return undefined;
  const hits = target.names.map((name) => testAnnotationNamed(name)).filter((hit) => hit !== undefined);
  // Two annotations of one name that the wildcard imports could both give: nothing proves which one is meant.
  const first = hits[0];
  return hits.length === 1 && first !== undefined ? { framework: first.framework, simple: first.simple, proven: true } : undefined;
}

class Derivation {
  private readonly composed = new Map<string, Found>();
  private readonly composedNames = new Set<string>();
  private readonly out: DerivedTest[] = [];

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly shouldStop: () => boolean,
  ) {}

  run(): DerivedTest[] {
    this.findComposed();
    this.composedTests();
    this.classLevelTests();
    return this.out;
  }

  /** The annotation types of the request that stand for a test annotation: the ones annotated with one, then the ones annotated with those. */
  private findComposed(): void {
    const types: SymbolEntry[] = [];
    for (const file of this.index.files) {
      for (const symbol of file.symbols) {
        if (symbol.annotationType !== true || symbol.annotations === undefined) continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry !== undefined) types.push(entry);
      }
    }
    for (let round = 0; round < MAX_META_DEPTH && types.length > 0; round += 1) {
      let changed = false;
      for (const entry of types) {
        const key = entryKey(entry);
        if (this.composed.has(key)) continue;
        if (!this.index.budget.charge()) return;
        for (const annotation of entry.symbol.annotations ?? []) {
          const direct = directTest(this.index, entry, annotation);
          let found: Found | undefined = direct;
          if (found === undefined) {
            const target = resolveAnnotation(this.index, entry, annotation.name, entry.file.imports);
            if (target.kind === "declared") found = this.composed.get(entryKey(target.entry));
          }
          if (found === undefined) continue;
          this.composed.set(key, found);
          this.composedNames.add(entry.symbol.name);
          changed = true;
          break;
        }
      }
      if (!changed) return;
    }
  }

  /** The framework of the composed annotation `annotation` written on `entry`, when it is one. */
  private composedFor(entry: SymbolEntry, annotation: RouteAnnotation): Found | undefined {
    if (!this.composedNames.has(lastSegment(annotation.name))) return undefined;
    const target = resolveAnnotation(this.index, entry, annotation.name, entry.file.imports);
    return target.kind === "declared" ? this.composed.get(entryKey(target.entry)) : undefined;
  }

  private add(file: OutlineFile, symbol: SymbolDecl, found: Found, classification: "verified" | "heuristic", head?: string): void {
    const owner = symbol.parent === undefined ? undefined : this.index.entryOf(file.path, symbol.parent)?.symbol;
    const abstractOwner = owner?.abstractType === true ? "class" : owner?.kind === "Interface" ? "interface" : undefined;
    this.out.push({
      file,
      test: {
        qualifiedName: symbol.qualifiedName,
        name: symbol.name,
        ...(symbol.parent === undefined ? {} : { parent: symbol.parent }),
        span: symbol.span,
        framework: found.framework,
        classification,
        ...(head === undefined || classification !== "verified" ? {} : { qualifiedHead: head }),
        replaces: true,
        ...(classification === "heuristic" && found.framework === "testng" ? { mayNotRun: true as const } : {}),
        ...(abstractOwner === undefined ? {} : { abstractOwner }),
        ...(symbol.cyclomatic === undefined ? {} : { cyclomatic: symbol.cyclomatic }),
      },
    });
  }

  /** The qualified names a type written in the declaration `entry` can stand for (`candidateTypeNames`): none for a type of the request. */
  private typeNames(entry: SymbolEntry): (written: string) => readonly string[] {
    return (written) => candidateTypeNames(written, entry.file.imports, this.index.resolveTypeName(entry, written).kind === "inset");
  }

  /** The methods that carry a composed test annotation. */
  private composedTests(): void {
    if (this.composed.size === 0) return;
    for (const file of this.index.files) {
      this.index.budget.charge(file.symbols.length);
      if (this.shouldStop()) return;
      const declared = new Set(file.tests.map((test) => test.qualifiedName));
      const done = new Set<string>();
      for (const symbol of file.symbols) {
        if (symbol.kind !== "Method" || symbol.annotations === undefined || symbol.isConstructor === true || declared.has(symbol.qualifiedName) || done.has(symbol.qualifiedName)) continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry === undefined) continue;
        for (const annotation of symbol.annotations) {
          const found = this.composedFor(entry, annotation);
          if (found === undefined) continue;
          if (discovers(found.framework, found.simple, symbol, false, this.typeNames(entry)) !== false) {
            done.add(symbol.qualifiedName);
            this.add(file, symbol, found, "heuristic");
          }
          break;
        }
      }
    }
  }

  /**
   * True when `symbol` carries an annotation of the TestNG package that configures the method (`@Test` itself, `@BeforeMethod`, `@DataProvider`, ...). `@Ignore` does not: a plain method of
   * a class with a class-level `@Test` that carries it still runs (the ignore listener acts on the annotation of the method, which such a method does not have).
   */
  private hasTestngAnnotation(entry: SymbolEntry): boolean {
    return (entry.symbol.annotations ?? []).some((annotation) => {
      const target = resolveAnnotation(this.index, entry, annotation.name, entry.file.imports);
      return target.kind === "external" && target.names.some((name) => name.startsWith(`${TESTNG_PACKAGE}.`) && TESTNG_ANNOTATIONS.has(lastSegment(name)));
    });
  }

  /**
   * The class-level `@Test` of TestNG written on a type: whether it switches the class off, the first segment of its name when it is written qualified, and `uncertain` when the answer rests on a
   * value that is not a literal (`enabled = SOME_CONSTANT`) or on a name that the imports do not prove to be TestNG's. `undefined` when the type carries none. An un-annotated method takes the
   * `enabled` of the nearest class-level `@Test` above its declaring class (`MethodHelper.isEnabled` asks `AnnotationHelper.findTest(finder, m.getDeclaringClass())`, which walks the superclasses in
   * `JDK15AnnotationFinder.findAnnotationInSuperClasses`), so a class that is switched off makes no test of the plain methods of the classes below it either.
   */
  private classLevel(entry: SymbolEntry): { readonly state: "on" | "off" | "uncertain"; readonly head?: string } | undefined {
    for (const annotation of entry.symbol.annotations ?? []) {
      if (lastSegment(annotation.name) !== "Test") continue;
      const target = resolveAnnotation(this.index, entry, annotation.name, entry.file.imports);
      if (target.kind !== "external" || !target.names.includes(`${TESTNG_PACKAGE}.Test`)) continue;
      if (directTest(this.index, entry, annotation)?.framework !== "testng") return { state: "uncertain" };
      const head = annotation.name.includes(".") ? { head: annotation.name.slice(0, annotation.name.indexOf(".")) } : {};
      if (isDisabledTestng(annotation)) return { state: "off", ...head };
      return { state: isUncertainTestng(annotation) ? "uncertain" : "on", ...head };
    }
    return undefined;
  }

  /** The tests a class-level `@Test` makes of the methods of the class `type` (see the header). */
  private classMethods(file: OutlineFile, type: SymbolDecl, members: readonly SymbolDecl[], declared: ReadonlySet<string>, classification: "verified" | "heuristic", head?: string): void {
    const done = new Set<string>();
    for (const symbol of members) {
      if (symbol.kind !== "Method" || symbol.isConstructor === true || symbol.voidReturn !== true || symbol.suspend === true || symbol.jvmMethod === "absent" || symbol.bodiless === true) continue;
      if (declared.has(symbol.qualifiedName) || done.has(symbol.qualifiedName) || symbol.parent !== type.qualifiedName) continue;
      const entry = this.index.entryOf(file.path, symbol.qualifiedName);
      if (entry === undefined || this.hasTestngAnnotation(entry)) continue;
      // Only a method that is public in the bytecode is taken (`AnnotationHelper`): an `override` that writes no visibility has the one of the member it overrides, so the override of a `protected` member is no test.
      const access = bytecodeAccess(this.index, this.hierarchy, entry);
      if (access === "closed") continue;
      // The entry point `main` is not one of the methods TestNG looks at (`excludingMain`); when the types of its parameters are not told, the method may be left out.
      const main = testngMain(symbol, this.typeNames(entry));
      if (main === "excluded") continue;
      done.add(symbol.qualifiedName);
      // A Kotlin function that `@JvmName` renames is a test under the other name: the fact is kept, as a guess.
      this.add(file, symbol, { framework: "testng", simple: "Test" }, main === "unknown" || symbol.jvmMethod === "renamed" || access === "unknown" ? "heuristic" : classification, head);
    }
  }

  private classLevelTests(): void {
    const levels = new Map<string, { readonly state: "on" | "off" | "uncertain"; readonly head?: string }>();
    for (const file of this.index.files) {
      for (const symbol of file.symbols) {
        if (symbol.kind !== "Class" || symbol.annotations === undefined || !symbol.annotations.some((annotation) => lastSegment(annotation.name) === "Test")) continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        const level = entry === undefined ? undefined : this.classLevel(entry);
        if (entry !== undefined && level !== undefined) levels.set(entryKey(entry), level);
      }
    }
    if (levels.size === 0) return;
    for (const file of this.index.files) {
      if (this.shouldStop()) return;
      const declared = new Set(file.tests.map((test) => test.qualifiedName));
      const members = membersByParent(file);
      for (const type of file.symbols) {
        if (type.kind !== "Class" || type.annotationType === true) continue;
        const own = members.get(type.qualifiedName);
        const entry = this.index.entryOf(file.path, type.qualifiedName);
        if (own === undefined || entry === undefined) continue;
        const level = levels.get(entryKey(entry));
        if (level !== undefined) {
          if (level.state === "off") continue;
          // An abstract class runs through its subclasses, which inherit the class-level annotation along with the methods: what they run is the guess, so the methods stay `heuristic`.
          this.classMethods(file, type, own, declared, type.abstractType === true || level.state === "uncertain" ? "heuristic" : "verified", level.head);
          continue;
        }
        if (!this.index.budget.charge(MAX_HERITAGE_HOPS)) return;
        // The nearest class-level `@Test` above decides, the one that switches the class off included.
        const above = this.hierarchy.superclassesOf(entry).find((ancestor) => levels.has(entryKey(ancestor)));
        if (above !== undefined && levels.get(entryKey(above))?.state !== "off") this.classMethods(file, type, own, declared, "heuristic");
      }
    }
  }
}

/** The tests of the request that no annotation on the method declares (see the header). */
export function derivedTests(index: SymbolIndex, hierarchy: Hierarchy, shouldStop: () => boolean = () => false): DerivedTest[] {
  // The annotations are those of the JVM frameworks: a request in another language has none of these tests and pays nothing for them.
  if (index.settings.language === "php") return [];
  return new Derivation(index, hierarchy, shouldStop).run();
}
