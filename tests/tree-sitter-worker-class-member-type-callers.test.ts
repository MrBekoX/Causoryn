/**
 * Java, Kotlin and PHP: the member-type lookup that the three languages share is tested once for each language that calls it, at the bounds of that language's names and with
 * that language's separator and nesting rules.
 * - Java keeps a declared simple name whole up to the qualified-name bound (512 characters), so a member type with a long name (201 to 512 characters) is found by its own name
 *   (JLS 6.4.1, 8.5: a member type, declared or inherited, hides a type of the same name that lies farther).
 * - Kotlin cuts a simple name at 200 characters and writes a digest after it; the written name is cut the same way, so it is the key as it stands and is never cut again.
 * - PHP has no member types and its namespace separator is a backslash: a class name written inside a class is never the member of that class, so a class `App\Foo` next to
 *   a namespace `App\Foo` does not bind the name `Bar` written in `Foo` to `App\Foo\Bar` (PHP manual, Namespaces: name resolution rules).
 */
import { afterAll, describe, expect, it } from "vitest";
import { concatenationIsKey, memberTypesNamed, nestedTypeOf, type MemberTypeIndex, type NestedTypeIndex } from "../adapters/jvm-php/src/worker/common/member-types.js";
import type { SymbolEntry } from "../adapters/jvm-php/src/worker/common/symbols.js";
import { boundedName } from "../adapters/jvm-php/src/worker/names.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const name = (length: number): string => `D${"x".repeat(length - 1)}`;
const callsFrom = (lines: readonly string[], caller: string): string[] => lines.filter((line) => line.startsWith(`${caller} -> `));
const verifiedTo = (lines: readonly string[], target: string): string[] => lines.filter((line) => line.includes(` -> ${target}`) && /\[?verified\]?$/u.test(line));

describe("Java: a member type with a long simple name is found by its own name", () => {
  const D = (length: number): string => name(length);

  it.each([150, 200, 201, 220, 250])("(%i characters) a member type hides the type of the package", async (length) => {
    const long = D(length);
    const response = await analyzeJava([
      { path: "p/A.java", content: [`package p; class ${long} { ${long}() {} static void f() {} }`, "class A {", `  static class ${long} { ${long}() {} static void f() {} }`, `  void g() { new ${long}(); ${long}.f(); }`, "}", ""].join("\n") },
    ]);
    const calls = callsFrom(javaLines(response, "CALLS"), "p.A.g");
    expect(calls).toEqual([`p.A.g -> p.A.${long}.${long} verified`, `p.A.g -> p.A.${long}.f verified`].sort());
  });

  it.each([150, 200, 201, 220, 250])("(%i characters) a member type that the class inherits hides the type of the package", async (length) => {
    const long = D(length);
    const response = await analyzeJava([
      { path: "p/A.java", content: [`package p; class ${long} { ${long}() {} }`, `class P { static class ${long} { ${long}() {} } }`, `class A extends P { void g() { new ${long}(); } }`, ""].join("\n") },
    ]);
    const calls = callsFrom(javaLines(response, "CALLS"), "p.A.g");
    expect(verifiedTo(calls, `p.${long}.`)).toEqual([]);
    expect(calls).toEqual([`p.A.g -> p.P.${long}.${long} verified`]);
  });

  it.each([150, 200, 201, 220, 250])("(%i characters) a member type of a local class hides the local class of the same name", async (length) => {
    const long = D(length);
    const response = await analyzeJava([
      { path: "p/A.java", content: [`package p; class A { void m() { class ${long} { ${long}() {} } class M { class ${long} { ${long}() {} } void g() { new ${long}(); } } } }`, ""].join("\n") },
    ]);
    const calls = response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.includes(".g")).map((edge) => `${edge.to.qualifiedName} ${edge.resolution}`);
    // The member of M is the nearer type: the constructor that the call reaches is the one of the member, never the one of the local class.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((line) => line.endsWith(" verified") && !line.includes(".M.") && !line.includes(".M("))).toEqual([]);
  });

  it.each([300, 508, 512, 513, 600])("a member type with a name of %i characters is never proven to be the farther type", async (length) => {
    const long = D(length);
    const response = await analyzeJava([
      { path: "p/A.java", content: [`package p; class ${long} { ${long}() {} static void f() {} }`, "class A {", `  static class ${long} { ${long}() {} static void f() {} }`, `  void g() { new ${long}(); ${long}.f(); }`, "}", ""].join("\n") },
    ]);
    const calls = callsFrom(javaLines(response, "CALLS"), "p.A.g");
    expect(verifiedTo(calls, `p.${long}.`)).toEqual([]);
  });

  it("control: a type of the package that no member type hides is the target of a long name", async () => {
    const long = D(220);
    const response = await analyzeJava([{ path: "p/A.java", content: [`package p; class ${long} { ${long}() {} static void f() {} }`, "class A {", `  void g() { new ${long}(); ${long}.f(); }`, "}", ""].join("\n") }]);
    expect(callsFrom(javaLines(response, "CALLS"), "p.A.g")).toEqual([`p.A.g -> p.${long}.${long} verified`, `p.A.g -> p.${long}.f verified`].sort());
  });
});

describe("Kotlin: a member type whose simple name the reader cut is the key as it stands", () => {
  const companion = (long: string, indent: string): string[] => [`${indent}class ${long} {`, `${indent}    companion object {`, `${indent}        fun make() {}`, `${indent}    }`, `${indent}}`];
  const source = (length: number, nested = true): string[] => {
    const long = name(length);
    return ["package p", ...companion(long, ""), "class A {", ...(nested ? companion(long, "    ") : []), "    fun f() {", `        ${long}.make()`, "    }", "}", ""];
  };

  it.each([100, 150])("a nested class of %i characters, with a companion object, hides the class of the package", async (length) => {
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: source(length).join("\n") }]);
    const long = name(length);
    expect(callsFrom(kotlinLines(response, "CALLS"), "Method:p.A.f")).toEqual([`Method:p.A.f -> Method:p.A.${long}.Companion.make [verified]`]);
  });

  it.each([190, 200, 201, 250, 300, 390])("a nested class whose name has %i characters is found, and is never taken for the class of the package", async (length) => {
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: source(length).join("\n") }]);
    const calls = callsFrom(kotlinLines(response, "CALLS"), "Method:p.A.f");
    expect(verifiedTo(calls, `Method:p.${name(length)}`)).toEqual([]);
    // The reader cuts a declared name at 200 characters; the call finds the nested class under the cut form and goes through its companion object.
    expect(calls).toEqual([`Method:p.A.f -> Method:p.A.${boundedName(name(length), 200)}.Companion.make [verified]`]);
  });

  // A callee longer than the reader keeps (400 characters) is named by its last member only: no class is proven.
  it.each([401, 513, 600])("a nested class whose written name has %i characters is never proven to be the class of the package", async (length) => {
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: source(length).join("\n") }]);
    expect(verifiedTo(callsFrom(kotlinLines(response, "CALLS"), "Method:p.A.f"), `Method:p.${name(length)}`)).toEqual([]);
  });

  it.each([201, 250, 300])("(%i characters) a nested object is found by its own name, from inside the class and through the outer name", async (length) => {
    const long = name(length);
    const lines = ["package p", "class C {", `    object ${long} {`, "        fun make() {}", "    }", "    object O {", `        object ${long} {`, "            fun make() {}", "        }", "    }", "    fun f() {", `        ${long}.make()`, `        O.${long}.make()`, "    }", "}", ""];
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: lines.join("\n") }]);
    const kept = boundedName(long, 200);
    expect(callsFrom(kotlinLines(response, "CALLS"), "Method:p.C.f")).toEqual([`Method:p.C.f -> Method:p.C.${kept}.make [verified]`, `Method:p.C.f -> Method:p.C.O.${kept}.make [verified]`].sort());
  });

  it("a cut name in a long package is still never proven to be the class of the package", async () => {
    const pkg = Array.from({ length: 6 }, (_unused, at) => `s${String(at)}${"x".repeat(68)}`).join(".");
    const long = name(250);
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/p/A.kt", content: [`package ${pkg}`, ...companion(long, ""), "class A {", ...companion(long, "    "), "    fun f() {", `        ${long}.make()`, "    }", "}", ""].join("\n") },
    ]);
    expect(kotlinLines(response, "CALLS").filter((line) => line.endsWith("[verified]") && line.includes(`${pkg}.${long.slice(0, 20)}`) && !line.includes(".A."))).toEqual([]);
  });

  it("control: a class of the package that no nested class hides is the target of a name of 150 characters", async () => {
    const response = await kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: source(150, false).join("\n") }]);
    expect(callsFrom(kotlinLines(response, "CALLS"), "Method:p.A.f")).toEqual([`Method:p.A.f -> Method:p.${name(150)}.Companion.make [verified]`]);
  });
});

describe("PHP: a class name written in a class is never read as a member of that class", () => {
  const A = (...body: string[]): string => ["<?php", "namespace App;", ...body, ""].join("\n");

  it("both: a class App\\Foo next to the namespace App\\Foo binds Bar to App\\Bar", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: A("class Foo { public function g() { Bar::m(); new Bar(); } }", "class Bar { public static function m() {} }") },
      { path: "src/b.php", content: ["<?php", "namespace App\\Foo;", "class Bar { public static function m() {} }", ""].join("\n") },
    ]);
    const calls = callsFrom(phpLines(response, "CALLS"), "App\\Foo.g");
    expect(calls.filter((line) => line.includes("App\\Foo\\Bar"))).toEqual([]);
    expect(calls).toContain("App\\Foo.g -> App\\Bar.m verified");
  });

  it("imported: a use statement binds Bar before anything in the namespace App\\Foo", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: A("use Other\\Bar;", "class Foo { public function g() { Bar::m(); } }") },
      { path: "src/b.php", content: ["<?php", "namespace App\\Foo;", "class Bar { public static function m() {} }", ""].join("\n") },
      { path: "src/c.php", content: ["<?php", "namespace Other;", "class Bar { public static function m() {} }", ""].join("\n") },
    ]);
    const calls = callsFrom(phpLines(response, "CALLS"), "App\\Foo.g");
    expect(calls.filter((line) => line.includes("App\\Foo\\Bar"))).toEqual([]);
    expect(calls).toEqual(["App\\Foo.g -> Other\\Bar.m verified"]);
  });

  it("only-sub: the class exists only in the namespace App\\Foo, so the name written in Foo is not found in App", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: A("class Foo { public function g() { Bar::m(); } }") },
      { path: "src/b.php", content: ["<?php", "namespace App\\Foo;", "class Bar { public static function m() {} }", ""].join("\n") },
    ]);
    const calls = callsFrom(phpLines(response, "CALLS"), "App\\Foo.g");
    expect(calls.filter((line) => line.includes("App\\Foo\\Bar"))).toEqual([]);
    expect(calls.every((line) => !line.endsWith(" verified"))).toBe(true);
  });

  it("closure and arrow function: the same name resolution as the method that holds them", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: A("class Bar { public static function m() {} }", "class Foo { public function g() { $f = function () { Bar::m(); }; $h = fn() => Bar::m(); } }") },
      { path: "src/b.php", content: ["<?php", "namespace App\\Foo;", "class Bar { public static function m() {} }", ""].join("\n") },
    ]);
    const calls = callsFrom(phpLines(response, "CALLS"), "App\\Foo.g");
    expect(calls.filter((line) => line.includes("App\\Foo\\Bar"))).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("a name written with a namespace is read from the current namespace, not from the class", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: A("class Foo { public function g() { Sub\\Bar::m(); } }") },
      { path: "src/b.php", content: ["<?php", "namespace App\\Sub;", "class Bar { public static function m() {} }", ""].join("\n") },
      { path: "src/c.php", content: ["<?php", "namespace App\\Foo\\Sub;", "class Bar { public static function m() {} }", ""].join("\n") },
    ]);
    expect(callsFrom(phpLines(response, "CALLS"), "App\\Foo.g")).toEqual(["App\\Foo.g -> App\\Sub\\Bar.m verified"]);
  });

  it("a trait and a parent named like a class of the namespace of the class are read the same way", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: A("class Base { public function m() {} }", "class Foo extends Base { public function g() { $this->m(); } }") },
      { path: "src/b.php", content: ["<?php", "namespace App\\Foo;", "class Base { public function m() {} }", ""].join("\n") },
    ]);
    expect(callsFrom(phpLines(response, "CALLS"), "App\\Foo.g")).toEqual(["App\\Foo.g -> App\\Base.m verified"]);
  });
});

describe("the shared member-type helper, once per calling language", () => {
  const owner = { symbol: { qualifiedName: "p.A", kind: "Class" }, file: { path: "p/A" } } as unknown as SymbolEntry;
  const typeEntry = (qualifiedName: string): SymbolEntry => ({ symbol: { qualifiedName, kind: "Class", parent: "p.A" }, file: { path: "p/A" } }) as unknown as SymbolEntry;
  /** An index that records what the helper asks it for; `types` are the qualified names that exist. */
  function fake(language: string, types: readonly string[] = []): { index: NestedTypeIndex; asked: string[] } {
    const asked: string[] = [];
    const index: NestedTypeIndex = {
      // The separator is what the index of the language is built with: a backslash for PHP, a dot for the others.
      settings: { language, separator: language === "php" ? "\\" : "." } as NestedTypeIndex["settings"],
      lookupTypes: (key) => {
        asked.push(`key ${key}`);
        return types.includes(key) ? [typeEntry(key)] : [];
      },
      membersOf: (ownerName, member) => {
        asked.push(`link ${ownerName} ${member}`);
        return [];
      },
      typeAt: (key) => {
        asked.push(`key ${key}`);
        return types.includes(key) ? { kind: "inset", entry: typeEntry(key), others: [] } : undefined;
      },
      memberTypeAt: (_owner, member) => {
        asked.push(`member ${member}`);
        return undefined;
      },
    };
    return { index, asked };
  }

  it("Java: a simple name of 201 to 512 characters is a direct key when the concatenation fits, and a link lookup under the same name when it does not", () => {
    const fits = name(300);
    const fitting = fake("java", [`p.A.${fits}`]);
    expect(memberTypesNamed(fitting.index as MemberTypeIndex, owner, fits)).toHaveLength(1);
    expect(fitting.asked).toEqual([`key p.A.${fits}`]);
    const long = name(510);
    const linked = fake("java");
    memberTypesNamed(linked.index, owner, long);
    expect(linked.asked).toEqual([`link p.A ${long}`]);
    expect(concatenationIsKey("java", "p.A", name(508))).toBe(true);
    expect(concatenationIsKey("java", "p.A", name(509))).toBe(false);
  });

  it("Java: a name that a reader cut is looked up as it stands, never cut a second time", () => {
    const cut = boundedName(name(700), 512);
    const linked = fake("java");
    memberTypesNamed(linked.index, owner, cut);
    expect(linked.asked).toEqual([`link p.A ${cut}`]);
  });

  it("Kotlin: a simple name of 200 characters is a direct key, a name cut at 200 is looked up as it stands, and a written name of 201 or more is found under the cut form", () => {
    const whole = name(200);
    const direct = fake("kotlin", [`p.A.${whole}`]);
    expect(memberTypesNamed(direct.index, owner, whole)).toHaveLength(1);
    expect(direct.asked).toEqual([`key p.A.${whole}`]);
    const cut = boundedName(name(300));
    const linked = fake("kotlin");
    memberTypesNamed(linked.index, owner, cut);
    expect(linked.asked).toEqual([`link p.A ${cut}`]);
    for (const length of [201, 250, 300, 508]) {
      const written = name(length);
      const raw = fake("kotlin");
      memberTypesNamed(raw.index, owner, written);
      expect(raw.asked).toEqual([`link p.A ${boundedName(written, 200)}`]);
    }
    expect(concatenationIsKey("kotlin", "p.A", name(200))).toBe(true);
    expect(concatenationIsKey("kotlin", "p.A", name(201))).toBe(false);
    expect(concatenationIsKey("java", "p.A", name(201))).toBe(true);
  });

  it("Kotlin: the dot separates the segments of a qualified name", () => {
    const nested = fake("kotlin", ["p.A.B.C"]);
    expect(nestedTypeOf(nested.index, owner, "B.C", owner)?.kind).toBe("inset");
    expect(nested.asked).toEqual(["key p.A.B.C"]);
  });

  it("PHP: there are no member types, whatever the separator and the names of the namespace are", () => {
    const php = fake("php", ["p.A.Bar", "p.A\Bar", "App\Foo\Bar"]);
    const classOfNamespace = { symbol: { qualifiedName: "App\Foo", kind: "Class" }, file: { path: "p/A" } } as unknown as SymbolEntry;
    expect(memberTypesNamed(php.index, classOfNamespace, "Bar")).toEqual([]);
    expect(nestedTypeOf(php.index, classOfNamespace, "Bar", classOfNamespace)).toBeUndefined();
    expect(nestedTypeOf(php.index, owner, "Sub\Bar", owner)).toBeUndefined();
    expect(php.asked).toEqual([]);
  });
});
