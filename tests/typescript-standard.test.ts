/**
 * The TypeScript / JavaScript standard: every row of the rules table is a fixture
 * (`tests/fixtures/standard/typescript/<ROW-ID>/`) with the example files and an `expected.json`. The facts in
 * `expected.json` are what the real tool answers (the table's oracle): the TypeScript checker for calls, inheritance and
 * imports, a run of the program for the runtime call rows, Express and Next.js serving real requests for routes, the
 * runner's own listing for tests, and Jest coverage for the edges of a test. The model of a row says what the worker owes:
 * - `positive`: it emits every fact of the oracle, and a fact it marks `verified` is the oracle's;
 * - `outside`: the form is legal but is not modelled; the worker may omit or cap the fact (`heuristic`), but never marks a
 *   `verified` fact that the oracle contradicts;
 * - `negative`: the oracle registers nothing for the form (no route, no collected test, no internal target), so the worker
 *   emits nothing that claims otherwise.
 * The example files carry the suffix `.fixture`, so that no repository tool (test runner, type check, lint) picks them up;
 * the test writes them under their real names into a temporary directory and analyzes that directory.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { analyzeTypeScriptProgramWithFrameworks } from "../adapters/typescript/src/index.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "standard", "typescript");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const CONFIG_NAME = /^(?:ts|js)config(?:\..+|-.*)?\.json$/i;

type Verdict = "match" | "analyzer-cautious" | "analyzer-missing" | "analyzer-wrong";
const SEVERITY: Readonly<Record<Verdict, number>> = { match: 0, "analyzer-cautious": 1, "analyzer-missing": 2, "analyzer-wrong": 3 };

interface Alt {
  readonly path?: string;
  readonly qname?: string;
  readonly line?: number;
  readonly raw?: string;
}
interface Check {
  readonly kind: string;
  readonly includeTop?: boolean;
  readonly sites?: readonly { key: string; callee: string; scope: string; alts: readonly Alt[] }[];
  readonly items?: readonly Record<string, unknown>[];
  readonly served?: readonly string[];
  readonly versions?: readonly { label: string; loadError?: string; probes: Readonly<Record<string, { status: number; chain: readonly string[]; marker?: string }>> }[];
  readonly tests?: readonly string[];
  readonly coverage?: readonly { path: string; name: string; line: number; hits: number }[];
}
interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly realistic: boolean;
  readonly oracle: { readonly command: string; readonly facts: readonly string[] };
  readonly model: "positive" | "outside" | "negative";
  /** Set while the worker still contradicts the oracle on this row: the test then pins the gap and flips when it is fixed. */
  readonly open?: string;
  readonly check: Check;
}

/* ------------------------------ the analyzer's view ------------------------------ */

interface ViewNode { kind: string; path: string | null; name: string; attributes: Readonly<Record<string, unknown>>; start: number | null; end: number | null }
interface ViewEdge { kind: string; resolution: string; from: { kind: string; path: string | null; name: string }; to: { kind: string; path: string | null; name: string }; lines: number[] }
interface View { nodes: ViewNode[]; edges: ViewEdge[] }

function analyze(directory: string): View {
  const sources: { relativePath: string; content: string }[] = [];
  const configFiles: { relativePath: string; content: string }[] = [];
  const visit = (current: string, relative: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      if (statSync(full).isDirectory()) visit(full, rel);
      else if (CONFIG_NAME.test(name)) configFiles.push({ relativePath: rel, content: readFileSync(full, "utf8") });
      else if (SOURCE_EXTENSIONS.has(path.extname(name).toLowerCase())) sources.push({ relativePath: rel, content: readFileSync(full, "utf8") });
    }
  };
  visit(directory, "");
  const run = analyzeTypeScriptProgramWithFrameworks({ workspaceId: "standard", rootDir: directory, sources, configFiles });
  const result = run.result;
  return {
    nodes: result.nodes.filter((node) => node.kind !== "File").map((node) => ({
      kind: node.kind,
      path: node.relativePath ?? null,
      name: node.qualifiedName,
      attributes: node.attributes ?? {},
      start: node.location?.startLine ?? null,
      end: node.location?.endLine ?? null,
    })),
    edges: result.edges.map((edge) => ({
      kind: edge.kind,
      resolution: edge.resolution,
      from: { kind: edge.from.kind, path: edge.from.relativePath ?? null, name: edge.from.qualifiedName },
      to: { kind: edge.to.kind, path: edge.to.relativePath ?? null, name: edge.to.qualifiedName },
      lines: [...new Set((edge.evidence ?? []).map((evidence) => evidence.span?.startLine ?? 0))].sort((a, b) => a - b),
    })),
  };
}

/* ------------------------------ comparison with the oracle ------------------------------ */

const keyOf = (n: { kind: string; path: string | null; name: string }): string => `${n.kind}|${n.path ?? ""}|${n.name}`;
const lastOf = (name: string): string => name.split(".").pop() ?? name;

function concretePath(p: string): string {
  return p
    .replace(/\[\[\.\.\.[^\]]+\]\]/g, "opt/a")
    .replace(/\[\.\.\.[^\]]+\]/g, "a/b")
    .replace(/\[[^\]]+\]/g, "1")
    .replace(/:[A-Za-z_][A-Za-z0-9_]*\??/g, "1")
    .replace(/\*[A-Za-z_]*/g, "x")
    .replace(/\/+$/, () => (p === "/" ? "/" : ""));
}

function claimCovers(template: string, concrete: string): boolean {
  const escape = (x: string): string => x.replace(/[.+^${}()|\\]/g, "\\$&");
  let source = "";
  for (const [index, segment] of template.split("/").entries()) {
    if (index === 0 && segment === "") continue;
    if (/^\[\[\.\.\.[^\]]+\]\]$/.test(segment)) source += "(?:/.*)?";
    else if (/^\[\.\.\.[^\]]+\]$/.test(segment)) source += "/.+";
    else if (/^\[[^\]]+\]$/.test(segment) || /^:[A-Za-z_]\w*\??$/.test(segment)) source += "/[^/]+";
    else if (segment === "*" || /^\*\w*$/.test(segment)) source += "/.*";
    else source += `/${escape(segment)}`;
  }
  return new RegExp(`^${source === "" ? "/" : source}/?$`).test(concrete);
}

class Judge {
  readonly verdicts: Verdict[] = [];
  readonly details: string[] = [];
  private readonly nodes: Map<string, ViewNode>;
  private readonly contains = new Map<string, Set<number>>();
  constructor(view: View) {
    this.nodes = new Map(view.nodes.map((node) => [keyOf(node), node]));
    for (const edge of view.edges) {
      if (edge.kind !== "CONTAINS") continue;
      const lines = this.contains.get(keyOf(edge.to)) ?? new Set<number>();
      for (const line of edge.lines) lines.add(line);
      this.contains.set(keyOf(edge.to), lines);
    }
  }
  add(verdict: Verdict, detail?: string): void {
    this.verdicts.push(verdict);
    if (detail !== undefined) this.details.push(detail);
  }
  worst(): Verdict {
    return this.verdicts.reduce<Verdict>((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), "match");
  }
  /** Does the analyzer's node `to` stand for the oracle declaration (path, line, name)? */
  targetMatches(to: ViewEdge["to"], alt: Alt): boolean {
    if (to.kind === "UnknownExternal" || to.path !== alt.path) return false;
    const lines = this.contains.get(keyOf(to));
    const same = lastOf(to.name) === lastOf(alt.qname ?? "");
    if (lines !== undefined && lines.size > 0) return lines.has(alt.line ?? -1) && (same || to.kind === "Class" || to.kind === "Interface");
    const node = this.nodes.get(keyOf(to));
    if (node !== undefined && node.start !== null && node.end !== null) return node.start <= (alt.line ?? -1) && (alt.line ?? -1) <= node.end && same;
    return same;
  }
  nodeOf(to: ViewEdge["to"]): ViewNode | undefined {
    return this.nodes.get(keyOf(to));
  }
}

function judgeCalls(judge: Judge, view: View, check: Check, runtime: boolean): void {
  const analyzed = new Map<string, ViewEdge[]>();
  for (const edge of view.edges) {
    if (edge.kind !== "CALLS") continue;
    for (const line of edge.lines) {
      const key = `${edge.from.path}:${line}`;
      analyzed.set(key, [...(analyzed.get(key) ?? []), edge]);
    }
  }
  const grouped = new Map<string, NonNullable<Check["sites"]>[number][]>();
  for (const site of check.sites ?? []) grouped.set(site.key, [...(grouped.get(site.key) ?? []), site]);
  for (const [key, entries] of grouped) {
    const internal = entries.flatMap((entry) => entry.alts).filter((alt) => alt.path !== undefined);
    const scopes = [...new Set(entries.map((entry) => entry.scope))];
    const edges = analyzed.get(key) ?? [];
    if (scopes.includes("decorator") && edges.length > 0) {
      for (const edge of edges) if (edge.resolution === "verified") judge.add("analyzer-wrong", `${key}: a decorator expression is evaluated at class definition; verified CALLS ${edge.from.name} -> ${edge.to.name}`);
      continue;
    }
    if (internal.length > 0) {
      if (scopes.every((scope) => scope === "top") && (runtime || check.includeTop !== true)) continue; // module-level call sites are not modelled
      if (edges.length === 0) { judge.add("analyzer-missing", `${key}: no edge`); continue; }
      let judged = 0;
      for (const edge of edges) {
        if (runtime && edge.to.kind === "Class" && !internal.some((alt) => alt.qname === edge.to.name)) continue;
        judged += 1;
        if (edge.resolution !== "verified") { judge.add("analyzer-cautious"); continue; }
        if (internal.some((alt) => judge.targetMatches(edge.to, alt))) judge.add("match");
        else judge.add("analyzer-wrong", `${key}: verified ${edge.to.path}:${edge.to.name}, the oracle binds ${internal.map((alt) => `${alt.path}:${alt.qname}@${alt.line}`).join(" | ")}`);
      }
      if (judged === 0) judge.add("analyzer-missing", `${key}: no call edge to the oracle's target`);
    } else {
      for (const edge of edges) {
        if (edge.resolution === "verified" && edge.to.kind !== "UnknownExternal") judge.add("analyzer-wrong", `${key}: verified internal target ${edge.to.path}:${edge.to.name}, the oracle's target is external`);
        else judge.add("match");
      }
    }
  }
}

function judgeHeritage(judge: Judge, view: View, check: Check): void {
  type Item = { path: string; line: number; owner: string; kw: string; alts: Alt[]; entries: Alt[][] };
  const items = (check.items ?? []) as unknown as Omit<Item, "entries">[];
  const edges = view.edges.filter((edge) => edge.kind === "INHERITS" || edge.kind === "IMPLEMENTS");
  const claimed = new Set<ViewEdge>();
  const groups = new Map<string, Item>();
  for (const item of items) {
    const key = `${item.path}|${item.line}|${item.owner}|${item.kw}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { ...item, alts: [...item.alts], entries: [item.alts] });
    else {
      group.alts.push(...item.alts);
      group.entries.push(item.alts);
    }
  }
  for (const group of groups.values()) {
    const wantKind = group.kw === "IMPLEMENTS" ? "IMPLEMENTS" : "INHERITS";
    const mine = edges.filter((edge) => edge.kind === wantKind && edge.from.path === group.path && edge.from.name === group.owner && edge.lines.includes(group.line));
    const internal = group.alts.filter((alt) => alt.path !== undefined);
    for (const edge of mine) claimed.add(edge);
    const hit = new Set<number>();
    for (const edge of mine) {
      if (edge.resolution !== "verified") { judge.add(internal.length > 0 ? "analyzer-cautious" : "match"); continue; }
      if (internal.length === 0) {
        if (edge.to.kind !== "UnknownExternal") judge.add("analyzer-wrong", `${group.path}:${group.line} ${group.owner}: verified internal ${edge.to.name}, the oracle's base is external`);
        else judge.add("match");
        continue;
      }
      const index = internal.findIndex((alt) => judge.targetMatches(edge.to, alt));
      if (index >= 0) { judge.add("match"); hit.add(index); }
      else judge.add("analyzer-wrong", `${group.path}:${group.line} ${group.owner}: verified ${edge.to.path}:${edge.to.name}, the oracle binds ${internal.map((alt) => `${alt.path}:${alt.qname}@${alt.line}`).join(" | ")}`);
    }
    for (const [index, alt] of internal.entries()) {
      const entry = group.entries.find((candidates) => candidates.includes(alt)) ?? [];
      const entryHit = entry.some((other) => hit.has(internal.indexOf(other)));
      if (!hit.has(index) && !entryHit && !mine.some((edge) => edge.resolution !== "verified")) judge.add("analyzer-missing", `${group.path}:${group.line} ${group.owner}: no edge to ${alt.path}:${alt.qname}`);
    }
  }
  for (const edge of edges) {
    if (!claimed.has(edge) && edge.resolution === "verified" && edge.to.kind !== "UnknownExternal" && edge.from.path !== null) judge.add("analyzer-wrong", `extra verified ${edge.kind} ${edge.from.name} -> ${edge.to.name}`);
  }
}

function judgeImports(judge: Judge, view: View, check: Check): void {
  type Item = { path: string; line: number; spec: string; target: string };
  const edges = view.edges.filter((edge) => edge.kind === "IMPORTS");
  for (const item of (check.items ?? []) as unknown as Item[]) {
    const mine = edges.filter((edge) => edge.from.path === item.path && edge.lines.includes(item.line));
    const internal = !item.target.startsWith("EXTERNAL") && item.target !== "UNRESOLVED";
    if (mine.length === 0) { if (internal) judge.add("analyzer-missing", `${item.path}:${item.line} '${item.spec}': no edge to ${item.target}`); continue; }
    for (const edge of mine) {
      const isInternal = edge.to.kind !== "UnknownExternal";
      if (edge.resolution !== "verified") { judge.add("analyzer-cautious"); continue; }
      if (internal && isInternal && edge.to.path === item.target) judge.add("match");
      else if (!internal && !isInternal) judge.add(item.target === "UNRESOLVED" ? "analyzer-wrong" : "match");
      else judge.add("analyzer-wrong", `${item.path}:${item.line} '${item.spec}': verified ${edge.to.path ?? edge.to.name}, the oracle resolves ${item.target}`);
    }
  }
}

function judgeRoutes(judge: Judge, view: View, check: Check, none: boolean): void {
  const endpoints = view.nodes.filter((node) => node.kind === "Endpoint");
  const routeEdges = view.edges.filter((edge) => edge.kind === "ROUTES_TO");
  if (none) {
    for (const endpoint of endpoints) judge.add("analyzer-wrong", `Endpoint ${String(endpoint.attributes["method"])} ${String(endpoint.attributes["path"])} emitted; no route is registered on any HTTP server`);
    if (endpoints.length === 0) judge.add("match");
    return;
  }
  const perVersion: Verdict[] = [];
  for (const version of check.versions ?? []) {
    if (version.loadError !== undefined) continue;
    const local = new Judge(view);
    for (const endpoint of endpoints) {
      const method = String(endpoint.attributes["method"]);
      const endpointPath = String(endpoint.attributes["path"]);
      const probe = version.probes[`${method} ${concretePath(endpointPath)}`];
      if (probe === undefined) { local.add("analyzer-cautious"); continue; }
      if (probe.status === 404 || probe.status === 405 || probe.status === 0) { local.add("analyzer-wrong", `claim ${method} ${endpointPath}: the framework answers ${probe.status}`); continue; }
      const verified = routeEdges.filter((edge) => edge.from.name === endpoint.name && edge.from.path === endpoint.path && edge.resolution === "verified");
      if (verified.length === 0) { local.add("analyzer-cautious"); continue; }
      for (const edge of verified) {
        if (check.kind === "routes-next") {
          if (probe.marker !== undefined && probe.marker !== lastOf(edge.to.name)) local.add("analyzer-wrong", `claim ${method} ${endpointPath}: served by ${probe.marker}, ROUTES_TO ${edge.to.name}`);
          else local.add("match");
          continue;
        }
        const target = judge.nodeOf(edge.to);
        const inSpan = (location: string): boolean => {
          const [file, line] = location.split(/:(?=\d+$)/);
          return target !== undefined && target.start !== null && target.end !== null && edge.to.path === file && target.start <= Number(line) && Number(line) <= target.end;
        };
        if (edge.to.kind === "UnknownExternal") { local.add("analyzer-cautious"); continue; }
        const index = probe.chain.findIndex(inSpan);
        if (index < 0) local.add("analyzer-wrong", `claim ${method} ${endpointPath}: ROUTES_TO ${edge.to.name} is not executed (chain ${probe.chain.join(", ")})`);
        else if (probe.chain.length > 1 && index !== probe.chain.length - 1) local.add("analyzer-wrong", `claim ${method} ${endpointPath}: ROUTES_TO ${edge.to.name} is middleware, not the terminal handler`);
        else local.add("match");
      }
    }
    for (const served of check.served ?? []) {
      const [method, route] = served.split(/\s+/) as [string, string];
      const probe = version.probes[served];
      const claimed = endpoints.some((endpoint) => endpoint.attributes["method"] === method && (concretePath(String(endpoint.attributes["path"])) === concretePath(route) || claimCovers(String(endpoint.attributes["path"]), route)));
      if (probe !== undefined && probe.status >= 200 && probe.status < 400 && !claimed) local.add("analyzer-missing", `the oracle serves ${served}; no Endpoint for it`);
    }
    perVersion.push(local.worst());
    judge.details.push(...local.details);
  }
  if (perVersion.length === 0) judge.add("match");
  for (const verdict of perVersion) judge.add(verdict);
}

function judgeTests(judge: Judge, view: View, check: Check): void {
  const listed = new Set(check.tests ?? []);
  const analyzed = new Set(view.nodes.filter((node) => node.kind === "Test").map((node) => `${node.path} :: ${node.name}`));
  for (const test of analyzed) if (!listed.has(test)) judge.add("analyzer-wrong", `Test '${test}' is not in the runner's list`);
  for (const test of listed) if (!analyzed.has(test)) judge.add("analyzer-missing", `the runner lists '${test}'`);
  for (const test of analyzed) if (listed.has(test)) judge.add("match");
}

function judgeTestEdges(judge: Judge, view: View, check: Check): void {
  for (const edge of view.edges) {
    if (edge.kind !== "TESTS" || edge.resolution !== "verified" || edge.to.kind === "UnknownExternal") continue;
    const target = judge.nodeOf(edge.to);
    const entries = (check.coverage ?? []).filter((entry) => entry.path === edge.to.path);
    const hit = entries.find((entry) => (target?.start != null && target.end !== null && entry.line >= target.start && entry.line <= target.end) || entry.name === lastOf(edge.to.name));
    if (hit === undefined) judge.add("analyzer-cautious", `TESTS ${edge.from.name} -> ${edge.to.name}: no coverage entry`);
    else if (hit.hits === 0) judge.add("analyzer-wrong", `TESTS ${edge.from.name} -> ${edge.to.name}: coverage says ${hit.name}@${hit.line} ran 0 times`);
    else judge.add("match");
  }
}

function verdictOf(view: View, check: Check): { verdict: Verdict; details: string[] } {
  const judge = new Judge(view);
  if (check.kind === "calls" || check.kind === "calls-runtime") judgeCalls(judge, view, check, check.kind === "calls-runtime");
  else if (check.kind === "heritage") judgeHeritage(judge, view, check);
  else if (check.kind === "imports") judgeImports(judge, view, check);
  else if (check.kind === "routes-express" || check.kind === "routes-next" || check.kind === "routes-none") judgeRoutes(judge, view, check, check.kind === "routes-none");
  else if (check.kind === "tests") judgeTests(judge, view, check);
  else if (check.kind === "tests-edges") judgeTestEdges(judge, view, check);
  return { verdict: judge.worst(), details: [...new Set(judge.details)] };
}

/* ------------------------------ the fixtures ------------------------------ */

const workDirectories: string[] = [];
afterAll(() => {
  for (const directory of workDirectories) rmSync(directory, { recursive: true, force: true });
});

function materialize(fixture: string): string {
  const work = mkdtempSync(path.join(os.tmpdir(), "causoryn-ts-standard-"));
  workDirectories.push(work);
  const visit = (current: string, relative: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      if (statSync(full).isDirectory()) visit(full, rel);
      else if (name.endsWith(".fixture")) {
        const target = path.join(work, rel.slice(0, -".fixture".length));
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, readFileSync(full, "utf8"));
      }
    }
  };
  visit(fixture, "");
  return work;
}

const rows = readdirSync(ROOT).sort();

describe("the TypeScript / JavaScript standard", { timeout: 120_000 }, () => {
  it("has a fixture for every row of the table", () => {
    expect(rows.length).toBe(241);
  });

  for (const id of rows) {
    const directory = path.join(ROOT, id);
    const expected = JSON.parse(readFileSync(path.join(directory, "expected.json"), "utf8")) as Expected;
    const run = expected.open === undefined ? it : it.fails;
    run(`${id} (${expected.model}${expected.open === undefined ? "" : ", open"}): ${expected.rule}`, () => {
      const { verdict, details } = verdictOf(analyze(materialize(directory)), expected.check);
      if (expected.model === "outside") expect({ wrong: verdict === "analyzer-wrong", details: verdict === "analyzer-wrong" ? details : [] }).toEqual({ wrong: false, details: [] });
      else expect({ verdict, details }).toEqual({ verdict: "match", details: [] });
    });
  }
});
