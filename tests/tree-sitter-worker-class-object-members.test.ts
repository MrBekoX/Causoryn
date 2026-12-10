/**
 * Java, Kotlin and PHP: the members that every type has without declaring them.
 * - Java: every class has the methods of `Object` as members, the protected `clone` and `finalize` included (JLS 4.3.2, 8.2). A member method of the name shadows a single or an
 *   on-demand static import of the name (JLS 6.4.1, 15.12.1: the innermost class that has a member of the name is the one searched), so a call `clone()` in a class is the
 *   method of `Object` and never the static method that an interface of the request declares under the same name. An interface has the public methods only: the protected
 *   `Object` methods are not members of an interface (JLS 9.2), so in an interface the static import supplies the name.
 * - Kotlin: every class, interface and object has the members of `Any` (`equals`, `hashCode`, `toString`), and a member of an implicit receiver binds before an imported top-level
 *   function or an extension (Kotlin specification, Overload resolution: Call without an explicit receiver).
 * - PHP has no universal root class: a class has only the members it declares, inherits or takes from a trait, and a function call never reads the members of a class.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const W = { path: "p/W.java", content: "package p; public interface W { static void finalize() { } static Object clone() { return null; } }\n" };
const calls = async (...files: { path: string; content: string }[]): Promise<string[]> => javaLines(await analyzeJava(files), "CALLS").filter((line) => line.startsWith("p.A."));
const importedAndVerified = (lines: readonly string[]): string[] => lines.filter((line) => line.includes("-> p.W.") && line.endsWith(" verified"));

describe("Java: the methods of Object are members of a class, so they shadow a static import of the name", () => {
  const body = "try { clone(); finalize(); } catch (Throwable t) { }";

  it("a single static import of clone and finalize", async () => {
    const lines = await calls(W, { path: "p/A.java", content: `package p; import static p.W.finalize; import static p.W.clone; public class A { void m() { ${body} } }\n` });
    expect(importedAndVerified(lines)).toEqual([]);
    expect(lines.filter((line) => line.startsWith("p.A.m -> "))).toEqual(["p.A.m -> clone unresolved", "p.A.m -> finalize unresolved"]);
  });

  it("a static import on demand", async () => {
    const lines = await calls(W, { path: "p/A.java", content: `package p; import static p.W.*; public class A { void m() { ${body} } }\n` });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("the call is in an inner class (the inner class has the members of Object itself)", async () => {
    const lines = await calls(W, { path: "p/A.java", content: "package p; import static p.W.*; public class A { class I { void m() { try { clone(); } catch (Throwable t) { } } } }\n" });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("the call is in an anonymous class", async () => {
    const lines = await calls(W, { path: "p/A.java", content: "package p; import static p.W.*; public class A { void m() { new Object() { void h() { try { clone(); } catch (Throwable t) { } } }.h(); } }\n" });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("an enum", async () => {
    const lines = await calls(W, { path: "p/A.java", content: "package p; import static p.W.clone; public enum A { X; void m() { try { clone(); } catch (Throwable t) { } } }\n" });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("a record", async () => {
    const lines = await calls(W, { path: "p/A.java", content: `package p; import static p.W.*; public record A(int x) { void m() { ${body} } }\n` });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("a class whose superclass is in the request and declares neither", async () => {
    const lines = await calls(W, { path: "p/B.java", content: "package p; public class B { }\n" }, { path: "p/A.java", content: `package p; import static p.W.*; public class A extends B { void m() { ${body} } }\n` });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("control: an interface has no clone or finalize, so the static import supplies the name", async () => {
    const lines = await calls({ path: "p/W.java", content: "package p; public interface W { static Object clone() { return null; } }\n" }, { path: "p/A.java", content: "package p; import static p.W.clone; public interface A { default void m() { clone(); } }\n" });
    expect(lines).toEqual(["p.A.m -> p.W.clone verified"]);
  });

  it("control: a method of the name that the class declares is the one called", async () => {
    const lines = await calls(
      { path: "p/W.java", content: "package p; public interface W { static Object clone() { return null; } }\n" },
      { path: "p/A.java", content: "package p; import static p.W.clone; public class A { protected Object clone() { return null; } void m() { clone(); } }\n" },
    );
    expect(lines).toEqual(["p.A.m -> p.A.clone verified"]);
  });

  it("control: a name that Object does not have is still supplied by the static import", async () => {
    const lines = await calls({ path: "p/W.java", content: "package p; public interface W { static void helper() { } }\n" }, { path: "p/A.java", content: "package p; import static p.W.helper; public class A { void m() { helper(); } }\n" });
    expect(lines).toEqual(["p.A.m -> p.W.helper verified"]);
  });

  it("a public method of Object is a member of an interface too (JLS 9.2): `hashCode()` in an interface is not the import", async () => {
    const lines = await calls({ path: "p/W.java", content: "package p; public interface W { static int hashCode() { return 1; } }\n" }, { path: "p/A.java", content: "package p; import static p.W.hashCode; public interface A { default void m() { hashCode(); } }\n" });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("only the arity of the method of Object is hidden: `equals()` with no argument is still the import, `equals(x)` is Object's", async () => {
    const zero = await calls({ path: "p/W.java", content: "package p; public interface W { static boolean equals() { return true; } }\n" }, { path: "p/A.java", content: "package p; import static p.W.equals; public class A { void m() { equals(); } }\n" });
    expect(zero).toEqual(["p.A.m -> p.W.equals verified"]);
    const one = await calls({ path: "p/W.java", content: "package p; public interface W { static boolean equals(Object o) { return true; } }\n" }, { path: "p/A.java", content: "package p; import static p.W.equals; public class A { void m() { equals(null); } }\n" });
    expect(importedAndVerified(one)).toEqual([]);
  });

  it("`wait(long)` and `notify()` are members of every class", async () => {
    const lines = await calls({ path: "p/W.java", content: "package p; public interface W { static void wait(long x) { } static void notify() { } }\n" }, { path: "p/A.java", content: "package p; import static p.W.*; public class A { void m() { try { wait(1); notify(); } catch (Exception e) { } } }\n" });
    expect(importedAndVerified(lines)).toEqual([]);
  });

  it("a static nested class and a local record have the members of Object themselves", async () => {
    const nested = await calls({ path: "p/W.java", content: "package p; public interface W { static String toString() { return \"\"; } }\n" }, { path: "p/A.java", content: "package p; import static p.W.toString; public class A { static class N { void m() { toString(); } } }\n" });
    expect(importedAndVerified(nested)).toEqual([]);
    const local = await calls({ path: "p/W.java", content: "package p; public interface W { static String toString() { return \"\"; } }\n" }, { path: "p/A.java", content: "package p; import static p.W.toString; public class A { void m() { record R(int x) { void h() { toString(); } } } }\n" });
    expect(importedAndVerified(local)).toEqual([]);
  });

  it("a class with a supertype outside the request has the members of Object too", async () => {
    const lines = await calls(W, { path: "p/A.java", content: "package p; import static p.W.clone; public abstract class A extends java.util.ArrayList<String> { void m() { clone(); } }\n" });
    expect(importedAndVerified(lines)).toEqual([]);
  });
});

describe("Kotlin: the members of Any are members of every type, so they bind before an imported top-level function", () => {
  const LIB = { path: "src/main/kotlin/p/lib/L.kt", content: ["package p.lib", "fun toString(): String = \"lib\"", "fun hashCode(): Int = 1", "fun equals(other: Any?): Boolean = true", "fun toString(x: Int): String = \"lib\"", ""].join("\n") };
  const callsOf = async (...lines: string[]): Promise<string[]> =>
    kotlinLines(await kotlin.analyze([LIB, { path: "src/main/kotlin/p/B.kt", content: [...lines, ""].join("\n") }]), "CALLS")
      .map((line) => line.replace(/\([^)]*\)/gu, ""))
      .filter((line) => line.startsWith("Method:p.B.m ->"));
  const callsOfIn = async (caller: string, ...lines: string[]): Promise<string[]> =>
    kotlinLines(await kotlin.analyze([LIB, { path: "src/main/kotlin/p/B.kt", content: [...lines, ""].join("\n") }]), "CALLS")
      .map((line) => line.replace(/\([^)]*\)/gu, ""))
      .filter((line) => line.startsWith(`Method:${caller} ->`) || line.startsWith(`Function:${caller} ->`));
  const toLib = (lines: readonly string[]): string[] => lines.filter((line) => line.includes("-> Function:p.lib.") && !line.endsWith("[unresolved]"));

  it("a class: toString(), hashCode() and equals(x) are the members of Any", async () => {
    const lines = await callsOf("package p", "import p.lib.toString", "import p.lib.hashCode", "import p.lib.equals", "class B {", "    fun m() {", "        toString()", "        hashCode()", "        equals(null)", "    }", "}");
    expect(toLib(lines)).toEqual([]);
  });

  it("an interface and an object have them too", async () => {
    expect(toLib(await callsOf("package p", "import p.lib.toString", "interface B {", "    fun m() {", "        toString()", "    }", "}"))).toEqual([]);
    expect(toLib(await callsOf("package p", "import p.lib.toString", "object B {", "    fun m() {", "        toString()", "    }", "}"))).toEqual([]);
  });

  it("a star import does not bring a function that a member of Any hides", async () => {
    expect(toLib(await callsOf("package p", "import p.lib.*", "class B {", "    fun m() {", "        toString()", "    }", "}"))).toEqual([]);
  });


  it("a nested class, a companion object, an extension function and an enum have them too", async () => {
    expect(toLib(await callsOfIn("p.B.N.m", "package p", "import p.lib.toString", "class B {", "    class N {", "        fun m() {", "            toString()", "        }", "    }", "}"))).toEqual([]);
    expect(toLib(await callsOfIn("p.B.Companion.m", "package p", "import p.lib.hashCode", "class B {", "    companion object {", "        fun m() {", "            hashCode()", "        }", "    }", "}"))).toEqual([]);
    expect(toLib(await callsOfIn("p.B;m", "package p", "import p.lib.toString", "class B", "fun B.m() {", "    toString()", "}"))).toEqual([]);
    expect(toLib(await callsOfIn("p.B.m", "package p", "import p.lib.toString", "enum class B {", "    X;", "    fun m() {", "        toString()", "    }", "}"))).toEqual([]);
  });

  it("a function of the same package is hidden by the member too", async () => {
    const lines = kotlinLines(await kotlin.analyze([{ path: "src/main/kotlin/p/L.kt", content: "package p\nfun toString(): String = \"lib\"\n" }, { path: "src/main/kotlin/p/B.kt", content: ["package p", "class B {", "    fun m() {", "        toString()", "    }", "}", ""].join("\n") }]), "CALLS").filter((line) => line.startsWith("Method:p.B.m ->"));
    expect(lines.filter((line) => line.includes("-> Function:p.toString") && !line.endsWith("[unresolved]"))).toEqual([]);
  });

  it("control: a top-level function that is not inside a type has no member of Any, so the import is the callee", async () => {
    const lines = await callsOfIn("p.m", "package p", "import p.lib.toString", "fun m() {", "    toString()", "}");
    expect(lines.filter((line) => line.includes("-> Function:p.lib.toString") && line.endsWith("[verified]"))).toHaveLength(1);
  });

  it("control: an overload with another number of arguments is not hidden by the member", async () => {
    const lines = await callsOf("package p", "import p.lib.toString", "class B {", "    fun m() {", "        toString(1)", "    }", "}");
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("p.lib.toString");
  });
});

describe("PHP: there is no universal root class", () => {
  it("a function that an import brings in is called, whatever the class declares or inherits", async () => {
    const response = await analyzePhp([
      { path: "src/a.php", content: ["<?php", "namespace App;", "use function Lib\\toString;", "use function Lib\\equals;", "class B {", "    public function m() {", "        toString();", "        equals(1);", "    }", "}", ""].join("\n") },
      { path: "src/b.php", content: ["<?php", "namespace Lib;", "function toString() {}", "function equals($x) {}", ""].join("\n") },
    ]);
    expect(phpLines(response, "CALLS").filter((line) => line.startsWith("App\\B.m ->"))).toEqual(["App\\B.m -> Lib\\equals verified", "App\\B.m -> Lib\\toString verified"]);
  });

  it("a call `$this->toString()` on a class that declares no such method is not found", async () => {
    const response = await analyzePhp([{ path: "src/a.php", content: ["<?php", "namespace App;", "class B {", "    public function m() {", "        $this->toString();", "    }", "}", ""].join("\n") }]);
    expect(phpLines(response, "CALLS").filter((line) => line.startsWith("App\\B.m ->") && line.endsWith(" verified"))).toEqual([]);
  });
});
