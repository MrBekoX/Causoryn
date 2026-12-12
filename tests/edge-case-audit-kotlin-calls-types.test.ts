/**
 * Spec-grounded edge-case mock project tests for Kotlin calls, visibility, companions,
 * typealiases, delegation, coroutines, and JVM name mangling (Kotlin 1.9 / 2.0+ Spec).
 *
 * Tests prefixed `GAP-nn:` assert spec-correct honest behaviour for confirmed defects
 * (expected to fail red until fixed in production code).
 * Tests prefixed `NG-nn:` assert documented syntactic-L2 non-goal degradation.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, attributesOf, edgeLines, names, type KotlinResponse } from "./fixtures/kotlin/session.js";

const session = new KotlinSession();
afterAll(async () => {
  await session.close();
});

const kt = (files: readonly { path: string; content: string }[], extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  session.analyze(files, extra);

describe("Kotlin calls, dispatch, constructors and super/this/typealias — GAP defects", () => {
  // Spec: Kotlin Language Specification — Inheritance (open/override dynamic dispatch; non-open members are final)
  // URL: https://kotlinlang.org/spec/inheritance.html
  // Paper: Reif et al., ISSTA 2019 (Judge), https://doi.org/10.1145/3293882.3330555
  it("GAP-02: open-method virtual dispatch overridden in subclass must be heuristic covering both targets, while non-open stays verified", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Processor.kt",
        content: [
          "package app",
          "open class Processor {",
          "  fun run(): String = step()",
          "  open fun step(): String = \"default\"",
          "  fun closedStep(): String = \"fixed\"",
          "  fun runClosed(): String = closedStep()",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/kotlin/app/CustomProcessor.kt",
        content: [
          "package app",
          "class CustomProcessor : Processor() {",
          "  override fun step(): String = \"custom\"",
          "}",
        ].join("\n"),
      },
    ]);

    const stepEdges = response.edges.filter(
      (edge) =>
        edge.kind === "CALLS" &&
        edge.from.qualifiedName === "app.Processor.run" &&
        (edge.to.qualifiedName === "app.Processor.step" || edge.to.qualifiedName === "app.CustomProcessor.step"),
    );
    expect(
      stepEdges.some((edge) => edge.resolution === "verified"),
      "GAP-02: overridden open method Processor.run -> step() must not be verified",
    ).toBe(false);

    const targets = new Set<string>();
    for (const edge of stepEdges) {
      targets.add(edge.to.qualifiedName);
      for (const candidate of edge.ambiguity?.candidates ?? []) targets.add(candidate);
    }
    expect(targets.has("app.Processor.step")).toBe(true);
    expect(targets.has("app.CustomProcessor.step")).toBe(true);

    // Non-open Kotlin methods are final and stay verified.
    expect(edgeLines(response, "CALLS")).toContain("Method:app.Processor.runClosed -> Method:app.Processor.closedStep [verified]");
  });

  // Spec: Kotlin Language Specification — Overload Resolution (companion operator fun invoke at any arity incl. 0 when ctor is private)
  // URL: https://kotlinlang.org/spec/overload-resolution.html
  it("GAP-04: private constructor + arity-0 companion operator fun invoke() must resolve to Companion.invoke, never verified to private constructor", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Box.kt",
        content: [
          "package app",
          "class Box private constructor() {",
          "  companion object {",
          "    operator fun invoke(): Box = Box()",
          "  }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/kotlin/app/Main.kt",
        content: [
          "package app",
          "fun make(): Box = Box()",
        ].join("\n"),
      },
    ]);

    const makeCalls = response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "app.make");
    expect(
      makeCalls.some((edge) => edge.to.qualifiedName === "app.Box.Box"),
      `GAP-04: Box() must not resolve to inaccessible private constructor app.Box.Box, got: ${makeCalls.map((e) => `${e.to.qualifiedName} [${e.resolution}]`).join(", ")}`,
    ).toBe(false);
    expect(
      makeCalls.some((edge) => edge.to.qualifiedName === "app.Box.Companion.invoke"),
      "GAP-04: Box() must resolve to app.Box.Companion.invoke (verified or heuristic)",
    ).toBe(true);
  });

  // Spec: Kotlin Language Specification — Super-forms (super<A>.m())
  // URL: https://kotlinlang.org/spec/overload-resolution.html
  it("GAP-22A: super<A>.greet() diamond disambiguation must resolve to A.greet instead of dropping the call", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Diamond.kt",
        content: [
          "package app",
          "interface A {",
          "  fun greet(): String = \"a\"",
          "}",
          "interface B {",
          "  fun greet(): String = \"b\"",
          "}",
          "class C : A, B {",
          "  override fun greet(): String {",
          "    return super<A>.greet()",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    const superCalls = response.edges.filter((e) => e.kind === "CALLS" && e.from.qualifiedName === "app.C.greet");
    expect(
      superCalls.some((e) => e.to.qualifiedName === "app.A.greet"),
      `GAP-22A: super<A>.greet() must resolve to app.A.greet, got: ${superCalls.map((e) => `${e.to.qualifiedName} [${e.resolution}]`).join(", ")}`,
    ).toBe(true);
  });

  // Spec: Kotlin Language Specification — This-expressions (labeled lambda this@Tag refers to lambda receiver, not unrelated class Tag)
  // URL: https://kotlinlang.org/spec/scopes-and-identifiers.html
  it("GAP-22B: labeled lambda this@Tag.emit() must not mis-bind to unrelated class Tag", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Labeled.kt",
        content: [
          "package app",
          "class Tag {",
          "  fun emit() {",
          "  }",
          "}",
          "class Builder {",
          "  fun emit() {",
          "  }",
          "}",
          "fun build(block: Builder.() -> Unit) {",
          "  Builder().block()",
          "}",
          "fun runLabeled() {",
          "  build(Tag@{",
          "    this@Tag.emit()",
          "  })",
          "}",
        ].join("\n"),
      },
    ]);

    const labeledCalls = response.edges.filter((e) => e.kind === "CALLS" && e.from.qualifiedName === "app.runLabeled");
    expect(
      labeledCalls.some((e) => e.to.qualifiedName === "app.Tag.emit"),
      `GAP-22B: labeled lambda this@Tag.emit() must not mis-bind to unrelated class app.Tag.emit, got: ${labeledCalls.map((e) => `${e.to.qualifiedName} [${e.resolution}]`).join(", ")}`,
    ).toBe(false);
  });

  // Spec: Kotlin Language Specification — Type Aliases (typealias usable as supertype)
  // URL: https://kotlinlang.org/spec/scopes-and-identifiers.html
  it("GAP-22C: typealias supertype Sub : BaseAlias() must resolve INHERITS to RealBase instead of UnknownExternal", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Aliases.kt",
        content: [
          "package app",
          "open class RealBase { fun baseFn() {} }",
          "typealias BaseAlias = RealBase",
          "class Sub : BaseAlias() {",
          "  fun use() { baseFn() }",
          "}",
        ].join("\n"),
      },
    ]);

    const subHeritage = response.edges.filter((e) => (e.kind === "INHERITS" || e.kind === "IMPLEMENTS") && e.from.qualifiedName === "app.Sub");
    expect(
      subHeritage.some((e) => e.kind === "INHERITS" && e.to.qualifiedName === "app.RealBase"),
      `GAP-22C: Sub : BaseAlias() must link INHERITS to app.RealBase, got: ${subHeritage.map((e) => `${e.kind} ${e.to.kind}:${e.to.qualifiedName} [${e.resolution}]`).join(", ")}`,
    ).toBe(true);
  });
});

describe("Kotlin documented syntactic-L2 non-goals (NG-02, NG-04, NG-05)", () => {
  // Spec: Kotlin Language Specification — Overload Resolution (type-based selection)
  // URL: https://kotlinlang.org/spec/overload-resolution.html
  it("NG-02: same-arity overloads across inheritance stay heuristic rather than guessing by argument type", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Overloads.kt",
        content: [
          "package app",
          "open class Base { fun f(x: Int) {} }",
          "class Sub : Base() {",
          "  fun f(s: String) {}",
          "  fun run() { f(\"a\") }",
          "}",
        ].join("\n"),
      },
    ]);

    const calls = response.edges.filter((e) => e.kind === "CALLS" && e.from.qualifiedName === "app.Sub.run");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.resolution).toBe("heuristic");
  });

  // Spec: Kotlin extension receiver dispatch & Multiplatform expect/actual
  // URL: https://kotlinlang.org/spec/overload-resolution.html
  it("NG-04: untyped extension dispatch stays unresolved and expect/actual remain unlinked", async () => {
    const response = await kt([
      {
        path: "src/commonMain/kotlin/app/Ext.kt",
        content: [
          "package app",
          "fun String.shout(): String = this",
          "expect fun platformId(): String",
          "fun callExt(x: Any) { x.shout() }",
        ].join("\n"),
      },
      {
        path: "src/jvmMain/kotlin/app/ExtJvm.kt",
        content: "package app\nactual fun platformId(): String = \"jvm\"\n",
      },
    ]);

    expect(edgeLines(response, "CALLS")).toContain("Function:app.callExt -> UnknownExternal:x.shout [unresolved]");
    expect(response.unsupportedConstructs).toContain("extension-receiver-resolution");
    expect(response.unsupportedConstructs).toContain("expect-actual-declarations");
  });

  // Spec: Kotlin 1.9 vs 2.0 (KT-37592) & JUnit 5 vs JUnit 6 suspend @Test
  // URL: https://kotlinlang.org/spec/overload-resolution.html
  // URL: https://docs.junit.org/current/user-guide/
  it("NG-05: version-dependent KT-37592 invoke priority and suspend @Test downgrade honestly to heuristic", async () => {
    const response = await kt([
      {
        path: "src/test/kotlin/app/VersionSplit.kt",
        content: [
          "package app",
          "import org.junit.jupiter.api.Test",
          "class Rec { fun go() {} }",
          "class Holder {",
          "  fun run(r: Rec) {",
          "    val go: Rec.() -> Unit = {}",
          "    r.go()",
          "  }",
          "}",
          "class SuspendSuite {",
          "  @Test suspend fun testFlow() { helper() }",
          "  fun helper() {}",
          "}",
        ].join("\n"),
      },
    ]);

    const goCall = response.edges.find((e) => e.kind === "CALLS" && e.from.qualifiedName === "app.Holder.run");
    expect(goCall?.resolution).toBe("heuristic");

    const suspendContains = response.edges.find(
      (e) => e.kind === "CONTAINS" && e.to.qualifiedName === "app.SuspendSuite.testFlow",
    );
    const suspendTests = response.edges.find(
      (e) => e.kind === "TESTS" && e.from.qualifiedName === "app.SuspendSuite.testFlow",
    );
    expect(names(response, "Test")).toContain("app.SuspendSuite.testFlow");
    expect(suspendContains?.resolution).toBe("heuristic");
    expect(suspendTests?.resolution).toBe("heuristic");
  });
});

describe("Kotlin extra spec edge cases (companion, object invoke, infix, operator, internal modules, delegation, JVM name mangling)", () => {
  // Spec: Kotlin Scopes (companion lookup, this.f() excludes companion), object invoke, infix, delegation
  it("handles companion objects, object invoke, infix calls, delegation (by), and inner vs nested outer receiver", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Features.kt",
        content: [
          "package app",
          "interface Worker { fun work() }",
          "class RealWorker : Worker { override fun work() {} }",
          "class Delegating(w: Worker) : Worker by w",
          "object Factory { operator fun invoke(x: Int): Int = x }",
          "open class SuperWithComp {",
          "  companion object { fun inheritedComp() {} }",
          "}",
          "class SubComp : SuperWithComp() {",
          "  companion object { fun ownComp() {} }",
          "  fun viaBare() { ownComp(); inheritedComp() }",
          "  fun viaThis() { this.ownComp() }",
          "  fun viaObj(): Int = Factory(42)",
          "  infix fun combine(other: Int): Int = other",
          "  fun callInfix(): Int = this combine 7",
          "}",
        ].join("\n"),
      },
    ]);

    expect(edgeLines(response, "IMPLEMENTS")).toContain("Class:app.Delegating -> Interface:app.Worker [heuristic]");
    expect(edgeLines(response, "CALLS")).toContain("Method:app.SubComp.viaBare -> Method:app.SubComp.Companion.ownComp [verified]");
    expect(edgeLines(response, "CALLS")).toContain("Method:app.SubComp.viaBare -> Method:app.SuperWithComp.Companion.inheritedComp [verified]");
    // `this.ownComp()` must NOT reach the companion object per Kotlin spec.
    expect(edgeLines(response, "CALLS")).toContain("Method:app.SubComp.viaThis -> UnknownExternal:...ownComp [unresolved]");
    // Object call `Factory(42)` routes to `Factory.invoke` (heuristic per invoke convention).
    expect(edgeLines(response, "CALLS")).toContain("Method:app.SubComp.viaObj -> Method:app.Factory.invoke [heuristic]");
  });

  // Spec: Kotlin internal visibility across Gradle/Maven modules (main/test vs foreign module vs unknown layout with rival)
  it("enforces internal visibility by Gradle/Maven module boundaries and downgrades unknown layouts with a rival to heuristic", async () => {
    const response = await kt([
      { path: "mod-a/src/main/kotlin/p/Secret.kt", content: "package p\ninternal fun secretFn() {}\n" },
      { path: "mod-a/src/test/kotlin/p/SameModTest.kt", content: "package p\nfun callFromSameTest() { secretFn() }\n" },
      { path: "mod-b/src/main/kotlin/p/OtherMod.kt", content: "package p\nfun callFromOtherMod() { secretFn() }\n" },
      { path: "flat/Fallback.kt", content: "package other\nfun secretFn() {}\n" },
      { path: "flat/UnknownMod.kt", content: "package p\nimport other.*\nfun callFromUnknown() { secretFn() }\n" },
    ]);

    expect(edgeLines(response, "CALLS")).toContain("Function:p.callFromSameTest -> Function:p.secretFn [verified]");
    expect(edgeLines(response, "CALLS")).toContain("Function:p.callFromOtherMod -> UnknownExternal:secretFn [unresolved]");
    expect(edgeLines(response, "CALLS")).toContain("Function:p.callFromUnknown -> Function:p.secretFn [heuristic]");
  });

  // Spec: Kotlin JVM name mangling on tests (@JvmName, internal, inline value class parameter)
  // URL: https://kotlinlang.org/docs/inline-classes.html
  it("marks tests with JVM-mangled names (internal, @JvmName, inline value class param) as heuristic", async () => {
    const response = await kt([
      {
        path: "src/test/kotlin/app/MangledTest.kt",
        content: [
          "package app",
          "import org.junit.jupiter.api.Test",
          "@JvmInline value class UserId(val raw: Int)",
          "class MangledTest {",
          "  @Test internal fun internalTest() { target() }",
          "  @Test @JvmName(\"renamed\") fun originalName() { target() }",
          "  @Test fun plainOk() { target() }",
          "  fun target() {}",
          "}",
        ].join("\n"),
      },
    ]);

    expect(attributesOf(response, "Test", "app.MangledTest.internalTest")?.["framework"]).toBe("junit5");
    expect(edgeLines(response, "TESTS")).toContain("Test:app.MangledTest.internalTest -> Method:app.MangledTest.target [heuristic]");
    expect(edgeLines(response, "TESTS")).toContain("Test:app.MangledTest.originalName -> Method:app.MangledTest.target [heuristic]");
    expect(edgeLines(response, "TESTS")).toContain("Test:app.MangledTest.plainOk -> Method:app.MangledTest.target [verified]");
  });

  // Regression (Round 2): Kotlin typealias heritage must propagate `byWildcard` accurately under `incomplete: true`
  // (wildcard-imported alias -> heuristic; explicitly imported multi-hop alias chain -> verified).
  it("propagates byWildcard accurately on Kotlin typealias heritage under incomplete:true", async () => {
    const response = await kt(
      [
        { path: "src/main/kotlin/a/RealBase.kt", content: "package a\nopen class RealBase\n" },
        { path: "src/main/kotlin/b/Alias1.kt", content: "package b\nimport a.RealBase\ntypealias Alias1 = RealBase\n" },
        { path: "src/main/kotlin/c/Alias2.kt", content: "package c\nimport b.Alias1\ntypealias Alias2 = Alias1\n" },
        { path: "src/main/kotlin/c/MidWildAlias.kt", content: "package c\nimport b.*\ntypealias MidWildAlias = Alias1\n" },
        { path: "src/main/kotlin/d/WildSub.kt", content: "package d\nimport b.*\nclass WildSub : Alias1()\n" },
        { path: "src/main/kotlin/d/ExplicitSub.kt", content: "package d\nimport c.Alias2\nclass ExplicitSub : Alias2()\n" },
        { path: "src/main/kotlin/d/MidWildSub.kt", content: "package d\nimport c.MidWildAlias\nclass MidWildSub : MidWildAlias()\n" },
      ],
      { incomplete: true },
    );

    const inherits = edgeLines(response, "INHERITS");
    expect(inherits).toContain("Class:d.WildSub -> Class:a.RealBase [heuristic]");
    expect(inherits).toContain("Class:d.ExplicitSub -> Class:a.RealBase [verified]");
    expect(inherits).toContain("Class:d.MidWildSub -> Class:a.RealBase [heuristic]");
    const wildEdge = response.edges.find((e) => e.kind === "INHERITS" && e.from.qualifiedName === "d.WildSub");
    expect(wildEdge?.ambiguity?.reason).toMatch(/incomplete/i);
  });
});
