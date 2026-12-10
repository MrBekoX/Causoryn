import path from "node:path";
import { tmpdir } from "node:os";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  analyzeTypeScriptProgram,
  analyzeTypeScriptProgramIncremental,
  TS_ADAPTER_VERSION,
  type TsAdapterSourceFile,
  type TypeScriptAdapterResult,
} from "../src/index.js";
import {
  CYCLOMATIC_CAP,
  CYCLOMATIC_MAX_BODY_VISITS,
  CyclomaticTracker,
  countDecisionPoints,
  type MetricRecord,
} from "../src/cyclomatic.js";

/**
 * WP9c golden fixture (TypeScript/JavaScript): `attributes.cyclomatic` on every
 * Function, Method and Test node that has a body, `1 + D` with D the decision points
 * of the node's own body (spec section 2), nested separate nodes excluded
 * (section 3), no key on body-less declarations, never a `0`.
 *
 * The expected value of every node is written next to the shape that produces it;
 * the other analyzers mirror these shapes.
 */

const ROOT = path.resolve(tmpdir(), "causoryn-cyclomatic-virtual-root");
const WORKSPACE_ID = "ws_cyclomatic";

const GOLDEN_TS = [
  "declare function risky(): number;",
  "declare function cleanup(): void;",
  "",
  "export function plain(): number {",
  "  return 1;",
  "}",
  "",
  "export function ifElse(a: number): number {",
  "  if (a > 0) {",
  "    return 1;",
  "  } else if (a < 0) {",
  "    return -1;",
  "  } else {",
  "    return 0;",
  "  }",
  "}",
  "",
  "export function ternary(a: boolean): number {",
  "  return a ? 1 : 2;",
  "}",
  "",
  "export function loops(xs: number[], o: Record<string, number>): number {",
  "  let n = 0;",
  "  for (let i = 0; i < 3; i += 1) n += i;",
  "  for (const k in o) n += k.length;",
  "  for (const x of xs) n += x;",
  "  while (n < 100) n += 1;",
  "  do {",
  "    n -= 1;",
  "  } while (n > 50);",
  "  return n;",
  "}",
  "",
  "export function switchArms(x: number): string {",
  "  switch (x) {",
  "    case 1:",
  '      return "one";',
  "    case 2:",
  "    case 3:",
  '      return "few";',
  "    default:",
  '      return "many";',
  "  }",
  "}",
  "",
  "export function catches(): number {",
  "  try {",
  "    return risky();",
  "  } catch {",
  "    return -1;",
  "  } finally {",
  "    cleanup();",
  "  }",
  "}",
  "",
  "export function logical(a: boolean, b: boolean, c: boolean): boolean {",
  "  return (a && b) || (b && c);",
  "}",
  "",
  "export function notCounted(a?: { b?: number }): number {",
  "  let v = a?.b ?? 0;",
  "  v ??= 1;",
  "  return v;",
  "}",
  "",
  "export function logicalAssign(flag: boolean): boolean {",
  "  let f = flag;",
  "  f &&= true;",
  "  f ||= false;",
  "  return f;",
  "}",
  "",
  "export declare function ambient(a: number): number;",
  "",
  "export function overloaded(a: string): string;",
  "export function overloaded(a: number): number;",
  "export function overloaded(a: string | number): string | number {",
  "  return a ? a : 0;",
  "}",
  "",
  "export function outer(a: number): number {",
  "  function inner(b: number): number {",
  "    if (b > 0 && a > 0) {",
  "      return 1;",
  "    }",
  "    return 0;",
  "  }",
  "  if (a) {",
  "    return inner(a);",
  "  }",
  "  return 0;",
  "}",
  "",
  "export abstract class Shape {",
  "  abstract area(): number;",
  "  describe(verbose: boolean): string {",
  '    return verbose ? "shape" : "s";',
  "  }",
  "  collect(xs: number[]): number[] {",
  "    const doubled = xs.map((x) => (x > 0 ? x * 2 : 0));",
  "    const pick = (y: number): number => {",
  "      if (y) {",
  "        return y;",
  "      }",
  "      return 0;",
  "    };",
  "    return doubled.filter((d) => d > 0 && pick(d) > 0);",
  "  }",
  "}",
  "",
  "export interface Sized {",
  "  size(): number;",
  "}",
  "",
  "export class Gate {",
  "  a = 0;",
  "  constructor(a: number) {",
  "    if (a) this.a = a;",
  "  }",
  "  run = (b: boolean): number => (b ? 1 : 2);",
  "}",
  "",
  "export function useGate(): number {",
  "  return new Gate(1).run(true);",
  "}",
  "",
].join("\n");

const GOLDEN_TEST_TS = [
  "declare function describe(title: string, fn: () => void): void;",
  "declare const it: {",
  "  (title: string, fn: () => unknown): void;",
  "  skip(title: string, fn: () => unknown): void;",
  "};",
  "declare function check(value: unknown): void;",
  "",
  'describe("suite", () => {',
  "  if (Date.now() > 1e15) {",
  "    check(0);",
  "  }",
  '  it("plain test", () => {',
  "    check(1);",
  "  });",
  '  it("branching test", () => {',
  "    for (const n of [1, 2]) {",
  "      if (n > 1) {",
  "        check(n);",
  "      }",
  "    }",
  "  });",
  '  it.skip("expression body", () => check(Date.now() > 0 ? 1 : 2));',
  "});",
  "",
  "function registerLater(flag: boolean): void {",
  '  it("registered by helper", () => {',
  "    if (flag) {",
  "      check(flag);",
  "    }",
  "  });",
  "  if (flag) {",
  "    check(2);",
  "  }",
  "}",
  // the helper registers its test only when it is called (table row TST-JEST-13)
  "registerLater(true);",
  "",
].join("\n");

const GOLDEN_JS = [
  "exports.cjsExport = function cjsExport(a) {",
  "  return a ? 1 : 2;",
  "};",
  "module.exports.cjsArrow = (a) => (a ? 1 : 2);",
  "function dup(a) {",
  "  if (a) return 1;",
  "  return 0;",
  "}",
  "function dup(b) {",
  "  if (b) return 2;",
  "  return 0;",
  "}",
  "class Box {",
  "  get(a) {",
  "    return a && a.value;",
  "  }",
  "}",
  "",
].join("\n");

const GOLDEN_SOURCES: readonly TsAdapterSourceFile[] = [
  { relativePath: "src/golden.ts", content: GOLDEN_TS },
  { relativePath: "src/golden.test.ts", content: GOLDEN_TEST_TS },
  { relativePath: "src/golden.js", content: GOLDEN_JS },
];

/** The golden table: `<kind> <path>::<qualifiedName>` -> cyclomatic (`null` = no key, a declaration without a body). */
const EXPECTED: Readonly<Record<string, number | null>> = {
  // declare function: no body
  "Function src/golden.ts::risky": null,
  "Function src/golden.ts::cleanup": null,
  "Function src/golden.ts::ambient": null,
  // 1 + 0
  "Function src/golden.ts::plain": 1,
  // if + else if (plain else adds nothing)
  "Function src/golden.ts::ifElse": 3,
  // a ? b : c
  "Function src/golden.ts::ternary": 2,
  // for, for-in, for-of, while, do-while
  "Function src/golden.ts::loops": 6,
  // case 1, case 2, case 3; default adds nothing
  "Function src/golden.ts::switchArms": 4,
  // catch; finally adds nothing
  "Function src/golden.ts::catches": 2,
  // &&, ||, &&
  "Function src/golden.ts::logical": 4,
  // ?. ?? ??= are not decision points
  "Function src/golden.ts::notCounted": 1,
  // &&= and ||= are not counted (the spec counts the operators && and ||)
  "Function src/golden.ts::logicalAssign": 1,
  // overload signatures have no body; the implementation has one ternary
  "Function src/golden.ts::overloaded": 2,
  // own `if (a)` only; `inner` is its own node
  "Function src/golden.ts::outer": 2,
  // nested separate node: if + &&
  "Function src/golden.ts::inner": 3,
  // abstract: no body
  "Method src/golden.ts::Shape.area": null,
  "Method src/golden.ts::Shape.describe": 2,
  // ternary in the map callback + if in the bound arrow + && in the filter callback: none is a Function/Method/Test node
  "Method src/golden.ts::Shape.collect": 4,
  // interface method signature: no body
  "Method src/golden.ts::Sized.size": null,
  // test file: declarations without body
  "Function src/golden.test.ts::describe": null,
  "Function src/golden.test.ts::check": null,
  // the describe-level `if` belongs to no node
  "Test src/golden.test.ts::suite > plain test": 1,
  // for-of + if
  "Test src/golden.test.ts::suite > branching test": 3,
  // arrow with an expression body holding a ternary
  "Test src/golden.test.ts::suite > expression body": 2,
  // a test registered inside a helper: its own `if` stays out of the helper
  "Test src/golden.test.ts::registered by helper": 2,
  "Function src/golden.test.ts::registerLater": 2,
  // JavaScript / CommonJS
  "Function src/golden.js::cjsExport": 2,
  // two sloppy-mode declarations merged into one node add up: 1 + 1 + 1
  "Function src/golden.js::dup": 3,
  "Method src/golden.js::Box.get": 2,
  // `constructor(a) { if (a) ... }` of Gate is no node: `new Gate(1)` targets the class, not its constructor
  // a property that holds an arrow function is a Method node (born from the call): one ternary
  "Method src/golden.ts::Gate.run": 2,
  "Function src/golden.ts::useGate": 1,
};

function analyze(sources: readonly TsAdapterSourceFile[]): TypeScriptAdapterResult {
  return analyzeTypeScriptProgram({ workspaceId: WORKSPACE_ID, rootDir: ROOT, sources, configFiles: [] });
}

function metricTable(result: TypeScriptAdapterResult): Record<string, number | null> {
  const table: Record<string, number | null> = {};
  for (const node of result.nodes) {
    if (node.kind !== "Function" && node.kind !== "Method" && node.kind !== "Test") continue;
    const value = node.attributes?.["cyclomatic"];
    table[`${node.kind} ${node.relativePath ?? "?"}::${node.qualifiedName}`] =
      typeof value === "number" ? value : null;
  }
  return table;
}

describe("cyclomatic complexity (golden fixture)", { timeout: 120_000 }, () => {
  it("gives every Function, Method and Test node of the fixture the documented value", () => {
    expect(metricTable(analyze(GOLDEN_SOURCES))).toEqual(EXPECTED);
  });

  it("never writes the key on a node without a body, and never a zero or a non-integer", () => {
    const result = analyze(GOLDEN_SOURCES);
    for (const node of result.nodes) {
      const value = node.attributes?.["cyclomatic"];
      if (value === undefined) continue;
      expect(Number.isInteger(value), `${node.qualifiedName}: ${String(value)}`).toBe(true);
      expect(value as number).toBeGreaterThanOrEqual(1);
      expect(value as number).toBeLessThanOrEqual(100000);
    }
  });

  it("adds no key to kinds the spec does not list (Handler, Class, File, Interface, ...)", () => {
    const result = analyze(GOLDEN_SOURCES);
    const others = result.nodes.filter((node) => !["Function", "Method", "Test"].includes(node.kind));
    expect(others.length).toBeGreaterThan(0);
    expect(others.some((node) => node.kind === "Handler")).toBe(true);
    for (const node of others) {
      expect(node.attributes?.["cyclomatic"], `${node.kind} ${node.qualifiedName}`).toBeUndefined();
    }
  });

  it("leaves the existing attributes untouched (File sourceHash stays)", () => {
    const result = analyze(GOLDEN_SOURCES);
    const file = result.nodes.find((node) => node.kind === "File" && node.qualifiedName === "src/golden.ts");
    expect(Object.keys(file?.attributes ?? {})).toEqual(["sourceHash"]);
  });

  it("is deterministic: the source order does not change a single node", () => {
    const forward = analyze(GOLDEN_SOURCES);
    const reverse = analyze([...GOLDEN_SOURCES].reverse());
    expect(JSON.stringify(reverse.nodes)).toBe(JSON.stringify(forward.nodes));
  });

  it("an incremental run reproduces a fresh run, and a changed body gets its new value", () => {
    const first = analyzeTypeScriptProgramIncremental({
      workspaceId: WORKSPACE_ID,
      rootDir: ROOT,
      sources: GOLDEN_SOURCES,
      configFiles: [],
    });
    const edited = GOLDEN_SOURCES.map((source) =>
      source.relativePath === "src/golden.ts"
        ? { ...source, content: source.content.replace("return 1;\n}\n\nexport function ifElse", "if (risky()) {\n    return 2;\n  }\n  return 1;\n}\n\nexport function ifElse") }
        : source,
    );
    const second = analyzeTypeScriptProgramIncremental({
      workspaceId: WORKSPACE_ID,
      rootDir: ROOT,
      sources: edited,
      configFiles: [],
      incrementalState: first.nextIncrementalState,
    });
    const fresh = analyze(edited);
    expect(JSON.stringify(second.result.nodes)).toBe(JSON.stringify(fresh.nodes));
    expect(metricTable(second.result)["Function src/golden.ts::plain"]).toBe(2);
    expect(metricTable(second.result)["Function src/golden.ts::ifElse"]).toBe(3);
  });

  it("carries the bumped analyzer version into the result and every evidence record", () => {
    expect(TS_ADAPTER_VERSION).toBe("0.2.0");
    const result = analyze(GOLDEN_SOURCES);
    expect(result.analyzerVersion).toBe("0.2.0");
    const versions = new Set(
      result.edges.flatMap((edge) => (edge.evidence ?? []).map((evidence) => evidence.analyzerVersion)),
    );
    expect(versions.size).toBeGreaterThan(0);
    expect([...versions]).toEqual(["0.2.0"]);
  });
});

/**
 * Spec section 1, "A node with several bodies": bodies that form one unit (a redefinition in the
 * same scope) add up, `1 + sum D`; unrelated bodies that only share a node because of how the
 * adapter names it (same-named local functions or classes in different scopes, same-titled
 * tests) give the max of their own `1 + D`, so no node looks more complex than any of its bodies.
 */
const SEVERAL_BODIES_TS = [
  "export function first(a: boolean): number {",
  "  function helper(x: boolean): number {",
  "    if (x) {",
  "      return 1;",
  "    }",
  "    return 0;",
  "  }",
  "  return helper(a);",
  "}",
  "",
  "export function second(a: boolean, b: boolean): number {",
  "  function helper(x: boolean, y: boolean): number {",
  "    if (x && y) {",
  "      return 1;",
  "    }",
  "    return 0;",
  "  }",
  "  return helper(a, b);",
  "}",
  "",
  "export function makeA(): number {",
  "  class Local {",
  "    run(a: boolean): number {",
  "      if (a) {",
  "        return 1;",
  "      }",
  "      return 0;",
  "    }",
  "  }",
  "  return new Local().run(true);",
  "}",
  "",
  "export function makeB(): number {",
  "  class Local {",
  "    run(a: boolean, b: boolean): number {",
  "      return a && b ? 1 : 0;",
  "    }",
  "  }",
  "  return new Local().run(true, true);",
  "}",
  "",
  "export const left = {",
  "  walk(x: boolean, y: boolean): number {",
  "    if (x && y) {",
  "      return 1;",
  "    }",
  "    return 0;",
  "  },",
  "};",
  "export const right = {",
  "  walk(x: boolean): number {",
  "    if (x) {",
  "      return 1;",
  "    }",
  "    return 0;",
  "  },",
  "};",
  "export function useWalkers(): number {",
  "  return left.walk(true, true) + right.walk(true);",
  "}",
  "",
].join("\n");

const SEVERAL_BODIES_TEST_TS = [
  "declare function describe(title: string, fn: () => void): void;",
  "declare function it(title: string, fn: () => unknown): void;",
  "declare function check(value: unknown): void;",
  "",
  'describe("one", () => {',
  '  it("same title", () => {',
  "    if (Date.now() > 1) {",
  "      check(1);",
  "    }",
  "  });",
  '  it("same title", () => {',
  "    if (Date.now() > 2) {",
  "      if (Date.now() > 3) {",
  "        check(2);",
  "      }",
  "    }",
  "  });",
  "});",
  "",
  'describe("two", () => {',
  '  it("solo", () => {',
  "    if (Date.now() > 1) {",
  "      check(1);",
  "    }",
  "  });",
  "});",
  'describe("two", () => {',
  '  it("solo", () => {',
  "    check(1);",
  "  });",
  "});",
  "",
].join("\n");

const SEVERAL_BODIES_JS = [
  "function dup(a) {",
  "  if (a) return 1;",
  "  return 0;",
  "}",
  "function dup(b) {",
  "  if (b) return 2;",
  "  if (b > 1) return 3;",
  "  return 0;",
  "}",
  "class Twice {",
  "  m(a) {",
  "    if (a) return 1;",
  "    return 0;",
  "  }",
  "  m(b) {",
  "    return b && b.value;",
  "  }",
  "}",
  "const table = {",
  "  step(a) {",
  "    if (a) return 1;",
  "    return 0;",
  "  },",
  "  step(b) {",
  "    return b && b.value;",
  "  },",
  "};",
  "table.step(1);",
  "",
].join("\n");

describe("cyclomatic complexity (a node with several bodies)", { timeout: 120_000 }, () => {
  const table = metricTable(
    analyze([
      { relativePath: "src/several.ts", content: SEVERAL_BODIES_TS },
      { relativePath: "src/several.test.ts", content: SEVERAL_BODIES_TEST_TS },
      { relativePath: "src/several.js", content: SEVERAL_BODIES_JS },
    ]),
  );

  it("gives same-named function-local functions of different functions a node each, keyed by the scope chain", () => {
    // helper of `first`: 1 + 1 = 2; helper of `second`: 1 + 2 = 3; the enclosing functions keep their own branches only.
    expect(table["Function src/several.ts::first.helper"]).toBe(2);
    expect(table["Function src/several.ts::second.helper"]).toBe(3);
    expect(table["Function src/several.ts::helper"]).toBeUndefined();
    expect(table["Function src/several.ts::first"]).toBe(1);
    expect(table["Function src/several.ts::second"]).toBe(1);
  });

  it("gives same-named function-local classes of different functions a node each", () => {
    // Local.run of makeA: 1 + 1 = 2; Local.run of makeB: 1 + 2 = 3 (&& and ?:).
    expect(table["Method src/several.ts::makeA.Local.run"]).toBe(2);
    expect(table["Method src/several.ts::makeB.Local.run"]).toBe(3);
    expect(table["Method src/several.ts::Local.run"]).toBeUndefined();
  });

  it("creates no node for same-named methods of different object literals in one file", () => {
    // Object-literal methods are named without an owner, so two literals sharing `walk` would merge into one node
    // that stands for two declarations. A name that is not unique in the file is not modelled at all.
    expect(table["Method src/several.ts::walk"]).toBeUndefined();
  });

  it("creates no node for a name an object literal declares more than once", () => {
    // `step` twice in one literal is a redefinition; the name is not unique, so it is not modelled.
    expect(table["Method src/several.js::step"]).toBeUndefined();
  });

  it("takes the max for same-titled tests, in one describe block and across describe blocks", () => {
    // `one > same title`: 1 + 1 = 2 and 1 + 2 = 3; `two > solo`: 1 + 1 = 2 and 1 + 0 = 1.
    expect(table["Test src/several.test.ts::one > same title"]).toBe(3);
    expect(table["Test src/several.test.ts::two > solo"]).toBe(2);
  });

  it("still adds up a redefinition in the same scope: 1 + sum D", () => {
    // dup: (1 + 1) and (1 + 2) in one source-file scope -> 1 + 1 + 2 = 4.
    expect(table["Function src/several.js::dup"]).toBe(4);
    // Twice.m declared twice in one class: 1 + 1 + 1 = 3.
    expect(table["Method src/several.js::Twice.m"]).toBe(3);
  });
});

describe("cyclomatic complexity (bounds)", { timeout: 120_000 }, () => {
  // JavaScript sources: the checker does not analyse them (no checkJs), so these two tests measure the
  // counter and not TypeScript's own "too large for control flow analysis" limit (TS2563).
  it("caps at 100000 without a diagnostic or a crash", () => {
    const decisions = 100_001;
    const source = `function huge(a) {\n${"if (a) {}\n".repeat(decisions)}}\n`;
    const result = analyze([{ relativePath: "src/huge.js", content: source }]);
    expect(metricTable(result)["Function src/huge.js::huge"]).toBe(CYCLOMATIC_CAP);
    expect(CYCLOMATIC_CAP).toBe(100000);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports a body whose value is exactly 100000 as 100000", () => {
    const source = `function edge(a) {\n${"if (a) {}\n".repeat(99_999)}}\n`;
    const result = analyze([{ relativePath: "src/edge.js", content: source }]);
    expect(metricTable(result)["Function src/edge.js::edge"]).toBe(100000);
  });

  it("counts long operator chains on an explicit stack (no stack overflow)", () => {
    const sum = Array.from({ length: 5000 }, () => "n").join(" + ");
    const ors = Array.from({ length: 401 }, () => "a").join(" || ");
    const source = `export function chains(n: number, a: boolean): number {\n  const s = ${sum};\n  return (${ors}) ? s : 0;\n}\n`;
    const result = analyze([{ relativePath: "src/chains.ts", content: source }]);
    expect(metricTable(result)["Function src/chains.ts::chains"]).toBe(1 + 400 + 1);
  });

  it("stops a body that exceeds the per-body visit budget and reports it as exhausted", () => {
    const sourceFile = ts.createSourceFile(
      "budget.ts",
      "function f(a: boolean) { if (a) {} if (a) {} if (a) {} }",
      ts.ScriptTarget.Latest,
      true,
    );
    const fn = sourceFile.statements[0] as ts.FunctionDeclaration;
    expect(countDecisionPoints(fn.body as ts.Node, new Set())).toEqual({ decisions: 3, exhausted: false });
    expect(countDecisionPoints(fn.body as ts.Node, new Set(), 5).exhausted).toBe(true);
    expect(CYCLOMATIC_MAX_BODY_VISITS).toBe(2_000_000);
  });

  it("gives the same value for many same-named bodies under one deep operator chain (memoised scope lookup)", () => {
    // 300 function expressions are operands of one `+` chain, so each sits 300 ancestors below its
    // statement; 2 more sit in a block. One node owns them all: the 300 share the source-file scope
    // (they add up), the 2 are a unit of their own, and the node takes the larger unit: 1 + 300.
    const operands = Array.from({ length: 300 }, () => "function () { if (a) {} }");
    const source = `const s = ${operands.join(" + ")};\n{ const t = function () { if (a) {} } + function () { if (a) {} }; }\n`;
    const sourceFile = ts.createSourceFile("chain.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const expressions: ts.Node[] = [];
    const collect = (node: ts.Node): void => {
      if (ts.isFunctionExpression(node)) expressions.push(node);
      ts.forEachChild(node, collect);
    };
    collect(sourceFile);
    expect(expressions).toHaveLength(302);

    const record: MetricRecord = { ref: { kind: "Function", relativePath: "chain.js" } };
    const tracker = new CyclomaticTracker<MetricRecord>();
    for (const expression of expressions) tracker.track(record, expression);
    const written = new Map<MetricRecord, number>();
    tracker.apply("chain.js", (target, cyclomatic) => written.set(target, cyclomatic));
    expect(written.get(record)).toBe(301);

    // The same bodies under two different names are single-body nodes: each is its own unit.
    const single: MetricRecord = { ref: { kind: "Function", relativePath: "chain.js" } };
    const lone = new CyclomaticTracker<MetricRecord>();
    lone.track(single, expressions[0] as ts.Node);
    const loneWritten = new Map<MetricRecord, number>();
    lone.apply("chain.js", (target, cyclomatic) => loneWritten.set(target, cyclomatic));
    expect(loneWritten.get(single)).toBe(2);
  });

  it("skips the subtrees it is told are separate nodes", () => {
    const sourceFile = ts.createSourceFile(
      "skip.ts",
      "function f(a: boolean) { function g() { if (a) {} } if (a) {} }",
      ts.ScriptTarget.Latest,
      true,
    );
    const fn = sourceFile.statements[0] as ts.FunctionDeclaration;
    const inner = (fn.body as ts.Block).statements[0] as ts.Node;
    expect(countDecisionPoints(fn.body as ts.Node, new Set()).decisions).toBe(2);
    expect(countDecisionPoints(fn.body as ts.Node, new Set([inner])).decisions).toBe(1);
  });
});
