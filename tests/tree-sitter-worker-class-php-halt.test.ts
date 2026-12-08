/**
 * PHP `__halt_compiler()` ends the code of the file (PHP manual, "__halt_compiler": it halts the execution of the compiler, which is useful to embed data in a script such as
 * installation files; the data starts at `__COMPILER_HALT_OFFSET__`). What follows the statement is data, never declared, called or imported, whether or not a `?>` and a new
 * `<?php` follow it. The manual also says it can only be used from the outermost scope: in a function body or a braced namespace it is a compile error, not a halt.
 * - The statement is a bare `__halt_compiler()` (any ASCII case) with no argument, directly in the file (the grammar has no rule for it; it parses as a call).
 * - Everything before it is read as before: a call before the halt keeps its resolution, whatever the data after it looks like.
 * - The other texts of a PHP file that are not code: inline HTML outside the tags, comments, strings, heredoc and nowdoc declare and call nothing.
 * Every claim is checked for the edges derived from the call (CALLS, CONTAINS, INHERITS, IMPLEMENTS and the rest), not for the call alone.
 */
import { describe, expect, it } from "vitest";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const run = async (files: Record<string, string>): Promise<BuiltResponse> => (await measureWork("php", Object.entries(files).map(([path, content]) => ({ path, content })))).response;
const edges = (response: BuiltResponse): string[] => response.edges.map((edge) => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`).sort();
/** The edges that name `text` and are not unresolved: a proven or heuristic claim about it. */
const claims = (response: BuiltResponse, text: string): string[] => edges(response).filter((edge) => edge.includes(text) && !edge.endsWith(" unresolved"));
const callsFrom = (response: BuiltResponse, caller: string): string[] => edges(response).filter((edge) => edge.startsWith(`CALLS ${caller} `));
const declared = (response: BuiltResponse, name: string): boolean => response.nodes.some((node) => node.qualifiedName === name && node.kind !== "UnknownExternal");

describe("PHP: nothing after __halt_compiler() is code", () => {
  it("a function declared after the halt is not called by the code before it", async () => {
    const response = await run({ "a.php": lines("<?php", "function run() { helper(); }", "__halt_compiler();", "function helper() {}") });
    expect(declared(response, "helper")).toBe(false);
    expect(claims(response, "helper")).toEqual([]);
  });

  it("the same with the closing tag and a new opening tag after the halt", async () => {
    const response = await run({ "a.php": lines("<?php", "function run() { helper(); }", "__halt_compiler() ?>", "<?php function helper() {}") });
    expect(declared(response, "helper")).toBe(false);
    expect(claims(response, "helper")).toEqual([]);
    const withSemicolon = await run({ "a.php": lines("<?php", "function run() { helper(); }", "__halt_compiler(); ?>", "<?php function helper() {}") });
    expect(declared(withSemicolon, "helper")).toBe(false);
  });

  it("a class declared after the halt declares no type, no member and no heritage edge", async () => {
    const response = await run({
      "a.php": lines("<?php", "interface Marker {}", "function run() { Payload::go(); }", "__halt_compiler();", "class Payload implements Marker { public static function go() {} }"),
    });
    expect(declared(response, "Payload")).toBe(false);
    expect(declared(response, "Payload.go")).toBe(false);
    expect(claims(response, "Payload")).toEqual([]);
  });

  it("a namespaced call falls back to the global function, not to a namespaced one that is data", async () => {
    const response = await run({
      "lib.php": lines("<?php", "function install() {}"),
      "installer.php": lines(
        "<?php",
        "namespace Setup;",
        "function main() { install(); Payload::run(); }",
        "main();",
        "__HALT_COMPILER(); ?>",
        "<?php namespace Setup; function install() {} class Payload { public static function run() {} }",
      ),
    });

    expect(declared(response, "Setup\\install")).toBe(false);
    expect(declared(response, "Setup\\Payload")).toBe(false);
    expect(claims(response, "Payload")).toEqual([]);
    expect(claims(response, "Setup\\install")).toEqual([]);
    expect(callsFrom(response, "Setup\\main").some((edge) => edge.endsWith("-> install verified"))).toBe(true);
  });

  it("the keyword is read in any ASCII case", async () => {
    for (const spelling of ["__halt_compiler", "__HALT_COMPILER", "__Halt_Compiler"]) {
      const response = await run({ "a.php": lines("<?php", "function run() { helper(); }", `${spelling}();`, "function helper() {}") });
      expect(declared(response, "helper")).toBe(false);
    }
  });

  it("control: the code before the halt keeps its edges, and data that is not valid PHP does not damage it", async () => {
    const response = await run({
      "a.php": `<?php\nfunction helper() {}\nfunction run() { helper(); }\n__halt_compiler();\n\u0001\u0002 {{{ ((( class X extends { function ?? endif;\n`,
    });
    expect(callsFrom(response, "run")).toEqual(["CALLS run -> helper verified"]);
  });
});

describe("PHP: a __halt_compiler() that is not the halt of the file", () => {
  it("in a function body it is a compile error (outermost scope only), so it halts nothing the worker reads", async () => {
    const response = await run({ "a.php": lines("<?php", "function run() { helper(); __halt_compiler(); }", "function helper() {}") });
    expect(declared(response, "helper")).toBe(true);
    expect(callsFrom(response, "run")).toContain("CALLS run -> helper verified");
  });

  it("in a braced namespace it is a compile error too", async () => {
    const response = await run({ "a.php": lines("<?php", "namespace A {", "function run() { helper(); }", "__halt_compiler();", "function helper() {}", "}") });
    expect(declared(response, "A\\helper")).toBe(true);
  });

  it("with an argument it is no halt", async () => {
    const response = await run({ "a.php": lines("<?php", "function run() { helper(); }", "__halt_compiler(1);", "function helper() {}") });
    expect(declared(response, "helper")).toBe(true);
  });

  it("written with a leading backslash it is a function name, not the keyword", async () => {
    const response = await run({ "a.php": lines("<?php", "function run() { helper(); }", "\\__halt_compiler();", "function helper() {}") });
    expect(declared(response, "helper")).toBe(true);
  });
});

describe("PHP: text of a file that is not code declares and calls nothing", () => {
  it("inline HTML, comments, strings, heredoc and nowdoc", async () => {
    const response = await run({
      "a.php": lines(
        "<html><body>function html() { helper(); } class H {}</body></html>",
        "<?php",
        "// function line() { helper(); }",
        "/* class C { function inComment() {} } */",
        "$s = 'function inString() { helper(); }';",
        "$d = \"class D { function inDouble() {} }\";",
        "$h = <<<TXT",
        "function inHeredoc() { helper(); }",
        "TXT;",
        "$n = <<<'TXT'",
        "class N { function inNowdoc() {} }",
        "TXT;",
        "?>",
        "<p>function afterTag() {}</p>",
        "<?php",
        "function helper() {}",
      ),
    });
    expect(response.nodes.map((node) => node.qualifiedName).filter((name) => /html|line|inComment|inString|inDouble|inHeredoc|inNowdoc|afterTag|^C$|^D$|^H$|^N$/.test(name))).toEqual([]);
    expect(edges(response).filter((edge) => edge.startsWith("CALLS"))).toEqual([]);
  });
});
