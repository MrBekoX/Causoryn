/**
 * The graph of a type is the type itself in front of the graphs of its supertypes (the class it extends, the traits it uses, the interfaces it implements), each kept once for the
 * supertype and shared by every type that has it. The answers that come from the graph (is a link in it not proven, does a trait adaptation lie in it, is it longer than the
 * scan that proves a call reads) are the answers of the supertypes put together, so they must be what a walk of the whole graph gives, for a type that has one supertype and for a type that has several:
 * - a supertype outside the request, or a trait adaptation, anywhere in the graph of a supertype is in the graph of the type;
 * - the scan is cut at 512 types of the union, and a type shared by two supertypes counts once.
 * Java (an interface next to the superclass) and PHP (a trait next to the parent) both build graphs this way; Kotlin shares the rules of Java, the shapes are the same.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";

const php = async (...lines: string[]): Promise<string[]> => phpLines(await analyzePhp([{ path: "src/a.php", content: ["<?php", ...lines, ""].join("\n") }]), "CALLS").filter((line) => line.startsWith("C.g ->"));
const java = async (...files: { path: string; content: string }[]): Promise<string[]> => javaLines(await analyzeJava(files), "CALLS").filter((line) => line.startsWith("p.C.g ->"));
const traits = (prefix: string, count: number): string => Array.from({ length: count }, (_, at) => `trait ${prefix}${String(at)} {}`).join("\n");
const uses = (prefix: string, count: number): string => Array.from({ length: count }, (_, at) => `${prefix}${String(at)}`).join(", ");

describe("PHP: a class that adds a trait to its parent has the graph of the parent behind it", () => {
  it("a closed graph proves the call", async () => {
    expect(await php("class B { public function m() {} }", "trait X {}", "class C extends B { use X; public function g() { $this->m(); } }")).toEqual(["C.g -> B.m verified"]);
  });

  it("a parent outside the request, above the parent, opens the graph of the subclass", async () => {
    const lines = await php("class B extends Elsewhere { public function m() {} }", "trait X {}", "class C extends B { use X; public function g() { $this->m(); } }");
    expect(lines).toEqual(["C.g -> B.m heuristic"]);
  });

  it("a trait that the added trait uses and that is outside the request opens it as well", async () => {
    const lines = await php("class B { public function m() {} }", "trait X { use Elsewhere; }", "class C extends B { use X; public function g() { $this->m(); } }");
    expect(lines).toEqual(["C.g -> B.m heuristic"]);
  });

  it("an adaptation of a trait `use` anywhere in the graph is in the graph of the subclass", async () => {
    const lines = await php(
      "trait P { public function m() {} }",
      "trait Q { public function m() {} }",
      "class B { use P, Q { P::m insteadof Q; } }",
      "trait X {}",
      "class C extends B { use X; public function g() { $this->m(); } }",
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.endsWith(" heuristic"))).toBe(true);
  });

  it("a parent whose graph holds 100 traits proves the call, with or without a trait of the subclass", async () => {
    const body = [traits("T", 100), `class B { use ${uses("T", 100)}; public function m() {} }`, "trait X {}"];
    expect(await php(...body, "class C extends B { public function g() { $this->m(); } }")).toEqual(["C.g -> B.m verified"]);
    expect(await php(...body, "class C extends B { use X; public function g() { $this->m(); } }")).toEqual(["C.g -> B.m verified"]);
  });

  it("a parent whose graph holds more than 512 traits does not prove the call, with or without a trait of the subclass", async () => {
    const body = [traits("T", 600), `class B { use ${uses("T", 600)}; public function m() {} }`, "trait X {}"];
    expect((await php(...body, "class C extends B { public function g() { $this->m(); } }")).every((line) => !line.endsWith(" verified"))).toBe(true);
    expect((await php(...body, "class C extends B { use X; public function g() { $this->m(); } }")).every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("a trait whose graph is part of the graph of the parent does not change the answer: the union counts each trait once", async () => {
    const parent = [traits("T", 300), `class B { use ${uses("T", 300)}; public function m() {} }`, `trait X { use ${uses("T", 300)}; }`];
    const alone = await php(...parent, "class C extends B { public function g() { $this->m(); } }");
    const added = await php(...parent, "class C extends B { use X; public function g() { $this->m(); } }");
    expect(added).toEqual(alone);
    expect(added).toHaveLength(1);
  });

  it("two supertypes of 300 traits each that share none are more than 512 types: the call is not proven", async () => {
    const lines = await php(traits("T", 300), traits("S", 300), `class B { use ${uses("T", 300)}; public function m() {} }`, `trait X { use ${uses("S", 300)}; }`, "class C extends B { use X; public function g() { $this->m(); } }");
    expect(lines.every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("an inheritance cycle through a trait is read without looping", async () => {
    const lines = await php("trait X { use Y; }", "trait Y { use X; }", "class B { use X; public function m() {} }", "class C extends B { use Y; public function g() { $this->m(); } }");
    expect(lines).toHaveLength(1);
  });
});

describe("Java: a class that implements an interface next to its superclass has the graph of both behind it", () => {
  const body = "void g() { m(); }";
  it("a closed graph proves the call", async () => {
    const lines = await java(
      { path: "p/B.java", content: "package p; class B { void m() {} }\n" },
      { path: "p/I.java", content: "package p; interface I {}\n" },
      { path: "p/C.java", content: `package p; class C extends B implements I { ${body} }\n` },
    );
    expect(lines).toEqual(["p.C.g -> p.B.m verified"]);
  });

  it("a superinterface outside the request opens the graph of the class", async () => {
    const lines = await java(
      { path: "p/B.java", content: "package p; class B { void m() {} }\n" },
      { path: "p/I.java", content: "package p; interface I extends java.io.Serializable {}\n" },
      { path: "p/C.java", content: `package p; class C extends B implements I { ${body} }\n` },
    );
    expect(lines).toEqual(["p.C.g -> p.B.m heuristic"]);
  });

  it("a superclass outside the request, above the superclass, opens it too", async () => {
    const lines = await java(
      { path: "p/B.java", content: "package p; class B extends Elsewhere { void m() {} }\n" },
      { path: "p/I.java", content: "package p; interface I {}\n" },
      { path: "p/C.java", content: `package p; class C extends B implements I { ${body} }\n` },
    );
    expect(lines).toEqual(["p.C.g -> p.B.m heuristic"]);
  });
});
