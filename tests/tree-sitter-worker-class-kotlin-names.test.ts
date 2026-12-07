/**
 * Kotlin: what a written name stands for (Kotlin specification, Scopes and identifiers, Packages and imports, Declarations). A name before a dot is a
 * value before it is a type: a local, a primary-constructor parameter in an initializer, a property an implicit receiver has (declared, inherited
 * or of a companion object) binds before a classifier of the same name. An explicit star import has a higher priority than the default imports, so a
 * platform name is the platform type only when no star import may declare it. A type parameter shadows a classifier of the same name in the scope
 * of its declaration. A source set sees only the source sets that it depends on, and the Android instrumented tests do not depend on the common
 * tests by default.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const one = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const files = (...parts: readonly (readonly [string, readonly string[]])[]): Promise<KotlinResponse> =>
  kotlin.analyze(parts.map(([path, lines]) => ({ path, content: [...lines, ""].join("\n") })));
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const from = (response: KotlinResponse, caller: string): string[] => edgeLines(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`)).sort();
const notVerified = (lines: readonly string[]): boolean => lines.every((line) => !line.endsWith("[verified]"));

describe("Kotlin: a receiver name binds a value before a type", () => {
  const OBJECT = ["package p", "object Log {", "    fun d(msg: String) {}", "}"];
  const OTHER = ["class Other {", "    fun d(msg: String) {}", "}"];
  const VERIFIED = "Method:p.Log.d [verified]";

  it("a primary-constructor parameter in an initializer", async () => {
    const response = await one(...OBJECT, ...OTHER, "class C(Log: Other) {", "    init { Log.d(\"x\") }", "}");
    expect(from(response, "Method:p.C.C")).toEqual(["Method:p.C.C -> UnknownExternal:Log.d [unresolved]"]);
  });

  it("a property that the class inherits", async () => {
    const response = await one(...OBJECT, ...OTHER, "open class B {", "    val Log = Other()", "}", "class C : B() {", "    fun run() { Log.d(\"x\") }", "}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.Log.d [heuristic]"]);
  });

  it("a property of the companion object of the class", async () => {
    const response = await one("package p", "object Logger {", "    fun info(msg: String) {}", "}", "class Svc {", "    fun info(msg: String) {}", "}", "class C {", "    companion object {", "        val Logger = Svc()", "    }", "    fun run() { Logger.info(\"x\") }", "}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.Logger.info [heuristic]"]);
  });

  it("a property that a supertype outside the request may declare", async () => {
    const response = await one(...OBJECT, "class C : Outside() {", "    fun run() { Log.d(\"x\") }", "}");
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.Log.d [heuristic]"]);
  });

  it("an object that nothing hides stays proven", async () => {
    const response = await one(...OBJECT, "class C(val name: String) {", "    fun run() { Log.d(\"x\") }", "}");
    expect(from(response, "Method:p.C.run")).toEqual([`Method:p.C.run -> ${VERIFIED}`]);
  });

  it("a constructor parameter that is no property is not a value in a method", async () => {
    const response = await one(...OBJECT, ...OTHER, "class C(Log: Other) {", "    fun run() { Log.d(\"x\") }", "}");
    expect(from(response, "Method:p.C.run")).toEqual([`Method:p.C.run -> ${VERIFIED}`]);
  });
});

describe("Kotlin: a platform name is the platform type only where no star import may declare it", () => {
  const SOURCES = (star: string): readonly (readonly [string, readonly string[]])[] => [
    ["src/main/kotlin/p/A.kt", ["package p", star, "class C {", "    fun report(e: Error) {}", "    fun run(t: kotlin.Error) { report(t) }", "}"]],
    ["src/main/kotlin/p/B.kt", ["package p", "fun report(e: Error) {}"]],
  ];

  it("a star import of a package that declares a typealias of the name", async () => {
    const response = await files(...SOURCES("import q.*"), ["src/main/kotlin/q/Q.kt", ["package q", "typealias Error = String"]]);
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.report [heuristic]"]);
  });

  it("a star import of a package that the request does not hold", async () => {
    const response = await files(...SOURCES("import q.*"));
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.report [heuristic]"]);
  });

  it("a star import of a package that declares a class of the name", async () => {
    const response = await files(...SOURCES("import q.*"), ["src/main/kotlin/q/Q.kt", ["package q", "class Error"]]);
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.report [heuristic]"]);
  });

  it("no star import: the platform name is the platform type on both sides", async () => {
    const response = await files(...SOURCES("import java.util.Date"));
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.report [verified]"]);
  });

  it("a star import of a package of the request that declares nothing of the name", async () => {
    const response = await files(...SOURCES("import q.*"), ["src/main/kotlin/q/Q.kt", ["package q", "class Other"]]);
    expect(from(response, "Method:p.C.run")).toEqual(["Method:p.C.run -> Method:p.C.report [verified]"]);
  });

  it("a star import outside the request caps a member with an extension on the same name (receiver form)", async () => {
    const response = await files(
      ["src/main/kotlin/p/A.kt", ["package p", "import q.*", "object Log { fun report(e: Error) {} }", "fun run(t: kotlin.Error) { Log.report(t) }"]],
      ["src/main/kotlin/p/B.kt", ["package p", "fun Log.report(e: Error) {}"]],
    );
    expect(notVerified(from(response, "Function:p.run"))).toBe(true);
  });
});

describe("Kotlin: a type parameter shadows a classifier of the same name", () => {
  it("a class type parameter named like a class of the request", async () => {
    const response = await one("package p", "class Entity", "class Repo<Entity> {", "    fun save(e: Entity) {}", "    fun run() { save(p.Entity()) }", "}", "fun save(e: Entity) {}");
    expect(from(response, "Method:p.Repo.run").filter((line) => line.includes("Repo.save"))).toEqual(["Method:p.Repo.run -> Method:p.Repo.save [heuristic]"]);
  });

  it("a function type parameter named like a class of the request", async () => {
    const response = await one("package p", "class Entity", "class Repo {", "    fun <Entity> save(e: Entity) {}", "    fun run() { save(p.Entity()) }", "}", "fun save(e: Entity) {}");
    expect(from(response, "Method:p.Repo.run").filter((line) => line.includes("Repo.save"))).toEqual(["Method:p.Repo.run -> Method:p.Repo.save [heuristic]"]);
  });

  it("a class without a type parameter of the name keeps the signature rule", async () => {
    const response = await one("package p", "class Entity", "class Repo<Model> {", "    fun save(e: Entity) {}", "    fun run() { save(Entity()) }", "}", "fun save(e: Entity) {}");
    expect(from(response, "Method:p.Repo.run").filter((line) => line.includes("Repo.save"))).toEqual(["Method:p.Repo.run -> Method:p.Repo.save [verified]"]);
  });

  it("two type parameters of one name in two classes are two types", async () => {
    const response = await one("package p", "open class Base<T> { fun put(t: T) {} }", "class Sub<T> : Base<T>() {", "    fun put(t: T) {}", "    fun run(t: T) { put(t) }", "}");
    expect(notVerified(from(response, "Method:p.Sub.run"))).toBe(true);
  });
});

describe("Kotlin: the Android layout does not make the instrumented tests see the common tests", () => {
  const LAYOUT = (caller: string): readonly (readonly [string, readonly string[]])[] => [
    [`shared/src/${caller}/kotlin/p/T.kt`, ["package p", "import q.*", "fun run() { helper(1) }"]],
    ["shared/src/commonTest/kotlin/p/H.kt", ["package p", "fun helper(x: Int) {}"]],
    ["shared/src/androidMain/kotlin/q/Q.kt", ["package q", "fun helper(x: Int) {}"]],
  ];

  it("androidInstrumentedTest does not prove a commonTest declaration", async () => {
    const response = await files(...LAYOUT("androidInstrumentedTest"));
    expect(notVerified(from(response, "Function:p.run"))).toBe(true);
  });

  it("androidUnitTest still sees commonTest and androidMain", async () => {
    const response = await files(...LAYOUT("androidUnitTest"));
    expect(from(response, "Function:p.run").length).toBeGreaterThan(0);
  });
});
