/**
 * Generators for the hostile corpus of the tree-sitter worker tests. Every file is produced in
 * memory (nothing here is committed as a megabyte file) and deterministically: no randomness, no
 * clock. A "shape" is a way to nest or lengthen source so that a recursive walk or a quadratic
 * algorithm would fail.
 */
import type { TreeSitterLanguage } from "../../../adapters/jvm-php/src/worker/types.js";

export const LANGUAGE_IDS: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

export const FILE_EXTENSION: Record<TreeSitterLanguage, string> = {
  java: "java",
  kotlin: "kt",
  php: "php",
};

export type NestingShape = "parens" | "blocks" | "chain" | "array";

export const NESTING_SHAPES: readonly NestingShape[] = ["parens", "blocks", "chain", "array"];

/** A source file of `language` whose main statement is nested or chained `depth` levels deep. */
export function nestedSource(language: TreeSitterLanguage, shape: NestingShape, depth: number): string {
  const open = (text: string): string => text.repeat(depth);
  if (language === "java") {
    const body =
      shape === "parens"
        ? `int x = ${open("(")}1${open(")")};`
        : shape === "blocks"
          ? `${open("{")}${open("}")}`
          : shape === "chain"
            ? `int x = 1${" + 1".repeat(depth)};`
            : `int[] x = ${open("{")}${open("}")};`;
    return `class A {\n  void f() {\n    ${body}\n  }\n}\n`;
  }
  if (language === "kotlin") {
    const body =
      shape === "parens"
        ? `val x = ${open("(")}1${open(")")}`
        : shape === "blocks"
          ? `${open("{ ")}${open("}")}`
          : shape === "chain"
            ? `val x = 1${" + 1".repeat(depth)}`
            : `val x = ${open("listOf(")}1${open(")")}`;
    return `class A {\n  fun f() {\n    ${body}\n  }\n}\n`;
  }
  const body =
    shape === "parens"
      ? `$x = ${open("(")}1${open(")")};`
      : shape === "blocks"
        ? `${open("{")}${open("}")}`
        : shape === "chain"
          ? `$x = 1${" . 1".repeat(depth)};`
          : `$x = ${open("[")}1${open("]")};`;
  return `<?php\nfunction f() {\n  ${body}\n}\n`;
}

/** A small valid file of `language`. */
export function smallSource(language: TreeSitterLanguage, name = "Small"): string {
  if (language === "java") return `package demo;\n\nclass ${name} {\n  int f(int a) {\n    return a + 1;\n  }\n}\n`;
  if (language === "kotlin") return `package demo\n\nclass ${name} {\n  fun f(a: Int): Int = a + 1\n}\n`;
  return `<?php\n\nclass ${name} {\n  function f($a) { return $a + 1; }\n}\n`;
}

const BLOCK: Record<TreeSitterLanguage, (index: number) => string> = {
  java: (index) =>
    `\nclass Order${index} extends Base implements Auditable {\n  int total(int a) {\n    if (a > 0) {\n      return a + 1;\n    }\n    for (int k = 0; k < 3; k++) {\n      audit(k);\n    }\n    return 0;\n  }\n}\n`,
  kotlin: (index) =>
    `\nclass Order${index} : Base(), Auditable {\n  fun total(a: Int): Int {\n    if (a > 0) {\n      return a + 1\n    }\n    for (k in 0..3) {\n      audit(k)\n    }\n    return 0\n  }\n}\n`,
  php: (index) =>
    `\nclass Order${index} extends Base implements Auditable {\n  function total($a) {\n    if ($a > 0) {\n      return $a + 1;\n    }\n    foreach ([1, 2, 3] as $k) {\n      $this->audit($k);\n    }\n    return 0;\n  }\n}\n`,
};

const HEADER: Record<TreeSitterLanguage, string> = {
  java: "package demo;\n\nimport java.util.List;\n",
  kotlin: "package demo\n\nimport java.util.List\n",
  php: "<?php\n\nnamespace Demo;\n\nuse Demo\\Support;\n",
};

/** Realistic declarations until the file holds about `bytes` UTF-8 bytes (never more than `bytes`). */
export function realisticSource(language: TreeSitterLanguage, bytes: number): string {
  const parts = [HEADER[language]];
  let size = Buffer.byteLength(parts[0] ?? "", "utf8");
  for (let index = 0; ; index += 1) {
    const block = BLOCK[language](index);
    const blockSize = Buffer.byteLength(block, "utf8");
    if (size + blockSize > bytes) break;
    parts.push(block);
    size += blockSize;
  }
  return parts.join("");
}

/** One line of about `bytes` bytes: a single comment, which is one huge token. */
export function singleLineComment(language: TreeSitterLanguage, bytes: number): string {
  const prefix = language === "php" ? "<?php // " : "// ";
  return `${prefix}${"x".repeat(bytes - prefix.length)}`;
}

/** One line of about `bytes` bytes holding a long expression (an operator chain). */
export function singleLineExpression(language: TreeSitterLanguage, bytes: number): string {
  if (language === "java") {
    const head = "class A { int x = 1";
    const tail = "; }";
    const unit = "+1";
    return `${head}${unit.repeat(Math.floor((bytes - head.length - tail.length) / unit.length))}${tail}`;
  }
  if (language === "kotlin") {
    const head = "val x = 1";
    const unit = "+1";
    return `${head}${unit.repeat(Math.floor((bytes - head.length) / unit.length))}`;
  }
  const head = "<?php $x = 1";
  const tail = ";";
  const unit = ".1";
  return `${head}${unit.repeat(Math.floor((bytes - head.length - tail.length) / unit.length))}${tail}`;
}

/**
 * Shapes that make the parser work hard for their size (ambiguity, error recovery). Used to
 * calibrate the parse tick budget; each entry is a source of roughly `bytes` bytes.
 */
export function ambiguousSources(language: TreeSitterLanguage, bytes: number): Record<string, string> {
  const repeatTo = (unit: string, head: string, tail: string): string =>
    `${head}${unit.repeat(Math.max(1, Math.floor((bytes - head.length - tail.length) / unit.length)))}${tail}`;
  if (language === "java") {
    return {
      "generic-call": repeatTo("f(a < b, c > (d));", "class A { void f() { ", " } }"),
      "cast-chain": repeatTo("(a)(b)", "class A { void f() { x = ", "; } }"),
      "generic-chain": repeatTo("a < b > c < d > ", "class A { void f() { ", " } }"),
      "error-soup": repeatTo("if ( else ) while ", "class A { void f() { ", " } }"),
      "open-braces": repeatTo("class A { ", "", ""),
    };
  }
  if (language === "kotlin") {
    return {
      "generic-call": repeatTo("f(a < b, c > (d))\n", "fun f() { ", " }"),
      "lambda-chain": repeatTo("{ a -> ", "fun f() { val x = ", "1 }"),
      "error-soup": repeatTo("if ( else ) while ", "class A { fun f() { ", " } }"),
      "open-braces": repeatTo("class A { ", "", ""),
    };
  }
  return {
    heredoc: repeatTo("{$a} ${b} $c[", "<?php $x = <<<EOT\n", ""),
    "error-soup": repeatTo("if ( else ) while ", "<?php class A { function f() { ", " } }"),
    ternary: repeatTo("$a ? $b : ", "<?php $x = ", "$c;"),
    html: repeatTo("<b><?= $x ?></b>\n", "<html><?php if ($a): ?>", ""),
    "open-braces": repeatTo("class A { ", "<?php ", ""),
  };
}
