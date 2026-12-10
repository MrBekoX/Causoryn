/**
 * The scan that takes comments out of the text of a node (`withoutComments`, `compactCode`) is linear in the length of the text for every input, and it keeps what is no comment.
 *
 * A comment is a tree-sitter extra, so the text of a node that holds several tokens holds it too. The text of a node can be as long as the file, and a regular expression for a
 * block comment (`/\*[\s\S]*?\*\/`) costs `openers x length` on a text that has many openers and no closer. The scan here remembers what it found to be unterminated, so it reads each
 * character a bounded number of times. The guard is the output at two sizes (it is a function of the unit that repeats, never of the machine) and the time of one size against four
 * times that size on the same machine: a linear scan takes about four times as long, a quadratic one sixteen times.
 */
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { compactCode, withoutComments, type CommentLanguage } from "../adapters/jvm-php/src/worker/comments.js";

/** The most that four times the input may cost: a linear scan is near 4, a quadratic one near 16 and more. */
const MAX_RATIO = 9;

/** The shortest time that is measured (a time below it is the timer, not the scan). */
const FLOOR_MS = 3;

/** The smallest of `runs` timings of `work`, in milliseconds. */
function best(work: () => void, runs = 3): number {
  let low = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    work();
    low = Math.min(low, performance.now() - started);
  }
  return low;
}

interface Shape {
  readonly title: string;
  readonly language: CommentLanguage;
  /** The text for `count` repeats. */
  readonly text: (count: number) => string;
  /** The text without comments, when it can be told without running the scan. */
  readonly code?: (count: number) => string;
}

const SHAPES: readonly Shape[] = [
  { title: "unclosed /* openers (java)", language: "java", text: (n) => "a /*b".repeat(n), code: () => "a  " },
  { title: "unclosed /* openers (kotlin, nested)", language: "kotlin", text: (n) => "a /*b".repeat(n), code: () => "a  " },
  { title: "nested /* openers with one far closer (kotlin)", language: "kotlin", text: (n) => `${"a /*b".repeat(n)}*/`, code: () => "a  " },
  { title: "unclosed /* openers (php)", language: "php", text: (n) => "a /*b".repeat(n), code: () => "a  " },
  { title: "raw string with /* openers inside (kotlin)", language: "kotlin", text: (n) => `"""\n${"/*a".repeat(n)}\n"""`, code: (n) => `"""\n${"/*a".repeat(n)}\n"""` },
  { title: "text block with /* openers inside (java)", language: "java", text: (n) => `"""\n${"/*a".repeat(n)}\n"""`, code: (n) => `"""\n${"/*a".repeat(n)}\n"""` },
  { title: "raw string that is never closed, /* openers after it (kotlin)", language: "kotlin", text: (n) => `"""\n${"/*a".repeat(n)}`, code: (n) => `"""\n${"/*a".repeat(n)}` },
  { title: "unclosed triple quotes repeated (java)", language: "java", text: (n) => '""" '.repeat(n) },
  { title: "strings that are never closed (java)", language: "java", text: (n) => `"\\`.repeat(n) },
  { title: "quotes of one line that are never closed (kotlin)", language: "kotlin", text: (n) => `'a/*`.repeat(n) },
  { title: "line comments without a line break", language: "kotlin", text: (n) => "a //b".repeat(n), code: () => "a  " },
  { title: "php # comments and /* openers", language: "php", text: (n) => `a #b /*${"\n"}`.repeat(n) },
  { title: "php strings that are never closed", language: "php", text: (n) => `"\\ '`.repeat(n) },
  { title: "php heredoc with /* openers inside", language: "php", text: (n) => `<<<EOT\n${"/*a #b\n".repeat(n)}EOT;\n`, code: (n) => `<<<EOT\n${"/*a #b\n".repeat(n)}EOT;\n` },
  { title: "php heredocs that are never closed", language: "php", text: (n) => "<<<EOT\n/*".repeat(n) },
  { title: "string templates opened and never closed (kotlin)", language: "kotlin", text: (n) => '"${"'.repeat(n), code: (n) => '"${"'.repeat(n) },
  { title: "string templates nested to the depth of the input and closed (kotlin)", language: "kotlin", text: (n) => `${'"${'.repeat(n)}${'}"'.repeat(n)}`, code: (n) => `${'"${'.repeat(n)}${'}"'.repeat(n)}` },
  { title: "template openers in a string, no closer (kotlin)", language: "kotlin", text: (n) => `"${"${".repeat(n)}`, code: (n) => `"${"${".repeat(n)}` },
  { title: "closing braces in a template and in code (kotlin)", language: "kotlin", text: (n) => `"${"${"}".repeat(n)}${"}".repeat(n)}`, code: (n) => `"${"${"}".repeat(n)}${"}".repeat(n)}` },
  { title: "strings that hold a template that holds a string, one after the other (kotlin)", language: "kotlin", text: (n) => '"${"/*"}" '.repeat(n), code: (n) => '"${"/*"}" '.repeat(n) },
  { title: "raw strings that hold a template that holds a raw string (kotlin)", language: "kotlin", text: (n) => '"""${"""/*"""}""" '.repeat(n), code: (n) => '"""${"""/*"""}""" '.repeat(n) },
  { title: "templates of a heredoc and a double-quoted string that are never closed (php)", language: "php", text: (n) => '"{$a["/*"] <<<EOT\n{$b'.repeat(n) },
  { title: "php attributes #[ are not comments", language: "php", text: (n) => "#[A] /*b */ ".repeat(n), code: (n) => "#[A]   ".repeat(n).replace(/ {3}$/u, "  ") },
];

describe("withoutComments and compactCode are linear for every input", () => {
  for (const shape of SHAPES) {
    it(`${shape.title}: the result is the same function of the repeated unit at two sizes, and four times the input costs about four times`, () => {
      const small = shape.text(20_000);
      const large = shape.text(80_000);
      const smallOut = withoutComments(small, shape.language);
      const largeOut = withoutComments(large, shape.language);
      if (shape.code !== undefined && shape.title.indexOf("attributes") < 0) {
        expect(smallOut).toBe(shape.code(20_000));
        expect(largeOut).toBe(shape.code(80_000));
      }
      expect(compactCode(small, shape.language).length).toBeLessThanOrEqual(small.length);
      const scan = (text: string): void => {
        withoutComments(text, shape.language);
        compactCode(text, shape.language);
      };
      const first = Math.max(best(() => scan(small)), FLOOR_MS);
      const second = best(() => scan(large));
      expect(second / first, `${shape.title}: ${first.toFixed(1)} ms for ${String(small.length)} characters, ${second.toFixed(1)} ms for ${String(large.length)}`).toBeLessThan(MAX_RATIO);
    }, 30_000);
  }
});

describe("what is no comment stays", () => {
  const same = (language: CommentLanguage, text: string): void => {
    expect(withoutComments(text, language)).toBe(text);
  };

  it("a Kotlin raw string and a Java text block that hold // or /* come out unchanged", () => {
    same("kotlin", '"""a // b /* c"""');
    same("kotlin", '"""\n  // not a comment\n  /* nor this\n"""');
    same("java", '"""\n  // not a comment\n  /* nor this\n  """');
    same("java", 'x = """\n  a \\""" // still inside\n  """;');
    expect(withoutComments('"""a""" /* c */ b', "kotlin")).toBe('"""a"""   b');
    expect(withoutComments('"""a"""" /* c */ b', "kotlin")).toBe('"""a""""   b');
  });

  it("strings, characters and string templates keep their comment markers", () => {
    same("java", '"a // b" \'/\' "c /* d */"');
    same("kotlin", '"x//${y}" + "$a/*b*/"');
    same("kotlin", '"a\\"//b"');
    same("php", `"a // # b" . 'c /* d */'`);
    expect(withoutComments('a /* b */ "c // d" // e\nf', "java")).toBe('a   "c // d"  \nf');
  });

  it("a Kotlin block comment nests, a Java one does not", () => {
    expect(withoutComments("a /* b /* c */ d */ e", "kotlin")).toBe("a   e");
    expect(withoutComments("a /* b /* c */ d */ e", "java")).toBe("a   d */ e");
  });

  it("a comment that is never closed runs to the end of the text", () => {
    expect(withoutComments("a /* b", "java")).toBe("a  ");
    expect(withoutComments("a /* b /* c */", "kotlin")).toBe("a  ");
  });

  it("php: # starts a comment, #[ starts an attribute (which is code), heredoc and nowdoc are strings", () => {
    expect(withoutComments("a # b\nc", "php")).toBe("a  \nc");
    expect(withoutComments("#[Route('/a')] f", "php")).toBe("#[Route('/a')] f");
    expect(withoutComments("#[A] # c\nb", "php")).toBe("#[A]  \nb");
    same("php", "<<<EOT\n# not a comment /* nor this\nEOT;\n");
    same("php", "<<<'EOT'\n// nowdoc /* text\n  EOT;\n");
    same("php", '<<<"EOT"\n// text\nEOT');
    expect(withoutComments("<<<EOT\nx\nEOT; # c", "php")).toBe("<<<EOT\nx\nEOT;  ");
  });

  it("php: a heredoc or nowdoc label may hold the bytes 0x80-0xff in the opener as in the closer (zend_language_scanner.l LABEL; php 8.3 prints `a // b /* c` for the first)", () => {
    same("php", "<<<ÉT\n  a // b /* c\n  ÉT;\n");
    same("php", "<<<'ÉT'\n  x # y /* z\n  ÉT;\n");
    same("php", '<<<"ÉT2"\n  p // q\n  ÉT2;\n');
    same("php", "<<<日本\n// c\n日本;\n");
    // A label that starts with a digit is no label: the text is code and its comment is one.
    expect(withoutComments("<<<1T\n// c\n1T;\n", "php")).toBe("<<<1T\n \n1T;\n");
    expect(withoutComments("(<<<ÉT\n  a // b\n  ÉT) // c", "php")).toBe("(<<<ÉT\n  a // b\n  ÉT)  ");
  });

  it("a Kotlin string template is code: a string, a comment or a brace inside it does not end the string", () => {
    same("kotlin", '"${"/*"}"');
    same("kotlin", '"${"//"}" ');
    same("kotlin", '"${"\\""}"');
    same("kotlin", '"${"}"}"');
    same("kotlin", '"${"${"/*"}"}"');
    same("kotlin", '"${\'"\'}" "${\'}\'}"');
    same("kotlin", '"${ f { "}" } }"');
    same("kotlin", '"${ /* } */ x }"');
    same("kotlin", '"${ // } \n x }"');
    same("kotlin", '"a $b /* c */ ${d}"');
    expect(withoutComments('"${"/*"}" /* c */ y // z', "kotlin")).toBe('"${"/*"}"   y  ');
    expect(withoutComments('"${"/*"}" // c\nx', "kotlin")).toBe('"${"/*"}"  \nx');
  });

  it("a Kotlin raw string holds a template that holds a raw string", () => {
    same("kotlin", '"""a ${"""/*"""} b // c"""');
    same("kotlin", '"""a ${"x" + """}"""} b"""');
    expect(withoutComments('"""a ${"""/*"""} b""" /* c */', "kotlin")).toBe('"""a ${"""/*"""} b"""  ');
  });

  it("a template that is never closed holds the rest of the text; a string that is never closed ends at the line break", () => {
    same("kotlin", '"${ x /* y');
    same("kotlin", '"${ x\n /* y */ "');
    same("kotlin", '"abc // not a comment');
    expect(withoutComments('"abc // c\nx // d', "kotlin")).toBe('"abc // c\nx  ');
    expect(withoutComments("'a // c\nx // d", "kotlin")).toBe("'a // c\nx  ");
    same("kotlin", '"""never closed ${ x');
  });

  it("Java has no template: the quote after $ { ends the string and the comment opener after it is a comment", () => {
    expect(withoutComments('"${"/*"}" x', "java")).toBe('"${" ');
    same("java", '"${x}" + "/*"');
  });

  it("php: {$ and ${ in a double-quoted string and in a heredoc open code, a single-quoted string and a nowdoc hold none", () => {
    same("php", '"{$a["/*"]}"');
    same("php", '"${a} # b"');
    same("php", '"{$a["#"]["}"]}"');
    expect(withoutComments('"{$a["/*"]}" # c\nx', "php")).toBe('"{$a["/*"]}"  \nx');
    same("php", '<<<EOT\n{$a["/*"]}\n# not a comment\nEOT;\n');
    expect(withoutComments('<<<EOT\n{$a["/*"]}\nEOT; # c', "php")).toBe('<<<EOT\n{$a["/*"]}\nEOT;  ');
    expect(withoutComments("'{$a[\"x\"]}' /* c */", "php")).toBe("'{$a[\"x\"]}'  ");
    same("php", "<<<'EOT'\n{$a} /* b */\nEOT;\n");
  });

  it("two types that differ after such a string do not compact to the same text", () => {
    expect(compactCode('@A("${"/*"}") X', "kotlin")).toBe('@A("${"/*"}")X');
    expect(compactCode('@A("${"/*"}") X', "kotlin")).not.toBe(compactCode('@A("${"/*"}") Y', "kotlin"));
    expect(compactCode('@A("${ "}" } */") Y', "kotlin")).toBe('@A("${ "}" } */")Y');
  });

  it("compactCode takes out the white space between tokens and keeps one between two words", () => {
    expect(compactCode("a /*c*/ . /*c*/ b", "kotlin")).toBe("a.b");
    expect(compactCode("a /*c*/ is /*c*/ B", "kotlin")).toBe("a is B");
    expect(compactCode('f( "a  b" , c )', "kotlin")).toBe('f("a  b",c)');
    expect(compactCode('x = """a  // b"""', "kotlin")).toBe('x="""a  // b"""');
    expect(compactCode("A \\ /* c */ B", "php")).toBe("A\\B");
  });
});
