/**
 * A bound of a reader that drops data never leaves a proof that rests on that data being complete: what is cut answers "unknown", which caps the call (the one
 * principle). Each test runs a declaration at the bound (all of it is read, the call is proven) and one past it (a part is dropped, the call is not proven).
 * - Supertypes of one type (`MAX_HERITAGE_PER_OWNER`, 256): Java, Kotlin and PHP drop the clauses past the cap; the type then has an open graph.
 * - Overloads of one name in a Java type (256): the ones past the cap are not read; a call of the name or a construction of the type is not proven.
 * - Parameters of a Kotlin function (512): the arity of a declaration with more is not the one of the declaration.
 * - Enclosing scopes that a Kotlin variable is searched in (256): a variable past them may be the receiver.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaEdges } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinEdges, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const ktRun = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const ktFrom = (response: KotlinResponse, caller: string): string[] => kotlinEdges(response, "CALLS").map(plain).filter((line) => line.startsWith(`${caller} ->`));
const javaRun = (source: string, extra: Record<string, string> = {}): ReturnType<typeof analyzeJava> => analyzeJava(Object.entries({ "p/A.java": source, ...extra }).map(([path, content]) => ({ path, content })));
const names = (prefix: string, count: number): string => Array.from({ length: count }, (_, at) => `${prefix}${String(at)}`).join(", ");

describe("supertypes past the cap of one type", () => {
  it("Java: a class with a superclass and 255 interfaces is read whole", async () => {
    const interfaces = Array.from({ length: 255 }, (_, at) => `interface I${String(at)} {}`).join("\n");
    const response = await javaRun(`package p;\nclass B { void m() {} }\n${interfaces}\nclass C extends B implements ${names("I", 255)} { void g() { m(); } }\n`);
    expect(javaEdges(response, "CALLS").filter((line) => line.startsWith("p.C.g ->"))).toEqual(["p.C.g -> p.B.m verified"]);
  });

  it("Java: a class with a superclass and 256 interfaces has an interface that was not read", async () => {
    const interfaces = Array.from({ length: 256 }, (_, at) => `interface I${String(at)} {}`).join("\n");
    const response = await javaRun(`package p;\nclass B { void m() {} }\n${interfaces}\nclass C extends B implements ${names("I", 256)} { void g() { m(); } }\n`);
    expect(javaEdges(response, "CALLS").filter((line) => line.startsWith("p.C.g ->"))).toEqual(["p.C.g -> p.B.m heuristic"]);
  });

  it("Kotlin: a class with a superclass and 255 interfaces is read whole", async () => {
    const interfaces = Array.from({ length: 255 }, (_, at) => `interface I${String(at)}`).join("\n");
    const response = await ktRun("package p", "open class B { fun m() {} }", interfaces, `class C : B(), ${names("I", 255)} {`, "    fun g() { m() }", "}");
    expect(ktFrom(response, "Method:p.C.g")).toEqual(["Method:p.C.g -> Method:p.B.m [verified]"]);
  });

  it("Kotlin: a class with a superclass and 256 interfaces has an interface that was not read", async () => {
    const interfaces = Array.from({ length: 256 }, (_, at) => `interface I${String(at)}`).join("\n");
    const response = await ktRun("package p", "open class B { fun m() {} }", interfaces, `class C : B(), ${names("I", 256)} {`, "    fun g() { m() }", "}");
    expect(ktFrom(response, "Method:p.C.g")).toEqual(["Method:p.C.g -> Method:p.B.m [heuristic]"]);
  });

  it("Kotlin: many more than the cap", async () => {
    const interfaces = Array.from({ length: 400 }, (_, at) => `interface I${String(at)}`).join("\n");
    const response = await ktRun("package p", "open class B { fun m() {} }", interfaces, `class C : B(), ${names("I", 400)} {`, "    fun g() { m() }", "}");
    expect(ktFrom(response, "Method:p.C.g")).toEqual(["Method:p.C.g -> Method:p.B.m [heuristic]"]);
  });
});

describe("overloads past the cap of one Java type", () => {
  const unary = (count: number): string => Array.from({ length: count }, (_, at) => `  void f(int a${String(at)}) {}\n`).join("");
  const constructors = (count: number): string => Array.from({ length: count }, (_, at) => `  A(int a${String(at)}) {}\n`).join("");

  it("a method: the call that matches only one of the overloads that were read is proven when none was dropped", async () => {
    const response = await javaRun(`package p;\nclass A {\n${unary(255)}  void f(int a, int b) {}\n  void g() { f(1, 2); }\n}\n`);
    expect(javaEdges(response, "CALLS").filter((line) => line.startsWith("p.A.g ->"))).toEqual(["p.A.g -> p.A.f verified"]);
  });

  it("a method: an overload past the cap may be the one the call picks", async () => {
    const response = await javaRun(`package p;\nclass A {\n${unary(255)}  void f(int a, int b) {}\n  void f(String a, String b) {}\n  void g() { f(1, 2); }\n}\n`);
    expect(javaEdges(response, "CALLS").filter((line) => line.startsWith("p.A.g ->"))).toEqual(["p.A.g -> p.A.f heuristic"]);
  });

  it("a method of a superclass: the type that holds the overloads is open for its subclasses", async () => {
    const response = await javaRun("package p;\nclass A extends B {\n  void g() { f(1); }\n}\n", { "p/B.java": `package p;\nclass B {\n${unary(255)}  void f(int a, int b) {}\n  void f(String a, String b) {}\n}\n` });
    expect(javaEdges(response, "CALLS").filter((line) => line.startsWith("p.A.g ->")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a constructor: construction is proven when every constructor was read", async () => {
    const response = await javaRun(`package p;\nclass A {\n${constructors(255)}  A(int a, int b) {}\n}\nclass U { void g() { new A(1, 2); } }\n`);
    const lines = javaEdges(response, "CALLS").filter((line) => line.startsWith("p.U.g ->"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.endsWith(" verified"))).toBe(true);
  });

  it("a constructor: a constructor past the cap may be the one the call picks", async () => {
    const response = await javaRun(`package p;\nclass A {\n${constructors(255)}  A(int a, int b) {}\n  A(String a, String b) {}\n}\nclass U { void g() { new A(1, 2); } }\n`);
    const lines = javaEdges(response, "CALLS").filter((line) => line.startsWith("p.U.g ->"));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => !line.endsWith(" verified"))).toBe(true);
  });
});

describe("parameters past the cap of one Kotlin function", () => {
  const parameters = (count: number): string => Array.from({ length: count }, (_, at) => `a${String(at)}: Int`).join(", ");
  const arguments_ = (count: number): string => Array.from({ length: count }, () => "1").join(", ");

  it("512 parameters are all read", async () => {
    const response = await ktRun("package p", `fun f(${parameters(512)}) {}`, `fun g() { f(${arguments_(512)}) }`);
    expect(ktFrom(response, "Function:p.g")).toEqual(["Function:p.g -> Function:p.f [verified]"]);
  });

  it("513 parameters: the arity is not the one of the declaration", async () => {
    const response = await ktRun("package p", `fun f(${parameters(513)}) {}`, `fun g() { f(${arguments_(512)}) }`);
    expect(ktFrom(response, "Function:p.g").every((line) => !line.endsWith("[verified]"))).toBe(true);
  });
});

describe("enclosing scopes past the search of a Kotlin variable", () => {
  const nest = (depth: number): string[] => [
    "package p",
    "class Other {",
    "    fun d(msg: String) {}",
    "}",
    "object Log {",
    "    fun d(msg: String) {}",
    "}",
    "fun f() {",
    "    val Log = Other()",
    ...Array.from({ length: depth }, () => "    run {"),
    "        Log.d(\"x\")",
    ...Array.from({ length: depth }, () => "    }"),
    "}",
  ];

  it("a variable 100 scopes out is found: the call is on the variable", async () => {
    const response = await ktRun(...nest(100));
    expect(ktFrom(response, "Function:p.f").filter((line) => line.includes("Log.d"))).toEqual([]);
  });

  it("a variable 300 scopes out is not read, and is not told from the object", async () => {
    const response = await ktRun(...nest(300));
    expect(ktFrom(response, "Function:p.f").filter((line) => line.includes("Log.d")).every((line) => !line.endsWith("[verified]"))).toBe(true);
  });
});
