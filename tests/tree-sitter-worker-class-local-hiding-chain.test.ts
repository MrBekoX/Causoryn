/**
 * A member type hides a local class of the same name throughout the scope of the local class (JLS 6.3, 6.4.1): in a class that is declared after the local class (and so
 * lies inside its scope), a member type of the name, declared or inherited, is nearer than the local class, and a supertype outside the request may declare one. The classes
 * around a read are many in a file that nests local classes, so the question is answered from a record kept for each class; the answers must be the ones a walk of every class
 * around the read gives, for the shapes that tell the classes apart:
 * - a member type of a class inside the scope hides the local class, one of a class outside it (declared before the local class, or around its declaration) does not;
 * - a member type that a class inherits from a superclass or an interface in the request hides it, and one that a supertype outside the request may declare makes the answer open;
 * - the nearest class that declares a member type of the name decides, however deep the chain, and the class that is read (Java: its own body, not its header) counts.
 * Kotlin has no inherited member types, and its local classes are hidden by the nested classifiers of the classes around only.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const BASE_WITH_K = { path: "p/B.java", content: "package p; class B { class K { K() {} } }\n" };
const BASE_EMPTY = { path: "p/E.java", content: "package p; class E { }\n" };
const I_WITH_K = { path: "p/I.java", content: "package p; interface I { class K { K() {} } }\n" };
const callsIn = async (files: { path: string; content: string }[]): Promise<string[]> => {
  const response = await analyzeJava(files);
  return javaLines(response, "CALLS")
    .map((line) => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, ""))
    .filter((line) => line.endsWith(" verified") || line.endsWith(" heuristic") || line.endsWith(" unresolved"))
    .sort();
};
const callsTo = (body: string, ...more: { path: string; content: string }[]): Promise<string[]> =>
  callsIn([{ path: "p/A.java", content: `package p; class A { void m() { ${body} } }\n` }, ...more]);
const bound = (lines: readonly string[]): string[] => lines.filter((line) => line.includes("K.K"));

describe("Java: which class around a read hides a local class", () => {
  it("a member type of a class inside the scope hides the local class: the read is the member's", async () => {
    const lines = await callsTo("class K { K() {} } class L { class K { K() {} } void g() { new K(); } }");
    expect(bound(lines)).toEqual(["p.A.m.L.g -> p.A.m.L.K.K verified"]);
  });

  it("the local class is still the one read where no class around the read declares a member type of the name", async () => {
    const lines = await callsTo("class K { K() {} } class L { void g() { new K(); } }");
    expect(bound(lines)).toEqual(["p.A.m.L.g -> p.A.m.K.K verified"]);
  });

  it("a member type of the class that holds the method lies outside the scope of the local class and does not hide it", async () => {
    const lines = await callsTo("class K { K() {} } class L { void g() { new K(); } }");
    const outside = await callsIn([{ path: "p/A.java", content: "package p; class A { class K { K() {} } void m() { class K { K() {} } class L { void g() { new K(); } } } }\n" }]);
    expect(bound(outside)).toEqual(["p.A.m.L.g -> p.A.m.K.K verified"]);
    expect(bound(lines)).toHaveLength(1);
  });

  it("a member type that the class inherits from its superclass hides it", async () => {
    const lines = await callsTo("class K { K() {} } class L extends B { void g() { new K(); } }", BASE_WITH_K);
    expect(bound(lines).filter((line) => line.endsWith(" verified"))).toEqual(["p.A.m.L.g -> p.B.K.K verified"]);
  });

  it("a member type that the class inherits from an interface hides it", async () => {
    const lines = await callsTo("class K { K() {} } class L implements I { void g() { new K(); } }", I_WITH_K);
    expect(bound(lines).filter((line) => line.endsWith(" verified"))).toEqual(["p.A.m.L.g -> p.I.K.K verified"]);
  });

  it("a superclass in the request that declares none leaves the local class the one read", async () => {
    const lines = await callsTo("class K { K() {} } class L extends E { void g() { new K(); } }", BASE_EMPTY);
    expect(bound(lines)).toEqual(["p.A.m.L.g -> p.A.m.K.K verified"]);
  });

  it("a superclass outside the request may declare a member type of the name: the read is not proven", async () => {
    const lines = await callsTo("class K { K() {} } class L extends java.util.ArrayList<String> { void g() { new K(); } }");
    expect(bound(lines)).toHaveLength(1);
    expect(bound(lines).filter((line) => line.endsWith(" verified"))).toEqual([]);
  });

  it("a local class that reads its own name inside its body is the class read", async () => {
    const lines = await callsTo("class K { K() {} void g() { new K(); } }");
    expect(bound(lines)).toEqual(["p.A.m.K.g -> p.A.m.K.K verified"]);
  });

  it("the nearest class that declares the member type decides, whatever lies between it and the read", async () => {
    const levels = 12;
    const open = Array.from({ length: levels }, (_, at) => `class L${String(at)} { ${at === 5 ? "class K { K() {} } " : ""}void g() { `).join("");
    const lines = await callsTo(`class K { K() {} } ${open}new K(); ${"} } ".repeat(levels)}`);
    expect(bound(lines)).toEqual(["p.A.m.L0.g.L1.g.L2.g.L3.g.L4.g.L5.g.L6.g.L7.g.L8.g.L9.g.L10.g.L11.g -> p.A.m.L0.g.L1.g.L2.g.L3.g.L4.g.L5.K.K verified"]);
  });

  it("a read from a class farther out than the one that declares the member type is the local class", async () => {
    const levels = 8;
    const open = Array.from({ length: levels }, (_, at) => `class L${String(at)} { ${at === 5 ? "class K { K() {} } " : ""}void g() { ${at === 2 ? "new K(); " : ""}`).join("");
    const lines = await callsTo(`class K { K() {} } ${open}${"} } ".repeat(levels)}`);
    expect(bound(lines)).toEqual(["p.A.m.L0.g.L1.g.L2.g -> p.A.m.K.K verified"]);
  });

  it("a member type that a farther class declares does not hide a local class declared after it", async () => {
    const lines = await callsTo("class L { class K { K() {} } void g() { class K { K() {} } new K(); } }");
    expect(bound(lines).filter((line) => line.includes("L.K.K"))).toEqual([]);
  });

  it("an enum has the member types of java.lang.Enum, so a read of one of its names in the enum is open", async () => {
    const lines = await callsTo("class EnumDesc { EnumDesc() {} } enum E { X; void g() { new EnumDesc(); } }");
    expect(lines.filter((line) => line.includes("EnumDesc.EnumDesc") && line.endsWith(" verified"))).toEqual([]);
  });
});

describe("Kotlin: a nested classifier of a class around a read hides a local class of the name", () => {
  const callsOf = async (...lines: string[]): Promise<string[]> => kotlinLines(await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]), "CALLS").map((line) => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, ""));

  it("the local class is the one read where the class around has no nested classifier of the name", async () => {
    const lines = await callsOf("package p", "class A {", "    fun m() {", "        class K {", "            fun go() {}", "        }", "        class L {", "            fun g() {", "                K().go()", "            }", "        }", "    }", "}");
    expect(lines.filter((line) => line.startsWith("Method:p.A.m.L.g ->") && line.endsWith("[verified]")).length).toBeGreaterThan(0);
  });

  it("a nested class of a local class that is declared after the local class hides it", async () => {
    const lines = await callsOf("package p", "class A {", "    fun m() {", "        class K {", "            fun go() {}", "        }", "        class L {", "            class K {", "                fun go() {}", "            }", "            fun g() {", "                K().go()", "            }", "        }", "    }", "}");
    expect(lines.filter((line) => line.startsWith("Method:p.A.m.L.g ->") && line.includes("p.A.m.K.go") && line.endsWith("[verified]"))).toEqual([]);
  });
});
