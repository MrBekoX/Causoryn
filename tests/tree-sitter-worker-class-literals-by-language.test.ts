/**
 * A string literal is read by the lexical rules of its language, or it is unknown. It is never the text as written.
 *
 * PHP (manual, Language reference, Types, Strings): a single-quoted string has two escapes, `\'` and `\\`, and any other backslash is itself. A double-quoted string decodes
 * `\n \r \t \v \e \f \\ \$ \"`, the octal `\[0-7]{1,3}` (a value above \377 wraps to one byte), the hexadecimal `\x[0-9A-Fa-f]{1,2}` and the code point `\u{H+}`; a backslash that starts
 * no escape stays. `$name`, `{$expr}` and `${name}` interpolate, so such a string has no value the worker can read. The values below were printed by php 8.3 (`bin2hex`).
 * A byte of 0x80 or more and a NUL byte are not one character of a path: the value is unknown.
 *
 * Java (JLS 3.10.5, 3.10.6, 3.10.7): the reader decodes no escape; a literal that holds a backslash is `dynamic`. A text block is `dynamic`. A unicode escape (JLS 3.3) is translated before
 * the lexer reads the file, so a literal that holds one is `dynamic` too, and the file is unreadable when the escape changes a token.
 *
 * Kotlin (specification, Lexical grammar, String literals; not checked with kotlinc): the escapes are `\t \b \n \r \' \" \\ \$` and `\uXXXX`; a template (`$name`, `${expr}`) is
 * not a literal. The reader decodes none of them (an `escape_sequence` makes the literal unknown) and reads every part of the literal, never a prefix of it.
 *
 * Every Java row is a valid program (javac 17); the PHP rows pass `php -l` (8.3).
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, names as javaNames } from "./fixtures/java/harness.js";
import { KotlinSession, names as kotlinNames } from "./fixtures/kotlin/session.js";
import { analyzePhp, names as phpNames } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const php = async (source: string): Promise<string[]> => phpNames(await analyzePhp([{ path: "routes/web.php", content: source }]), "Endpoint");
const route = (path: string, tail = ""): string => `<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::get(${path}, [\\App\\Ctl::class, 'index'])${tail};\n`;

describe("PHP: a path is decoded by the escapes of the quote that wrote it (php 8.3)", () => {
  const rows: ReadonlyArray<readonly [string, string, readonly string[]]> = [
    ["a hexadecimal escape", '"/us\\x65rs"', ["GET /users"]],
    ["an octal escape", '"\\57users"', ["GET /users"]],
    ["a code point escape", '"\\u{2f}users"', ["GET /users"]],
    ["a one-digit hexadecimal escape", '"/a\\x2fb"', ["GET /a/b"]],
    ["a single-quoted string keeps `\\n` as two characters", "'/a\\nb'", ["GET /a\\nb"]],
    ["a single-quoted string decodes `\\\\` and `\\'`", "'/a\\\\b\\'c'", ["GET /a\\b'c"]],
    ["a double-quoted string keeps a backslash that starts no escape", '"/a\\qb"', ["GET /a\\qb"]],
    ["an escaped dollar sign", '"/a\\$b"', ["GET /a$b"]],
    ["an escaped quote", '"/a\\"b"', ['GET /a"b']],
  ];

  for (const [label, literal, expected] of rows) {
    it(`${label}: ${literal}`, async () => {
      expect(await php(route(literal))).toEqual(expected);
    });
  }

  const unknown: ReadonlyArray<readonly [string, string]> = [
    ["a byte of 0x80 or more (`\\xE9` is a part of a UTF-8 sequence)", '"/caf\\xE9"'],
    ["an octal byte of 0x80 or more", '"/caf\\351"'],
    ["a NUL byte (`\\0`)", '"/a\\0b"'],
    ["an octal escape past \\377 wraps to NUL (php warns: Octal escape sequence overflow)", '"/a\\400b"'],
    ["a code point past U+10FFFF", '"/a\\u{110000}b"'],
    ["a tab escape (a control character is no character of a path)", '"/a\\tb"'],
    ["a line feed escape", '"/a\\nb"'],
    ["a vertical tab escape", '"/a\\vb"'],
    ["an escape escape", '"/a\\eb"'],
    ["a form feed escape", '"/a\\fb"'],
    ["a carriage return escape", '"/a\\rb"'],
    ["a variable in the string", '"/u/$id"'],
    ["a braced expression in the string", '"/u/{$id}"'],
    ["a `${name}` in the string", '"/u/${id}"'],
  ];

  for (const [label, literal] of unknown) {
    it(`unknown: ${label}: no route is invented from it (${literal})`, async () => {
      expect(await php(route(literal))).toEqual([]);
    });
  }

  it("`pre\\x66ix` is `prefix`: the prefix of a group is read by the same rules", async () => {
    const source = `<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::prefix("pre\\x66ix")->group(function () {\n  Route::get('/x', [\\App\\Ctl::class, 'index']);\n});\n`;
    expect(await php(source)).toEqual(["GET /prefix/x"]);
  });

  it("the vertical tab of `\\v` ends a controller name: `\"App\\Http\\Controllers\\v1\\Ctl\"` is not the class App\\Http\\Controllers\\v1\\Ctl", async () => {
    const files = [
      { path: "routes/web.php", content: `<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::get('/x', ["App\\Http\\Controllers\\v1\\Ctl", 'index']);\n` },
      { path: "app/Ctl.php", content: `<?php\nnamespace App\\Http\\Controllers\\v1;\nclass Ctl {\n  public function index() {}\n}\n` },
    ];
    const response = await analyzePhp(files);
    expect(response.edges.filter((edge) => edge.kind === "ROUTES_TO" && edge.resolution === "verified")).toEqual([]);
  });

  it("a Symfony verb written with an escape: `\"P\\x4fST\"` is POST", async () => {
    const source = `<?php\nnamespace App;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nclass Ctl {\n  #[Route('/x', methods: ["P\\x4fST"])]\n  public function index() {}\n}\n`;
    expect(await php(source)).toEqual(["POST /x"]);
  });

  it("a Symfony verb with a byte of 0x80 or more is not a verb the worker reads", async () => {
    const source = `<?php\nnamespace App;\nuse Symfony\\Component\\Routing\\Attribute\\Route;\nclass Ctl {\n  #[Route('/x', methods: ["G\\xC9T"])]\n  public function index() {}\n}\n`;
    expect(await php(source)).not.toContain("GET /x");
  });
});

describe("Java: a path with an escape is not a literal path (JLS 3.10.7)", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  const endpoints = async (literal: string): Promise<string[]> =>
    javaNames(
      await analyzeJava([
        { path: "p/C.java", content: `package p;\n@${SPRING}.RestController\nclass C {\n  @${SPRING}.GetMapping(${literal}) String m() { return ""; }\n}\n` },
      ]),
      "Endpoint",
    );

  it("control: a plain path is read", async () => {
    expect(await endpoints('"/users"')).toEqual(["GET /users"]);
  });

  const unknown: ReadonlyArray<readonly [string, string]> = [
    ["an octal escape", '"\\057users"'],
    ["a tab escape", '"/a\\tb"'],
    ["a quote escape", '"/a\\"b"'],
    ["a backslash escape", '"/a\\\\b"'],
    ["a unicode escape (translated before the lexer: JLS 3.3)", '"/us\\u0065rs"'],
    ["a text block", '"""\n/users"""'],
  ];

  for (const [label, literal] of unknown) {
    it(`${label}: ${JSON.stringify(literal)}: the route has no path the worker reads`, async () => {
      expect(await endpoints(literal)).toEqual([]);
    });
  }
});

describe("Kotlin: a path with an escape or a template is not a literal path (specification, Lexical grammar)", () => {
  const SPRING = "org.springframework.web.bind.annotation";
  const endpoints = async (literal: string): Promise<string[]> =>
    kotlinNames(await kotlin.analyze([{ path: "src/main/kotlin/p/C.kt", content: `package p\n\n@${SPRING}.RestController\nclass C {\n  @${SPRING}.GetMapping(${literal})\n  fun m(): String = ""\n}\n` }]), "Endpoint");

  it("control: a plain path is read", async () => {
    expect(await endpoints('"/users"')).toEqual(["GET /users"]);
  });

  const decoded: ReadonlyArray<readonly [string, string, string]> = [
    ["an escaped dollar sign", '"/a\\$b"', "GET /a$b"],
    ["an escaped quote", '"/a\\"b"', 'GET /a"b'],
    ["an escaped backslash", '"/a\\\\b"', "GET /a\\b"],
    ["a unicode escape (the grammar leaves `\\u` and the digits as text)", '"/us\\u0065rs"', "GET /users"],
    ["two unicode escapes that make one character", '"/\\uD83D\\uDE00"', "GET /\u{1F600}"],
  ];

  for (const [label, literal, expected] of decoded) {
    it(`${label}: ${literal} is decoded`, async () => {
      expect(await endpoints(literal)).toEqual([expected]);
    });
  }

  const unknown: ReadonlyArray<readonly [string, string]> = [
    ["a template with a name", '"/a/$id"'],
    ["a template with an expression", '"/a/${id}"'],
    ["an illegal escape that the grammar leaves in the text (`\\x` is no Kotlin escape)", '"/a\\x66b"'],
    ["a `\\u` with fewer than four digits", '"/a\\u00b"'],
    ["a lone surrogate", '"/a\\uD83Db"'],
    ["a tab escape (a control character is no character of a path)", '"/a\\tb"'],
    ["a line feed escape", '"/a\\nb"'],
    ["a NUL character", '"/a\\u0000b"'],
  ];

  for (const [label, literal] of unknown) {
    it(`${label}: ${JSON.stringify(literal)}: the route has no path the worker reads`, async () => {
      expect(await endpoints(literal)).toEqual([]);
    });
  }

  it("a literal with more parts than the reader keeps is unknown, never a prefix of itself", async () => {
    const many = Array.from({ length: 40 }, () => "\\x6").join("");
    expect(await endpoints(`"/a${many}"`)).toEqual([]);
  });
});
