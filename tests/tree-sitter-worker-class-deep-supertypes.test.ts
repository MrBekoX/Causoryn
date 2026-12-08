/**
 * The supertypes of a class are read from the outermost enclosing class in, one class at a time, so a class nested hundreds of levels deep never makes the reading recurse
 * as deep as the nesting. What the nesting gives is the same at every depth: a member type that an enclosing class inherits is read by the classes inside it, and a request
 * with 450 or 5,000 levels is answered (`ready` or `partial`), never failed.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { analyzePhp } from "./fixtures/php/harness.js";
import { KotlinSession } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const nest = (depth: number, open: (at: number) => string, inner: string, close: string): string => Array.from({ length: depth }, (_unused, at) => open(at)).join("") + inner + close.repeat(depth);

describe("Java: a member type inherited by an enclosing class is read from the classes inside it", () => {
  const source = (depth: number): string =>
    `package p; class E { static class Mem { Mem() {} } } class A { void m() { ${nest(depth, (at) => `class L${String(at)} extends E { void g() { `, "new Mem();", "} } ")} } }\n`;

  it.each([1, 12, 20])("%i nested local classes that each extend the class: the constructor of the member type is the target", async (depth) => {
    const response = await analyzeJava([{ path: "p/A.java", content: source(depth) }]);
    expect(response.status).toBe("ready");
    expect(javaEdgeLines(response, "CALLS").filter((line) => line.endsWith("-> p.E.Mem.Mem verified"))).toHaveLength(1);
  });

  it("a local class that does not extend the class, inside one that does, reads the member type through the class around it", async () => {
    const content = "package p; class E { static class Mem { Mem() {} } } class A { void m() { class L0 extends E { void g() { class L1 { void h() { new Mem(); } } } } } }\n";
    const response = await analyzeJava([{ path: "p/A.java", content }]);
    expect(javaEdgeLines(response, "CALLS").filter((line) => line.endsWith("-> p.E.Mem.Mem verified"))).toHaveLength(1);
  });

  it.each([450, 5000])("%i levels: the request is answered, and no error status", async (depth) => {
    const response = await analyzeJava([{ path: "p/A.java", content: source(depth) }]);
    expect(["ready", "partial"]).toContain(response.status);
  }, 60_000);
});

describe("Kotlin: classes nested hundreds of levels deep that each extend a class are answered", () => {
  it.each([12, 450, 5000])("%i levels", async (depth) => {
    const content = `package p\nopen class E { class Mem }\nclass A {\n  fun m() {\n${nest(depth, (at) => `    class L${String(at)} : E() {\n`, "    val x = Mem()\n", "}\n")}  }\n}\n`;
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content }]);
    expect(["ready", "partial"]).toContain(response.status);
  }, 60_000);
});

describe("PHP: anonymous classes nested hundreds of levels deep that each extend a class are answered", () => {
  it.each([12, 450, 5000])("%i levels", async (depth) => {
    const content = `<?php\nclass B { public function f() {} }\nclass A { public function m() { ${nest(depth, () => "new class extends B { public function h() { ", "$this->f();", "} }; ")} } }\n`;
    const response = await analyzePhp([{ path: "src/a.php", content }]);
    expect(["ready", "partial"]).toContain(response.status);
  }, 60_000);
});
