/**
 * The JVM framework standard: every row of the rules table is a fixture (`tests/fixtures/standard/jvm/<ROW-ID>/`) with the example files and an `expected.json`. The facts in
 * `expected.json` are what the framework itself registers (the table's oracle), written as `VERB path -> handler` for routes and `Class :: name` for tests. The model of a row says
 * what the worker owes:
 * - `positive`: it emits exactly the expected facts, and a fact that has an edge is `verified`;
 * - `outside`: the input is legal and certain for the framework but is not part of the whitelist; the worker never claims it as `verified`, except the facts that the row lists in `allowVerified` (a `heuristic` fact, or none, is fine);
 * - `negative`: it emits nothing that the framework does not register (no route and no test for the negative form; a row may also hold a valid fact next to it, which the worker emits).
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession } from "./fixtures/kotlin/session.js";
import { analyzeJava } from "./fixtures/java/harness.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "standard", "jvm");

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly oracle: string;
  readonly model: "positive" | "outside" | "negative";
  readonly routes?: readonly string[];
  readonly tests?: readonly string[];
  /** For a test that the framework discovers under a subclass, the class that declares it (the worker may report it there). */
  readonly declared?: Readonly<Record<string, string>>;
  /** The display name of a test, which the worker may use instead of the raw label. */
  readonly display?: Readonly<Record<string, string>>;
  /** For an `outside` row: the facts that the framework registers and the worker may claim as `verified` (the part of the row that is inside the whitelist). */
  readonly allowVerified?: readonly string[];
}

interface Fact {
  readonly line: string;
  /** The resolution of the edge of the fact: `ROUTES_TO` for a route, `TESTS` for a test; empty when the fact has none. */
  readonly resolutions: readonly string[];
}

interface Response {
  readonly nodes: readonly { readonly kind: string; readonly qualifiedName: string; readonly relativePath?: string; readonly attributes: Readonly<Record<string, unknown>> }[];
  readonly edges: readonly {
    readonly kind: string;
    readonly from: { readonly kind: string; readonly qualifiedName: string; readonly relativePath?: string };
    readonly to: { readonly kind: string; readonly qualifiedName: string; readonly relativePath?: string };
    readonly resolution: string;
  }[];
}

const session = new KotlinSession();
afterAll(async () => {
  await session.close();
});

function filesOf(directory: string): { path: string; content: string }[] {
  const found: { path: string; content: string }[] = [];
  const visit = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name !== "expected.json" && entry.name !== "oracle.txt") {
        found.push({ path: path.relative(directory, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
      }
    }
  };
  visit(directory);
  return found;
}

/** The routes and the tests of a response in the form of the table. */
function factsOf(response: Response): Fact[] {
  const facts: Fact[] = [];
  const parentOf = new Map<string, string>();
  for (const edge of response.edges) if (edge.kind === "CONTAINS") parentOf.set(`${edge.to.qualifiedName}|${edge.to.relativePath ?? ""}`, edge.from.qualifiedName);
  for (const node of response.nodes) {
    if (node.kind === "Endpoint") {
      const route = `${String(node.attributes["method"])} ${String(node.attributes["path"])}`;
      const edges = response.edges.filter((entry) => entry.kind === "ROUTES_TO" && entry.from.qualifiedName === node.qualifiedName && entry.from.relativePath === node.relativePath);
      if (edges.length === 0) facts.push({ line: `${route} -> -`, resolutions: [] });
      for (const edge of edges) facts.push({ line: `${route} -> ${edge.to.qualifiedName}`, resolutions: [edge.resolution] });
    } else if (node.kind === "Test") {
      const parent = parentOf.get(`${node.qualifiedName}|${node.relativePath ?? ""}`) ?? node.qualifiedName.slice(0, node.qualifiedName.lastIndexOf("."));
      const name = node.qualifiedName.startsWith(`${parent}.`) ? node.qualifiedName.slice(parent.length + 1) : node.qualifiedName;
      const resolutions = response.edges.filter((edge) => edge.kind === "TESTS" && edge.from.qualifiedName === node.qualifiedName && edge.from.relativePath === node.relativePath).map((edge) => edge.resolution);
      facts.push({ line: `${parent} :: ${name}`, resolutions });
    }
  }
  return facts;
}

async function analyze(files: readonly { path: string; content: string }[]): Promise<Fact[]> {
  const facts: Fact[] = [];
  const java = files.filter((file) => file.path.endsWith(".java"));
  const kotlin = files.filter((file) => file.path.endsWith(".kt"));
  if (java.length > 0) facts.push(...factsOf(await analyzeJava(java)));
  if (kotlin.length > 0) facts.push(...factsOf(await session.analyze(kotlin)));
  return facts;
}

/** The lines that count as the expected fact `key`: the fact itself, the same test under the class that declares it, and the same test under its display name. */
function variantsOf(key: string, expected: Expected): string[] {
  const at = key.indexOf(" :: ");
  const lines = [key];
  if (at < 0) return lines;
  const declared = expected.declared?.[key];
  const display = expected.display?.[key];
  if (declared !== undefined) lines.push(`${declared} :: ${key.slice(at + 4)}`);
  if (display !== undefined) lines.push(`${key.slice(0, at)} :: ${display}`);
  return lines;
}

const rows = readdirSync(ROOT).sort();

describe("the JVM framework standard", () => {
  it("has a fixture for every row of the table", () => {
    expect(rows.length).toBe(396);
  });

  for (const id of rows) {
    const directory = path.join(ROOT, id);
    const expected = JSON.parse(readFileSync(path.join(directory, "expected.json"), "utf8")) as Expected;
    it(`${id} (${expected.model}): ${expected.rule}`, async () => {
      const facts = await analyze(filesOf(directory));
      const lines = facts.map((fact) => fact.line).sort();
      if (expected.model === "outside") {
        expect(facts.filter((fact) => fact.resolutions.includes("verified") && !(expected.allowVerified ?? []).includes(fact.line)).map((fact) => fact.line)).toEqual([]);
        return;
      }
      const wanted = [...(expected.routes ?? []), ...(expected.tests ?? [])];
      const accepted = new Set(wanted.flatMap((key) => variantsOf(key, expected)));
      const emitted = new Set(lines);
      expect(lines.filter((line) => !accepted.has(line)).sort()).toEqual([]);
      expect(wanted.filter((key) => !variantsOf(key, expected).some((line) => emitted.has(line))).sort()).toEqual([]);
      if (expected.model === "negative") return;
      // A fact whose edge was computed is `verified`: the table's positive forms are the ones the framework confirms. (A Kotlin call is never proven against a value of the same name, so the edge of a Kotlin test
      // call is checked by the Kotlin tests of the call rules, not here.)
      const isKotlin = filesOf(directory).some((file) => file.path.endsWith(".kt"));
      if (!isKotlin || expected.routes !== undefined) {
        for (const fact of facts) expect(fact.resolutions.filter((resolution) => resolution !== "verified"), fact.line).toEqual([]);
      }
    });
  }
});

/**
 * The Kotlin call rows: the examples of the Kotlin call table that a developer writes every day (`KT-ORD-*`), the one-line class bodies the parser reads with a missing semicolon (`KT-ONELINE-*`), and the
 * rows whose answer depends on the compiler version. `calls` holds the calls to a declaration of the request that the compiler binds (`From -> To`, the nodes as `Kind:qualified.name`). The worker never reports
 * a call to a declaration of the request as `verified` unless the compiler binds it; for a `positive` row it also has an edge (verified or `heuristic`) for every one of them.
 */
const KOTLIN_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "standard", "kotlin");

interface KotlinExpected {
  readonly rule: string;
  readonly source: string;
  readonly oracle: string;
  readonly model: "positive" | "outside";
  readonly calls: readonly string[];
}

const kotlinRows = readdirSync(KOTLIN_ROOT).sort();

describe("the Kotlin call standard", () => {
  it("has the fixtures of the rows", () => {
    expect(kotlinRows.length).toBeGreaterThan(100);
  });

  for (const id of kotlinRows) {
    const directory = path.join(KOTLIN_ROOT, id);
    const expected = JSON.parse(readFileSync(path.join(directory, "expected.json"), "utf8")) as KotlinExpected;
    it(`${id} (${expected.model}): ${expected.rule}`, async () => {
      const response = await session.analyze(filesOf(directory));
      const label = (ref: { readonly kind: string; readonly qualifiedName: string }): string => `${ref.kind}:${ref.qualifiedName}`;
      const calls = response.edges.filter((edge) => edge.kind === "CALLS" && edge.to.kind !== "UnknownExternal");
      const verified = calls.filter((edge) => edge.resolution === "verified").map((edge) => `${label(edge.from)} -> ${label(edge.to)}`);
      expect(verified.filter((line) => !expected.calls.includes(line)).sort()).toEqual([]);
      if (expected.model === "outside") return;
      const all = new Set(calls.map((edge) => `${label(edge.from)} -> ${label(edge.to)}`));
      expect(expected.calls.filter((line) => !all.has(line)).sort()).toEqual([]);
    });
  }
});
