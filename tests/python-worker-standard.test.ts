/**
 * The Python standard: every row of the rules table is a fixture
 * (`tests/fixtures/standard/python/<ROW-ID>/`) with the example files and an
 * `expected.json`. `oracle.facts` are the literal lines that the real tool
 * printed (CPython's call trace, `cls.__mro__`, the import hook, the route table
 * of FastAPI/Starlette/Flask, `pytest --collect-only` and the unittest loader);
 * `oracle.command` is the command that printed them. The model of a row says what
 * the worker owes:
 * - `positive`: every fact of the oracle has a `verified` fact of the worker, and
 *   the worker claims nothing as `verified` that the oracle does not show;
 * - `outside`: the oracle's facts are legal but not proven by the worker; it never
 *   claims as `verified` what the oracle contradicts (a `heuristic` fact, or none, is fine);
 * - `negative`: the oracle registers nothing; the worker emits no fact at all
 *   (no route, no Test node, no verified edge).
 *
 * The fixtures are analysed the way the product does it: through the adapter, with
 * the fixture directory as the workspace root, so the pytest configuration files of
 * a fixture reach the worker as `runnerConfig`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzePythonWorkspace } from "../adapters/python/src/index.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "fixtures", "standard", "python");
const WORKER_SCRIPT = path.join(HERE, "..", "native", "python-worker", "worker.py");
const pythonAvailable = spawnSync("python", ["--version"], { shell: false }).status === 0;

interface Expected {
  readonly kind: "calls" | "inherits" | "imports" | "routes" | "tests";
  readonly rule: string;
  readonly source: string;
  readonly oracle: { readonly command: string; readonly facts: readonly string[] };
  readonly model: "positive" | "outside" | "negative";
  readonly entry?: string;
  readonly strictParents?: boolean;
  readonly strictMethods?: boolean;
}

interface Ref {
  readonly kind: string;
  readonly qualifiedName: string;
}

interface Result {
  readonly nodes: readonly { readonly kind: string; readonly qualifiedName: string; readonly attributes?: Readonly<Record<string, unknown>> }[];
  readonly edges: readonly { readonly kind: string; readonly from: Ref; readonly to: Ref; readonly resolution: string }[];
}

function filesOf(directory: string): { path: string; content: string }[] {
  const found: { path: string; content: string }[] = [];
  const visit = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      if (statSync(full).isDirectory()) visit(full);
      else if (name.endsWith(".py")) found.push({ path: path.relative(directory, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
    }
  };
  visit(directory);
  return found;
}

const name = (ref: Ref): string => (ref.kind === "UnknownExternal" ? `ext:${ref.qualifiedName}` : ref.qualifiedName);
const pairs = (lines: readonly string[], pattern: RegExp): Set<string> => {
  const found = new Set<string>();
  for (const line of lines) {
    const match = pattern.exec(line);
    if (match !== null) found.add(`${match[1] ?? ""} -> ${match[2] ?? ""}`);
  }
  return found;
};

/** The verified edges of `kinds` whose pair is not in `facts`, and the facts without a verified edge. */
function judgePairs(result: Result, kinds: readonly string[], facts: ReadonlySet<string>): { extra: string[]; missing: string[]; anyVerified: string[] } {
  const verified = result.edges
    .filter((edge) => kinds.includes(edge.kind) && edge.resolution === "verified")
    .map((edge) => `${name(edge.from)} -> ${name(edge.to)}`);
  return {
    extra: verified.filter((pair) => !facts.has(pair)).sort(),
    missing: [...facts].filter((pair) => !verified.includes(pair)).sort(),
    anyVerified: verified,
  };
}

function judgeCalls(expected: Expected, result: Result): { extra: string[]; missing: string[]; anyVerified: string[] } {
  const lines = expected.oracle.facts;
  const drive = `${expected.entry ?? "main"}.drive`;
  const calls = pairs(lines, /^CALL (\S+) -> (\S+)$/);
  const ctor = pairs(lines, /^CTOR (\S+) -> (\S+)$/);
  const ran = new Set(lines.filter((line) => line.startsWith("RAN ")).map((line) => line.slice(4)));
  const classes = new Map<string, string>();
  for (const line of lines) {
    const match = /^CLASS (\S+) (\S+)$/.exec(line);
    if (match !== null) classes.set(match[1] ?? "", match[2] ?? "");
  }
  const kinds = new Map(result.nodes.map((node) => [node.qualifiedName, node.kind]));
  const verified = result.edges.filter(
    (edge) => (edge.kind === "CALLS" || edge.kind === "TESTS") && edge.resolution === "verified" && edge.to.kind !== "UnknownExternal" && edge.from.qualifiedName !== drive,
  );
  const extra: string[] = [];
  for (const edge of verified) {
    const pair = `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`;
    if (!ran.has(edge.from.qualifiedName)) continue; // the caller never ran: the oracle cannot judge it
    if (kinds.get(edge.to.qualifiedName) === "Class") {
      // a class without its own __init__/__new__ has no frame: not contradicted
      if (ctor.has(pair) || (classes.get(edge.to.qualifiedName) ?? "noinit") === "noinit") continue;
      extra.push(pair);
    } else if (!calls.has(pair)) extra.push(pair);
  }
  const have = new Set(verified.map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`));
  const wanted = [...calls, ...ctor].filter((pair) => !pair.startsWith(`${drive} -> `));
  return { extra: extra.sort(), missing: wanted.filter((pair) => !have.has(pair)).sort(), anyVerified: [...have] };
}

function judgeRoutes(expected: Expected, result: Result): { extra: string[]; missing: string[]; anyVerified: string[] } {
  const want = new Set<string>();
  for (const line of expected.oracle.facts) {
    const match = /^(ROUTE|ROUTE-AUTO) (\S+) (.+?) -> (\S+)$/.exec(line);
    if (match !== null && (match[1] === "ROUTE" || expected.strictMethods === true)) want.add(`${match[2] ?? ""} ${match[3] ?? ""} -> ${match[4] ?? ""}`);
  }
  const auto = new Set<string>();
  for (const line of expected.oracle.facts) {
    const match = /^ROUTE-AUTO (\S+) (.+?) -> (\S+)$/.exec(line);
    if (match !== null) auto.add(`${match[1] ?? ""} ${match[2] ?? ""} -> ${match[3] ?? ""}`);
  }
  // Judge only verified ROUTES_TO edges (consistent with judgeCalls/judgePairs):
  // cross-version divergent routes such as Starlette 0.x `@app.route` (removed in
  // Starlette 1.0; RT-ST-05) are emitted as `heuristic` per docs/en/language-analyzers.md.
  const got = result.edges
    .filter((edge) => edge.kind === "ROUTES_TO" && edge.resolution === "verified")
    .map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`);
  return {
    extra: got.filter((route) => !want.has(route) && !auto.has(route)).sort(),
    missing: [...want].filter((route) => !got.includes(route)).sort(),
    anyVerified: got,
  };
}

function judgeTests(expected: Expected, result: Result): { extra: string[]; missing: string[]; anyVerified: string[]; anyNode: string[] } {
  const want = new Set<string>();
  for (const line of expected.oracle.facts) {
    const match = /^TEST-DEF (\S+) \[(\w+)\]$/.exec(line);
    if (match !== null) want.add(match[1] ?? "");
  }
  const nodes = result.nodes.filter((node) => node.kind === "Test");
  const verified = nodes.filter((node) => node.attributes?.["classification"] === undefined).map((node) => node.qualifiedName);
  return {
    extra: verified.filter((test) => !want.has(test)).sort(),
    missing: [...want].filter((test) => !verified.includes(test)).sort(),
    anyVerified: verified,
    anyNode: nodes.map((node) => node.qualifiedName),
  };
}

const rows = readdirSync(ROOT).sort();

describe.skipIf(!pythonAvailable)("the Python standard", () => {
  it("has a fixture for every row of the table", () => {
    expect(rows.length).toBe(240);
  });

  for (const id of rows) {
    const directory = path.join(ROOT, id);
    const expected = JSON.parse(readFileSync(path.join(directory, "expected.json"), "utf8")) as Expected;
    it(`${id} (${expected.model}): ${expected.rule}`, async () => {
      const result = (await analyzePythonWorkspace({
        workspaceId: id,
        workspaceRoot: directory,
        files: filesOf(directory),
        options: { workerScriptPath: WORKER_SCRIPT },
      })) as unknown as Result;
      let judged: { extra: string[]; missing: string[]; anyVerified: string[]; anyNode?: string[] };
      if (expected.kind === "calls") judged = judgeCalls(expected, result);
      else if (expected.kind === "routes") judged = judgeRoutes(expected, result);
      else if (expected.kind === "tests") judged = judgeTests(expected, result);
      else {
        const pattern = expected.kind === "inherits" ? /^INHERITS (\S+) -> (\S+)$/ : /^IMPORT(?:-PARENT)? (\S+) -> (\S+)$/;
        const lines = expected.oracle.facts.filter((line) => expected.kind === "inherits" || expected.strictParents === true || !line.startsWith("IMPORT-PARENT"));
        judged = judgePairs(result, [expected.kind === "inherits" ? "INHERITS" : "IMPORTS"], pairs(lines, pattern));
      }
      // Nothing the oracle contradicts is ever claimed as verified.
      expect(judged.extra).toEqual([]);
      if (expected.model === "positive") expect(judged.missing).toEqual([]);
      if (expected.model === "negative") {
        expect(judged.anyVerified).toEqual([]);
        expect(judged.anyNode ?? []).toEqual([]);
      }
    });
  }
});
