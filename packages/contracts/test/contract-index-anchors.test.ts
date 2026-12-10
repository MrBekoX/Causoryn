import { describe, expect, it } from "vitest";

import { HANDLER_NODE_KINDS, type ContractIndexSymbol } from "@causoryn/domain/ports";

import { groupSymbolsByFile, isTestSourcePath } from "../src/contract-index-anchors.js";
import {
  ASYNC_ORDER_CREATED,
  OPENAPI_ORDERS,
  indexOf,
  specFile,
  sourceFile,
} from "./helpers/index-inputs.js";

/**
 * Anchor precision of the index-time layer (WP7b): a producer, consumer or endpoint that only
 * appears inside a comment is not code, so it must not become a (verified) edge; a real call
 * next to it still does. Test-file detection needs a name boundary.
 */

function producerEdges(path: string, text: string) {
  const result = indexOf({
    specs: [specFile("asyncapi.yaml", ASYNC_ORDER_CREATED)],
    sources: [sourceFile(path, text)],
  });
  return result.edges.filter((edge) => edge.kind === "PRODUCES_CONTRACT");
}

function endpointEdges(path: string, text: string) {
  const result = indexOf({
    specs: [specFile("openapi.yaml", OPENAPI_ORDERS)],
    sources: [sourceFile(path, text)],
  });
  return result.edges.filter((edge) => edge.kind === "PRODUCES_CONTRACT");
}

describe("comment lines are not anchors", () => {
  it("drops a Python # comment and keeps the real call on the next line", () => {
    const commented = '# TODO: bus.publish("order-created-v1") once billing is ready\n';
    expect(producerEdges("svc/a.py", commented)).toHaveLength(0);
    const real = `${commented}bus.publish("order-created-v1")\n`;
    const edges = producerEdges("svc/a.py", real);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
    // The evidence points at the real call (line 2), not at the comment.
    expect(edges[0]?.evidence?.[0]?.span?.startLine).toBe(2);
  });

  it("drops an indented # comment and a trailing # comment but not a # inside a string", () => {
    expect(producerEdges("svc/b.py", '    # bus.publish("order-created-v1")\n')).toHaveLength(0);
    expect(producerEdges("svc/c.py", 'x = 1  # bus.publish("order-created-v1")\n')).toHaveLength(0);
    expect(producerEdges("svc/d.py", 'tag = "#a"; bus.publish("order-created-v1")\n')).toHaveLength(1);
  });

  it("drops a JSDoc continuation line and keeps the real call", () => {
    const text = [
      "/**",
      ' *   bus.publish("order-created-v1", evt)',
      " */",
      "export function emit(bus: Bus): void {",
      '  bus.publish("order-created-v1", {});',
      "}",
      "",
    ].join("\n");
    const edges = producerEdges("svc/b.ts", text);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.evidence?.[0]?.span?.startLine).toBe(5);
  });

  it("drops lines inside a block comment that start with /* and end later", () => {
    const text = [
      "/*",
      '  bus.publish("order-created-v1")',
      "*/",
      "const done = true;",
      "",
    ].join("\n");
    expect(producerEdges("svc/c.ts", text)).toHaveLength(0);
    expect(producerEdges("svc/d.ts", '/* bus.publish("order-created-v1") */\n')).toHaveLength(0);
    // Code after a closed one-line block comment is still code.
    expect(producerEdges("svc/e.ts", '/* note */ bus.publish("order-created-v1");\n')).toHaveLength(1);
  });

  it("drops // and /// comments and an HTML comment line", () => {
    expect(producerEdges("svc/a.cs", '/// bus.publish("order-created-v1")\n')).toHaveLength(0);
    expect(producerEdges("svc/a.ts", '// bus.publish("order-created-v1")\n')).toHaveLength(0);
    expect(producerEdges("web/a.html", '<!-- bus.publish("order-created-v1") -->\n')).toHaveLength(0);
    const multi = ["<!--", '  bus.publish("order-created-v1")', "-->", ""].join("\n");
    expect(producerEdges("web/b.html", multi)).toHaveLength(0);
  });

  it("does not treat a /* inside a string literal as a comment start", () => {
    const text = [
      'const glob = "/api/*";',
      'bus.publish("order-created-v1");',
      "",
    ].join("\n");
    expect(producerEdges("svc/f.ts", text)).toHaveLength(1);
    const route = 'app.get("/orders/:id", handler);\n';
    expect(endpointEdges("svc/g.ts", route)).toHaveLength(1);
  });

  it("drops a commented-out endpoint registration", () => {
    // A `*` line is a comment only inside a block comment (it used to be masked anywhere, which hid
    // real code such as a continued multiplication; review R2-C4).
    expect(endpointEdges("svc/h.ts", ['/**', ' * app.get("/orders/:id", handler)', " */", ""].join("\n"))).toHaveLength(0);
    expect(endpointEdges("svc/i.py", '# app.get("/orders/:id", handler)\n')).toHaveLength(0);
  });
});

describe("masking never hides real code (review R2-C4)", () => {
  it("keeps the code after a /* that is never closed, e.g. inside a template literal", () => {
    const text = [
      "const sql = `",
      "/* a generated header, not a comment",
      "SELECT 1`;",
      'bus.publish("order-created-v1");',
      "",
    ].join("\n");
    const edges = producerEdges("svc/tpl.ts", text);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.resolution).toBe("verified");
    expect(edges[0]?.evidence?.[0]?.span?.startLine).toBe(4);
  });

  it("keeps the code after an <!-- that is never closed", () => {
    const text = ["const html = `", "<!-- a template, not a comment", "`;", 'bus.publish("order-created-v1");', ""].join("\n");
    expect(producerEdges("svc/tpl.ts", text)).toHaveLength(1);
  });

  it("keeps the unclosed opener line itself as code", () => {
    // The producer call sits on the opener line (code after the opener, not a comment line).
    const text = ['/* bus.publish("order-created-v1");', "const x = 1;", ""].join("\n");
    const edges = producerEdges("svc/open.ts", text);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.evidence?.[0]?.span?.startLine).toBe(1);
  });

  it("still masks a closed block comment that comes BEFORE the unclosed one", () => {
    const text = [
      "/*",
      ' bus.publish("order-created-v1")',
      "*/",
      "const sql = `",
      "/* never closed",
      "`;",
      "const done = true;",
      "",
    ].join("\n");
    expect(producerEdges("svc/mixed.ts", text)).toHaveLength(0);
    const withCall = `${text}bus.publish("order-created-v1");\n`;
    const edges = producerEdges("svc/mixed.ts", withCall);
    expect(edges).toHaveLength(1);
    expect(edges[0]?.evidence?.[0]?.span?.startLine).toBe(8);
  });

  it("masks a * line only inside an open block comment", () => {
    // Outside a block it is code: a continued expression, a Python *args line, a glob.
    const outside = ['const total = base', '  * bus.publish("order-created-v1");', ""].join("\n");
    expect(producerEdges("svc/star.ts", outside)).toHaveLength(1);
    const inside = ["/*", ' * bus.publish("order-created-v1")', " */", 'const total = 1;', ""].join("\n");
    expect(producerEdges("svc/star.ts", inside)).toHaveLength(0);
  });
});

describe("documented residual of the line-oriented masker (review R3-C1)", () => {
  // The masker has no tokenizer: a line that STARTS with `/*` inside a multi-line string opens a
  // block, and any later `*/` closes it, so the lines between them are blanked. A spurious opener
  // that no `*/` ever closes is handled (the opener stays code); this one is closed by a doc
  // comment further down. Accepted and written down under "Not recognised" in
  // contract-index-comments.ts, the contracts README and docs/{,en/}tool-contracts.md.
  it("hides the code between a stray line-start /* in a string and a later unrelated */", () => {
    const text = [
      "const header = `",
      "/* generated",
      "`;",
      'bus.publish("order-created-v1");',
      "/** the real doc comment */",
      'bus.publish("order-created-v1");',
      "",
    ].join("\n");
    const anchorLines = (source: string): Array<number | undefined> =>
      (producerEdges("svc/stray.ts", source)[0]?.evidence ?? [])
        .filter((item) => item.span?.relativePath === "svc/stray.ts")
        .map((item) => item.span?.startLine);
    // Only the call after the closing */ (line 6) is an anchor; the one on line 4 is masked.
    expect(anchorLines(text)).toEqual([6]);
    // Control: without the stray opener both calls are anchors.
    expect(anchorLines(text.replace("/* generated", "generated"))).toEqual([4, 6]);
  });
});

describe("test-file detection needs a name boundary", () => {
  it("treats real test files as tests", () => {
    for (const path of [
      "src/OrderTest.cs",
      "src/OrderTests.cs",
      "src/OrderTests.java",
      "src/Tests.kt",
      "src/Test.cs",
      "src/order_test.go",
      "src/test_order.py",
      "src/order.test.ts",
      "src/order.spec.ts",
      "tests/order.ts",
      "src/__tests__/order.ts",
    ]) {
      expect(isTestSourcePath(path), path).toBe(true);
    }
  });

  it("does not treat production files that merely end in 'test' as tests", () => {
    for (const path of ["src/Latest.cs", "src/Contest.java", "src/Protest.kt", "src/Attest.cs", "src/latest.cs"]) {
      expect(isTestSourcePath(path), path).toBe(false);
    }
  });

  it("still links a publisher in Latest.cs", () => {
    expect(producerEdges("src/Latest.cs", 'bus.publish("order-created-v1");\n')).toHaveLength(1);
    expect(producerEdges("src/OrderTest.cs", 'bus.publish("order-created-v1");\n')).toHaveLength(0);
  });
});

describe("PHP test files", () => {
  it("treats PHPUnit and Pest files as tests, by directory and by file name", () => {
    for (const path of [
      "tests/Feature/OrdersTest.php",
      "tests/Unit/OrderTest.php",
      "tests/Pest.php",
      "src/OrderTest.php",
      "app/Http/OrdersTests.php",
      "src/Test.php",
      "src/OrderTest.PHP",
      "src\\OrderTest.php",
    ]) {
      expect(isTestSourcePath(path), path).toBe(true);
    }
  });

  it("does not treat PHP production files that merely end in 'test' as tests", () => {
    for (const path of ["src/Latest.php", "src/Contest.php", "src/Protest.php", "app/Http/OrderController.php", "src/latest.php"]) {
      expect(isTestSourcePath(path), path).toBe(false);
    }
  });

  it("links a publisher in a PHP production file and skips the same line in a PHPUnit file", () => {
    const line = 'bus.publish("order-created-v1");\n';
    expect(producerEdges("src/Latest.php", line)).toHaveLength(1);
    expect(producerEdges("src/OrderTest.php", line)).toHaveLength(0);
  });
});

describe("attach points are the handler kinds of the domain", () => {
  it("admits exactly HANDLER_NODE_KINDS as declarations, next to the file symbol", () => {
    const symbol = (kind: ContractIndexSymbol["ref"]["kind"]): ContractIndexSymbol => ({
      ref: { kind, qualifiedName: kind, relativePath: "src/a.ts" },
      startLine: 1,
      endLine: 5,
    });
    const kinds = ["File", "Function", "Method", "Handler", "Class", "Interface", "Endpoint"] as const;
    const grouped = groupSymbolsByFile(kinds.map(symbol)).get("src/a.ts");
    expect(grouped?.file?.ref.kind).toBe("File");
    expect(grouped?.declarations.map((declaration) => declaration.ref.kind).sort()).toEqual(
      [...HANDLER_NODE_KINDS].sort(),
    );
  });
});
