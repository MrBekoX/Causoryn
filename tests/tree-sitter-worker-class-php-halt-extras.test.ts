/**
 * PHP `__halt_compiler` with comments inside the statement. PHP's scanner drops comments before the parser sees a token (`T_COMMENT` and `T_DOC_COMMENT` are skipped by the lexer), so the
 * rule `T_HALT_COMPILER '(' ')' ';'` matches `__halt_compiler(/**\/);` and `__halt_compiler( # data\n);` as well as the bare spelling, and the lexer stops there (PHP manual,
 * `__halt_compiler`; Zend `zend_language_parser.y`, `top_statement: T_HALT_COMPILER '(' ')' ';'`). In tree-sitter a comment is an extra: a named node that can stand between any two tokens,
 * and it becomes a child of the `arguments` node when it is written between the parentheses. A halt is therefore decided by the arguments that are not extras.
 */
import { describe, expect, it } from "vitest";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import { measureWork } from "./fixtures/tree-sitter/work-meter.js";

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;
const run = async (files: Record<string, string>): Promise<BuiltResponse> => (await measureWork("php", Object.entries(files).map(([path, content]) => ({ path, content })))).response;
const edges = (response: BuiltResponse): string[] => response.edges.map((edge) => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`).sort();
const claims = (response: BuiltResponse, text: string): string[] => edges(response).filter((edge) => edge.includes(text) && !edge.endsWith(" unresolved"));
const declared = (response: BuiltResponse, name: string): boolean => response.nodes.some((node) => node.qualifiedName === name && node.kind !== "UnknownExternal");

const SPELLINGS: readonly (readonly [string, string])[] = [
  ["a block comment between the parentheses", "__halt_compiler(/**/);"],
  ["a block comment with text", "__halt_compiler(/* data */);"],
  ["a doc comment", "__halt_compiler(/** data */);"],
  ["a line comment with # and a newline", "__halt_compiler( # data follows\n);"],
  ["a line comment with //", "__halt_compiler( // data follows\n);"],
  ["comments before the open parenthesis", "__halt_compiler /**/ ( );"],
  ["comments before the semicolon", "__halt_compiler() /**/ ;"],
  ["comments between every token", "__halt_compiler /**/ ( /**/ ) /**/ ;"],
  ["two comments between the parentheses", "__halt_compiler( /* a */ # b\n /* c */ );"],
  ["any ASCII case", "__HALT_compiler(/**/);"],
];

describe("PHP: __halt_compiler with comments is the halt (the comment is an extra, never an argument)", () => {
  for (const [title, halt] of SPELLINGS) {
    it(`${title}: a function declared after it is data, and the call before it is not proven`, async () => {
      const response = await run({ "a.php": lines("<?php", "function run() { helper(); }", halt, "function helper() {}") });
      expect(declared(response, "helper")).toBe(false);
      expect(claims(response, "helper")).toEqual([]);
    });
  }

  it("the namespaced fallback of the reviewer: the unqualified call falls back to the global function, the data after the halt declares nothing", async () => {
    const response = await run({
      "lib.php": lines("<?php", "function install() {}"),
      "installer.php": lines("<?php", "namespace Setup;", "function main() { install(); Payload::run(); }", "main();", "__HALT_COMPILER(/**/); ?>", "<?php namespace Setup; function install() {} class Payload { public static function run() {} }"),
    });
    expect(declared(response, "Setup\\install")).toBe(false);
    expect(declared(response, "Setup\\Payload")).toBe(false);
    expect(claims(response, "Setup\\install")).toEqual([]);
    expect(edges(response).filter((edge) => edge.startsWith("CALLS Setup\\main ")).some((edge) => edge.endsWith("-> install verified"))).toBe(true);
  });

  it("a class and its edges declared after the halt are data too", async () => {
    const response = await run({
      "a.php": lines("<?php", "interface Marker {}", "function run() { Payload::go(); }", "__halt_compiler(/**/);", "class Payload implements Marker { public static function go() {} }"),
    });
    expect(declared(response, "Payload")).toBe(false);
    expect(claims(response, "Payload")).toEqual([]);
  });

  it("controls: an argument is no halt (PHP rejects it), and the facts before a commented halt are the ones of the bare halt", async () => {
    const withArgument = await run({ "a.php": lines("<?php", "function helper() {}", "function run() { helper(); }", "__halt_compiler(1);", "function other() {}") });
    expect(declared(withArgument, "other")).toBe(true);
    const bare = await run({ "a.php": lines("<?php", "function helper() {}", "function run() { helper(); }", "__halt_compiler();", "function other() {}") });
    const commented = await run({ "a.php": lines("<?php", "function helper() {}", "function run() { helper(); }", "__halt_compiler(/**/);", "function other() {}") });
    expect(edges(commented)).toEqual(edges(bare));
    expect(commented.nodes.map((node) => node.qualifiedName).sort()).toEqual(bare.nodes.map((node) => node.qualifiedName).sort());
  });
});
