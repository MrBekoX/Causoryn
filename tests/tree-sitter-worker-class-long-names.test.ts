/**
 * Java, Kotlin and PHP: a name that a reader cuts is unknown, never kept as if it were the name that was written. A cut name is still a stable key (two different long
 * names differ), but the parts that a lookup takes from it (the simple name of an import, the namespace, the head) are gone, so nothing is proven from them.
 * - An import, a namespace or a declaration with a cut name makes the file not fully analyzed, and the names of the file that it may have bound are not told from the
 *   names of the package (`OutlineFile.cut`, `OutlineFile.unreadableImport`); the global function that a PHP call falls to is capped the same way.
 * - A callee whose name was cut is not looked up under the cut name, and the call is not reported as absent.
 * - A long identifier is a referenced name like any other: the import on demand that brings in the file which declares it still gets its edge.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpLines } from "./fixtures/php/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";
import { isCutName } from "../adapters/jvm-php/src/worker/names.js";

const BS = "\\";
const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

/** A qualified PHP namespace of 567 characters, longer than the 512 that a qualified name keeps. */
const LONG_NS = `Vendor${BS}${Array.from({ length: 51 }, (_unused, at) => `Segment${String(at).padStart(2, "0")}x`).join(BS)}`;
/** A Java or Kotlin import of 1,280 characters, made of short segments. */
const LONG_PACKAGE = Array.from({ length: 40 }, (_unused, at) => `a${String(at).repeat(30)}`).join(".");

const verified = (lines: readonly string[]): string[] => lines.filter((line) => /(\[verified\]| verified)$/u.test(line));

describe("a cut name is recognized", () => {
  it("a name longer than a qualified name keeps, a cut name and a rejected name", () => {
    expect(isCutName("a".repeat(513))).toBe(true);
    expect(isCutName(`${"a".repeat(200)}...#0123456789ab`)).toBe(true);
    expect(isCutName("rejected-name#0123456789ab")).toBe(true);
  });

  it("control: a name of 512 characters and an ordinary name", () => {
    expect(isCutName("a".repeat(512))).toBe(false);
    expect(isCutName("App\\Models\\User")).toBe(false);
  });
});

describe("PHP: an import or a namespace with a cut name does not fall through to the namespace or the global function", () => {
  const BASE = [
    { path: "src/b.php", content: `<?php namespace A; class Kls { public static function m() {} }` },
    { path: "src/c.php", content: "<?php function helper() {}" },
  ];
  const calls = async (...files: { path: string; content: string }[]): Promise<string[]> => phpLines(await analyzePhp(files), "CALLS");

  it("a `use` and a `use function` of a name longer than 512 characters (trunc-import)", async () => {
    const lines = await calls(...BASE, { path: "src/a.php", content: `<?php namespace A; use ${LONG_NS}${BS}Kls; use function ${LONG_NS}${BS}helper; function g() { Kls::m(); helper(); }` });
    expect(verified(lines)).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a grouped `use` (trunc-group)", async () => {
    const lines = await calls(...BASE, { path: "src/a.php", content: `<?php namespace A; use ${LONG_NS}${BS}{Kls, function helper}; function g() { Kls::m(); helper(); }` });
    expect(verified(lines)).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a namespace longer than 512 characters that declares its own function (long-ns)", async () => {
    const lines = await calls(BASE[1] as { path: string; content: string }, { path: "src/a.php", content: `<?php namespace ${LONG_NS}; function helper() {} function g() { helper(); }` });
    expect(verified(lines)).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("control: a short namespace that declares its own function is proven", async () => {
    const lines = await calls(BASE[1] as { path: string; content: string }, { path: "src/a.php", content: "<?php namespace N; function helper() {} function g() { helper(); }" });
    expect(verified(lines).length).toBeGreaterThan(0);
  });

  it("control: a long but readable import (400 characters) behaves like a short one", async () => {
    const readable = `V${BS}${Array.from({ length: 40 }, (_unused, at) => `Seg${String(at).padStart(2, "0")}`).join(BS)}`;
    expect(readable.length).toBeLessThan(512);
    const lines = await calls(...BASE, { path: "src/a.php", content: `<?php namespace A; use ${readable}${BS}Kls; function g() { Kls::m(); }` });
    expect(verified(lines)).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
  });

  it("a callee whose name is longer than 200 characters is not reported as absent or proven", async () => {
    const name = "m".repeat(600);
    const lines = await calls({ path: "src/a.php", content: `<?php class K { public function ${name}() {} public function g() { $this->${name}(); } }` });
    expect(verified(lines)).toEqual([]);
    expect(lines.filter((line) => line.endsWith(" unresolved"))).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
  });
});

describe("Java: an import with a long name keeps the package type from being proven", () => {
  it("a single-type import of 1,280 characters shadows the type of the package", async () => {
    const response = await analyzeJava([
      { path: "p/A.java", content: `package p; import ${LONG_PACKAGE}.K; class A { void g() { new K(); } }\n` },
      { path: "p/K.java", content: "package p; class K { }\n" },
    ]);
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });

  it("control: a short import of an outside type", async () => {
    const response = await analyzeJava([
      { path: "p/A.java", content: "package p; import x.y.K; class A { void g() { new K(); } }\n" },
      { path: "p/K.java", content: "package p; class K { }\n" },
    ]);
    expect(verified(javaLines(response, "CALLS"))).toEqual([]);
  });

  it("an identifier longer than 128 characters is still a referenced name of an import on demand", async () => {
    const long = "M".repeat(200);
    const response = await analyzeJava([
      { path: `q/${long}.java`, content: `package q; public class ${long} { }\n` },
      { path: "p/A.java", content: `package p; import q.*; class A { ${long} f; }\n` },
    ]);
    expect(javaLines(response, "IMPORTS").filter((line) => line.startsWith("p/A.java ->"))).toHaveLength(1);
  });
});

describe("Kotlin: an import with a long name keeps the package type from being proven", () => {
  const response = (...files: { path: string; content: string }[]): ReturnType<typeof kotlin.analyze> => kotlin.analyze(files);

  it("an import of 1,280 characters", async () => {
    const result = await response(
      { path: "src/main/kotlin/p/A.kt", content: `package p\nimport ${LONG_PACKAGE}.K\nfun g() { K() }\n` },
      { path: "src/main/kotlin/p/K.kt", content: "package p\nclass K\n" },
    );
    expect(verified(kotlinLines(result, "CALLS"))).toEqual([]);
  });

  it("an import with a single segment of 600 characters", async () => {
    const result = await response(
      { path: "src/main/kotlin/p/A.kt", content: `package p\nimport ${"b".repeat(600)}.K\nfun g() { K() }\n` },
      { path: "src/main/kotlin/p/K.kt", content: "package p\nclass K\n" },
    );
    expect(verified(kotlinLines(result, "CALLS"))).toEqual([]);
  });

  it("an extension whose receiver type is 600 characters long does not hide the member of a farther receiver as a proof", async () => {
    const result = await response({
      path: "src/main/kotlin/p/A.kt",
      content: `package p\nclass H { fun g() {} }\nclass C : H() { inner class I { fun run() { g() } } }\nfun ${"L".repeat(600)}.g() {}\n`,
    });
    expect(verified(kotlinLines(result, "CALLS").filter((line) => line.includes("I.run")))).toEqual([]);
  });

  it("an identifier longer than 128 characters is still a referenced name of a star import", async () => {
    const long = "M".repeat(200);
    const result = await response(
      { path: `src/main/kotlin/q/${long}.kt`, content: `package q\nclass ${long}\n` },
      { path: "src/main/kotlin/p/A.kt", content: `package p\nimport q.*\nclass A { val f: ${long}? = null }\n` },
    );
    expect(kotlinLines(result, "IMPORTS").filter((line) => line.startsWith("File:src/main/kotlin/p/A.kt ->"))).toHaveLength(1);
  });
});
