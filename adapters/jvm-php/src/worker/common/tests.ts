/**
 * Tests: which declared tests are accepted (a test that needs a base type counts only when its
 * supertypes reach it) and the TESTS edges derived from the calls a test makes to non-test code.
 * A TESTS edge is never stronger than the call it comes from or the evidence for the test itself.
 */
import type { ResponseBuilder } from "../facts.js";
import type { OutlineFile, TestDecl } from "../types.js";
import { ConcreteSubtypes } from "./concrete-subtypes.js";
import { derivedTests } from "./derived-tests.js";
import { inheritedSpecTests } from "./inherited-specs.js";
import { jvmNameOf, jvmNameReason } from "./jvm-names.js";
import { jupiterRuns, rejectedByJunit4, runsOnJupiter } from "./jupiter-classes.js";
import { edgeFact } from "./edge-fact.js";
import { inheritedPhpTests } from "./php-inherited.js";
import { PhpLevels } from "./php-levels.js";
import type { Hierarchy } from "./hierarchy.js";
import { testWithHead } from "./qualified-heads.js";
import { TestInheritance } from "./test-inheritance.js";
import { testngIgnore } from "./testng-ignore.js";
import type { ResolvedCall } from "./resolve-calls.js";
import { entryKey, type SymbolIndex } from "./symbols.js";

/** A test together with the file that declares it. */
export interface AcceptedTest {
  readonly file: OutlineFile;
  readonly test: TestDecl;
}

function stripLeading(name: string, separator: string): string {
  return name.startsWith(separator) ? name.slice(1) : name;
}

/** Default JUnit 4 runners that enforce BlockJUnit4ClassRunner method validation. */
const DEFAULT_JUNIT4_RUNNERS: ReadonlySet<string> = new Set(["JUnit4", "BlockJUnit4ClassRunner"]);

/** True when a class carries `@RunWith(...)` naming a custom runner other than the default JUnit 4 runner. */
function hasCustomJunit4Runner(annotations: readonly { readonly name: string; readonly arguments: Readonly<Record<string, readonly { readonly kind: string; readonly value?: string }[]>> }[] | undefined): boolean {
  return (annotations ?? []).some((annotation) => {
    const simple = annotation.name.slice(annotation.name.lastIndexOf(".") + 1);
    if (simple !== "RunWith") return false;
    const runner = annotation.arguments["value"];
    if (runner === undefined || runner.length !== 1 || runner[0]?.kind !== "class") return true;
    const value = runner[0].value ?? "";
    return !DEFAULT_JUNIT4_RUNNERS.has(value.slice(value.lastIndexOf(".") + 1));
  });
}

/** How many tests are looked at between two questions to `shouldStop`. */
const STOP_CHECK_INTERVAL = 256;

/**
 * The declared tests whose base requirement (if any) holds. `shouldStop` is asked for every file and
 * every few hundred tests; once it says so the tests accepted so far are returned.
 */
export function acceptTests(index: SymbolIndex, hierarchy: Hierarchy, shouldStop: () => boolean = () => false, levels?: PhpLevels): AcceptedTest[] {
  const accepted: AcceptedTest[] = [];
  const subtypes = new ConcreteSubtypes(index, hierarchy);
  const inheritance = new TestInheritance(index, hierarchy, subtypes);
  /** The test as it counts, or `undefined` when its owner or its base type says it does not run. */
  const accept = (file: OutlineFile, test: TestDecl, ownAnnotation: boolean): AcceptedTest | undefined => {
    const required = test.requiresBase;
    if (required !== undefined) {
      const owner = index.entryOf(file.path, required.owner);
      if (owner === undefined) return undefined;
      const wanted = new Set(required.baseNames.map((name) => stripLeading(name, index.settings.separator)));
      const reached = hierarchy
        .externalAncestors(owner)
        .some((name) => wanted.has(stripLeading(name, index.settings.separator)));
      if (!reached) return undefined;
    }
    // A test that an unreadable file declares may have been recognized from a misread annotation: it is never stronger than `heuristic`.
    let head = testWithHead(index, file, test);
    // Kotest AnnotationSpec subclasses: an unimported simple `@Test` on a class whose hierarchy reaches `AnnotationSpec` is a Kotest test.
    if (index.settings.language === "kotlin" && head.framework === "junit5" && head.classification === "heuristic" && head.parent !== undefined) {
      const owner = index.entryOf(file.path, head.parent);
      const method = index.entryOf(file.path, head.qualifiedName);
      const hasSimpleTest = method?.symbol.annotations?.some((ann) => ann.name === "Test") === true;
      if (owner !== undefined && hasSimpleTest) {
        const ancestors = hierarchy.externalAncestors(owner);
        if (ancestors.includes("io.kotest.core.spec.style.AnnotationSpec")) {
          head = { ...head, framework: "kotest", classification: "verified" };
        } else if (ancestors.includes("AnnotationSpec")) {
          head = { ...head, framework: "kotest", classification: "heuristic" };
        }
      }
    }
    let weak = file.unreadable === true;
    // A test of an interface is reported under the class that implements it, which the request may not show whole: its TESTS edge is a guess, its declaration is not.
    const placed = test.abstractOwner === "interface";
    if (test.abstractOwner !== undefined) {
      // An abstract class or an interface runs through a concrete subclass: without one in the request the test does not run; a request that may lack files, or a spent budget, cannot tell.
      const owner = test.parent === undefined ? undefined : index.entryOf(file.path, test.parent);
      const known = owner !== undefined && !subtypes.unknown && !index.settings.incomplete;
      if (known && !subtypes.has(owner)) return undefined;
      // A test that every concrete subclass overrides is run by none of them; one that some may override is not certain.
      const runners = known ? inheritance.of(file, test, owner) : undefined;
      if (runners !== undefined && runners.runners.length === 0 && runners.maybe.length === 0) return undefined;
      weak = weak || (runners !== undefined && runners.maybe.length > 0);
      // The tests that an abstract spec registers belong to its concrete subclasses (`inheritedSpecTests`), not to the spec.
      if (known && test.framework === "kotest" && test.abstractOwner === "class") return undefined;
      weak = weak || !known;
    }
    // A test of Jupiter that a class declares itself runs only when Jupiter runs the class: a `@Nested` class of an abstract class needs a concrete subclass that is run (`jupiterRuns`).
    // An annotation proven only by its simple name (a composed annotation, say) is a guess of Jupiter's: the test stays, but a class that Jupiter does not run shows its doubt on both edges.
    let doubtful = false;
    const guessed = test.classification === "heuristic" && test.framework === "junit5" && index.settings.language !== "php";
    if (test.abstractOwner === undefined && test.parent !== undefined && (runsOnJupiter(test) || guessed)) {
      const owner = index.entryOf(file.path, test.parent);
      const runs = owner === undefined ? "yes" : jupiterRuns(index, owner, { subtypes, anyEngine: test.framework !== "junit5" });
      if (runs === "no" && !guessed) return undefined;
      weak = weak || runs === "maybe" || (test.framework === "kotlin-test" && owner !== undefined && rejectedByJunit4(hierarchy, owner) === "maybe");
      doubtful = guessed && runs !== "yes";
    }
    if (test.framework === "junit4" && test.classification === "verified" && test.parent !== undefined) {
      const owner = index.entryOf(file.path, test.parent);
      if (owner !== undefined && rejectedByJunit4(hierarchy, owner) === "maybe" && !hasCustomJunit4Runner(owner.symbol.annotations)) return undefined;
    }
    if (test.framework === "testng") {
      // `@Ignore` of TestNG on the method, the class, a superclass or the package turns the test off.
      const ignore = testngIgnore(index, hierarchy, file, test, ownAnnotation, inheritance);
      if (ignore === "ignored") return undefined;
      weak = weak || ignore === "maybe";
    }
    // A JVM test that the framework may not run shows its doubt on its CONTAINS edge as well (`testContainsDoubt`): it may have no TESTS edge, and the declaration edge would show it as proven.
    if ((weak || placed) && head.classification === "verified") head = { ...head, classification: "heuristic", ...(index.settings.language === "php" || !weak ? {} : { mayNotRun: true as const }) };
    else if (doubtful) head = { ...head, mayNotRun: true as const };
    // A Kotlin test whose JVM method is not the one its name says is registered by the framework under another name: the test stays, as a guess.
    const jvmName = jvmNameOf(index, hierarchy, file, head);
    if (jvmName !== undefined) head = { ...head, classification: "heuristic", jvmName };
    return { file, test: head };
  };
  let looked = 0;
  for (const file of index.files) {
    if (shouldStop()) return accepted;
    for (const test of file.tests) {
      looked += 1;
      if (looked % STOP_CHECK_INTERVAL === 0 && shouldStop()) return accepted;
      const found = accept(file, test, true);
      if (found !== undefined) accepted.push(found);
    }
  }
  // PHP: the tests that a concrete class has from an abstract parent, a concrete parent and its traits (the JVM languages have their own derivations above).
  const phpTests = index.settings.language === "php" ? inheritedPhpTests(index, hierarchy, levels ?? new PhpLevels(index, hierarchy), shouldStop) : [];
  for (const { file, test } of [...derivedTests(index, hierarchy, shouldStop), ...inheritedSpecTests(index, subtypes), ...phpTests]) {
    const found = accept(file, test, false);
    if (found !== undefined) accepted.push(found);
  }
  return accepted;
}

/** Emits a TESTS edge for each resolved call a test makes to a declaration that is not a test. */
export class TestsEdgeEmitter {
  private readonly classification = new Map<string, "verified" | "heuristic">();
  /** The reason of a test whose JVM name is not its source name, by the same key. */
  private readonly jvmNames = new Map<string, string>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly builder: ResponseBuilder,
    accepted: readonly AcceptedTest[],
  ) {
    for (const { file, test } of accepted) {
      const key = `${file.path}\u0000${test.qualifiedName}`;
      // A name declared twice stays verified only when every declaration is.
      this.classification.set(key, this.classification.get(key) === "heuristic" ? "heuristic" : test.classification);
      if (test.jvmName !== undefined) this.jvmNames.set(key, jvmNameReason(test.jvmName));
    }
  }

  /** Handles one resolved call (a call of a non-test caller or to a test is ignored). */
  visit(call: ResolvedCall): void {
    const caller = entryKey(call.caller);
    const level = this.classification.get(caller);
    const target = call.targets[0];
    if (level === undefined || target === undefined || this.index.isTest(target)) return;
    const resolution = level === "verified" && call.fact.resolution === "verified" ? "verified" : "heuristic";
    const jvmName = this.jvmNames.get(caller);
    const reason =
      jvmName !== undefined
        ? [call.fact.ambiguity?.reason, jvmName].filter((part) => part !== undefined).join("; ")
        : (call.fact.ambiguity?.reason ??
          (level === "heuristic" ? "the test is recognized only by a naming convention" : "the call is not proven to reach the target"));
    this.builder.addEdge(
      edgeFact(
        "TESTS",
        this.index.refOf(call.caller),
        this.index.refOf(target),
        resolution,
        { file: call.caller.file, startLine: call.fact.startLine, endLine: call.fact.endLine },
        "the test calls the target",
        resolution === "heuristic"
          ? { ambiguity: { candidates: call.fact.ambiguity?.candidates ?? [target.symbol.qualifiedName], reason } }
          : {},
      ),
    );
  }
}
