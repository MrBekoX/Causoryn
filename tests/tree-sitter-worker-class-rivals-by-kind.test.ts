/**
 * A rival is a classifier or a declaration of a kind in a scope, never a spelling.
 *
 * Kotlin: `Name(args)` is one syntax for a function call, a constructor call and an `invoke` on an object or a property, whatever the case of `Name`
 * (Kotlin specification, Overload resolution, "Call without an explicit receiver"; the convention that a class starts with an upper-case letter is a style rule,
 * Kotlin coding conventions, not a rule of the language; not checked with kotlinc). A classifier of the called name that is declared in any scope nearer than the
 * target, or in the same scope (a nested class, a local class, a companion's nested class, an `object` with `invoke`, a nested type alias), is a callable of the same
 * name, so the call is not proven to the function. Lower-case, underscore and caseless (CJK) names are legal class names.
 *
 * Qualified annotation heads (`@org.junit.jupiter.api.Test`): the first name of a qualified annotation name is a PackageOrTypeName that is reclassified as a TypeName when a
 * type of that name is in scope at the annotation (JLS 6.5.2, 6.5.4.1). A type is in scope through the member types of every enclosing type, inherited ones included
 * (JLS 6.3, 8.5), and through a supertype outside the request that may declare one. The answer is per annotated declaration.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { SymbolIndex } from "../adapters/jvm-php/src/worker/common/symbols.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const kotlinCalls = async (files: Record<string, string>, caller: string): Promise<string[]> => {
  const response = await kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path, content })));
  const all = kotlinLines(response, "CALLS");
  return all.filter((line) => line.includes(`:${caller} ->`));
};
const verified = (found: readonly string[]): string[] => found.filter((line) => line.endsWith("[verified]"));
const toTopLevel = (found: readonly string[], target: string): string[] => verified(found).filter((line) => line.includes(`-> Function:${target} `));

describe("Kotlin: a call on a type receiver `O.foo()` has the nested classifier `O.foo` as a rival whatever its spelling", () => {
  const source = (nested: string): Record<string, string> => ({
    "a.kt": `package p\nclass O {\n  ${nested}\n  companion object {\n    fun foo() {}\n  }\n}\nclass C {\n  fun r() = O.foo()\n}\n`,
  });
  const reached = (found: readonly string[]): string[] => verified(found);

  it("control: with no nested classifier the call is proven to the companion function", async () => {
    expect(verified(await kotlinCalls(source(""), "p.C.r"))).toEqual(["Method:p.C.r -> Method:p.O.Companion.foo [verified]"]);
  });

  it("a nested lower-case class: its constructor is a callable of the static scope of O, so the call is not proven to the companion function", async () => {
    expect(reached(await kotlinCalls(source("class foo"), "p.C.r"))).toEqual([]);
  });

  it("a nested upper-case-spelled function name with a nested class of that name: the same", async () => {
    const files = { "a.kt": "package p\nclass O {\n  class Foo\n  companion object {\n    fun Foo() {}\n  }\n}\nclass C {\n  fun r() = O.Foo()\n}\n" };
    expect(verified(await kotlinCalls(files, "p.C.r"))).toEqual([]);
  });

  it("a nested type alias of the name: the same", async () => {
    expect(reached(await kotlinCalls(source("typealias foo = Int"), "p.C.r"))).toEqual([]);
  });
});

describe("Kotlin: a classifier of the called name is a rival whatever its spelling", () => {
  const rows: ReadonlyArray<readonly [string, string, string, string]> = [
    ["nested lower-case class", "foo", "p.C.r", "package p\nfun foo() {}\nclass C {\n  class foo\n  fun r() = foo()\n}\n"],
    ["nested class with a leading underscore", "_Foo", "p.C.r", "package p\nfun _Foo() {}\nclass C {\n  class _Foo\n  fun r() = _Foo()\n}\n"],
    ["local lower-case class", "foo", "p.r", "package p\nfun foo() {}\nfun r() {\n  class foo\n  foo()\n}\n"],
    ["class nested in a companion object", "foo", "p.C.r", "package p\nfun foo() {}\nclass C {\n  companion object {\n    class foo\n  }\n  fun r() = foo()\n}\n"],
    ["class nested in an outer type", "foo", "p.O.C.r", "package p\nfun foo() {}\nclass O {\n  class foo\n  class C {\n    fun r() = foo()\n  }\n}\n"],
    ["nested object with invoke", "foo", "p.C.r", "package p\nfun foo() {}\nclass C {\n  object foo {\n    operator fun invoke() {}\n  }\n  fun r() = foo()\n}\n"],
    ["nested class with a caseless (CJK) name", "名前", "p.C.r", "package p\nfun 名前() {}\nclass C {\n  class 名前\n  fun r() = 名前()\n}\n"],
    ["nested upper-case type alias", "Foo", "p.C.r", "package p\nclass Real\nfun Foo() {}\nclass C {\n  typealias Foo = Real\n  fun r() = Foo()\n}\n"],
    ["nested lower-case type alias", "foo", "p.C.r", "package p\nclass Real\nfun foo() {}\nclass C {\n  typealias foo = Real\n  fun r() = foo()\n}\n"],
    ["nested upper-case class (the case that was handled)", "Foo", "p.C.r", "package p\nfun Foo() {}\nclass C {\n  class Foo\n  fun r() = Foo()\n}\n"],
  ];

  it("control: with no classifier of the name the call is proven to the top-level function", async () => {
    expect(await kotlinCalls({ "a.kt": "package p\nfun foo() {}\nclass C {\n  fun r() = foo()\n}\n" }, "p.C.r")).toEqual(["Method:p.C.r -> Function:p.foo [verified]"]);
  });

  for (const [label, name, caller, source] of rows) {
    it(`${label}: the call is not proven to the top-level function`, async () => {
      expect(toTopLevel(await kotlinCalls({ "a.kt": source }, caller), `p.${name}`)).toEqual([]);
    });
  }

  it("a classifier that another scope declares (a nested class of another type) is no rival: the call is proven", async () => {
    const source = "package p\nfun foo() {}\nclass D {\n  class foo\n}\nclass C {\n  fun r() = foo()\n}\n";
    expect(await kotlinCalls({ "a.kt": source }, "p.C.r")).toEqual(["Method:p.C.r -> Function:p.foo [verified]"]);
  });

  it("a top-level lower-case class of the package is a rival of a top-level function of the same name", async () => {
    const files = { "a.kt": "package p\nfun foo() {}\n", "b.kt": "package p\nclass foo\n", "c.kt": "package p\nclass C {\n  fun r() = foo()\n}\n" };
    expect(toTopLevel(await kotlinCalls(files, "p.C.r"), "p.foo")).toEqual([]);
  });
});

describe("Java: a qualified annotation head is a type when the holder of the annotated member declares, inherits or may inherit a member type of that name (JLS 6.3, 6.5.2, 8.5)", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  /** `class Base { static class org { static class springframework { ... static @interface GetMapping } } }`: javac 17 compiles it, and the annotation is Base.org...GetMapping. */
  const SPRING_UNDER_ORG = `public static class org { public static class springframework { public static class web { public static class bind { public static class annotation { public @interface RestController {} public @interface GetMapping { String[] value() default {}; } } } } } }`;
  const JUNIT_UNDER_ORG = `public static class org { public static class junit { public static class jupiter { public static class api { public @interface Test {} } } } }`;
  const base = (body: string, kind = "class"): Record<string, string> => ({ "p/Base.java": `package p;
${kind} Base { ${body} }
` });
  const edges = async (files: Record<string, string>, kind: "ROUTES_TO" | "TESTS"): Promise<string[]> => {
    const response = await analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
    return javaLines(response, kind);
  };
  const controller = (header: string, members = ""): string => `package p;\n@${SPRING}.RestController\n${header} {\n  @${SPRING}.GetMapping("/x") String t() { return ""; }\n${members}}\n`;
  const resolutions = (found: readonly string[]): string[] => found.map((line) => line.split(" ").pop() as string);

  it("control: a controller whose supertype declares no member type named org is verified", async () => {
    const files = { ...base("static class other {}"), "p/C.java": controller("class C extends Base") };
    expect(resolutions(await edges(files, "ROUTES_TO"))).toEqual(["verified"]);
  });

  it("the superclass declares org.springframework...: the method annotation is the superclass's, so the route is not verified (javap: p.Base$org$springframework$web$bind$annotation$GetMapping)", async () => {
    const files = { ...base(SPRING_UNDER_ORG), "p/C.java": controller("class C extends Base") };
    expect(resolutions(await edges(files, "ROUTES_TO"))).toEqual(["heuristic"]);
  });

  it("an interface that declares org is inherited as well", async () => {
    const files = { "p/I.java": `package p;\ninterface I { ${SPRING_UNDER_ORG} }\n`, "p/C.java": controller("class C implements I") };
    expect(resolutions(await edges(files, "ROUTES_TO"))).toEqual(["heuristic"]);
  });

  it("through a chain of supertypes: C extends A extends Base", async () => {
    const files = { ...base(SPRING_UNDER_ORG), "p/A.java": "package p;\nclass A extends Base {}\n", "p/C.java": controller("class C extends A") };
    expect(resolutions(await edges(files, "ROUTES_TO"))).toEqual(["heuristic"]);
  });

  it("the type that encloses the holder inherits it: Outer extends Base, Inner holds the annotated member", async () => {
    const files = {
      ...base(SPRING_UNDER_ORG),
      "p/Outer.java": `package p;\nclass Outer extends Base {\n  @${SPRING}.RestController static class Inner {\n    @${SPRING}.GetMapping("/x") String t() { return ""; }\n  }\n}\n`,
    };
    expect(resolutions(await edges(files, "ROUTES_TO"))).toEqual(["heuristic"]);
  });

  it("a supertype outside the request may declare a member type of that name: the route is not verified", async () => {
    const files = { "p/C.java": controller("class C extends com.vendor.Library") };
    expect(resolutions(await edges(files, "ROUTES_TO"))).toEqual(["heuristic"]);
  });

  it("the answer is per annotated declaration: another class of the same file whose supertypes declare no org stays verified", async () => {
    const files = {
      ...base(SPRING_UNDER_ORG),
      "p/Plain.java": "package p;\nclass Plain {}\n",
      "p/C.java": `package p;\n@${SPRING}.RestController class C extends Base {\n  @${SPRING}.GetMapping("/x") String t() { return ""; }\n}\n@${SPRING}.RestController class D extends Plain {\n  @${SPRING}.GetMapping("/y") String u() { return ""; }\n}\n`,
    };
    expect((await edges(files, "ROUTES_TO")).sort()).toEqual(["GET /x -> p.C.t heuristic", "GET /y -> p.D.u verified"]);
  });

  it("JUnit: a member type org...Test inherited from the superclass makes the test edge heuristic (javap: p.Base$org$junit$jupiter$api$Test)", async () => {
    const files = {
      ...base(JUNIT_UNDER_ORG),
      "p/C.java": "package p;\nclass C extends Base {\n  @org.junit.jupiter.api.Test void t() { h(); }\n  void h() {}\n}\n",
    };
    expect(resolutions(await edges(files, "TESTS"))).toEqual(["heuristic"]);
  });

  it("JUnit control: with no such member type the test edge is verified", async () => {
    const files = { ...base("static class other {}"), "p/C.java": "package p;\nclass C extends Base {\n  @org.junit.jupiter.api.Test void t() { h(); }\n  void h() {}\n}\n" };
    expect(resolutions(await edges(files, "TESTS"))).toEqual(["verified"]);
  });


  describe("the lookups are linear: asked once for each holder and head", () => {
    afterEach(() => vi.restoreAllMocks());

    const one = (routes: number): string =>
      `package p;\n@${SPRING}.RestController\nclass R extends Base {\n${Array.from({ length: routes }, (_unused, at) => `  @${SPRING}.GetMapping("/r${String(at)}") String r${String(at)}() { return ""; }`).join("\n")}\n}\n`;
    const many = (classes: number): string =>
      Array.from({ length: classes }, (_unused, at) => `@${SPRING}.RestController class R${String(at)} extends Base {\n  @${SPRING}.GetMapping("/r${String(at)}") String r() { return ""; }\n}`).join("\n");
    const lookups = async (source: string): Promise<number> => {
      const spy = vi.spyOn(SymbolIndex.prototype, "resolveTypeNameInside");
      await analyzeJava([
        { path: "p/Base.java", content: "package p;\nclass Base {}\n" },
        { path: "p/F.java", content: `package p;\n${source.replace(/^package p;\n/, "")}` },
      ]);
      const count = spy.mock.calls.length;
      spy.mockRestore();
      return count;
    };

    it("4n routes of one holder make no more lookups than n routes", async () => {
      const small = await lookups(one(100));
      const large = await lookups(one(400));
      expect(large, `n=100: ${String(small)}, n=400: ${String(large)}`).toBeLessThanOrEqual(small + 2);
    });

    it("4n holders make at most 4 times the lookups of n holders, and one lookup for each holder", async () => {
      const small = await lookups(many(50));
      const large = await lookups(many(200));
      expect(small, `n=50: ${String(small)}`).toBeLessThanOrEqual(50 * 2);
      expect(large, `n=50: ${String(small)}, n=200: ${String(large)}`).toBeLessThanOrEqual(small * 4 + 8);
    });
  });
});
