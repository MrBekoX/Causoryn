/**
 * The Rust standard: every row of the rules table is a fixture (`tests/fixtures/standard/rust/<ROW-ID>/`) with the example files and an `expected.json`. The facts in `expected.json`
 * are what the compiler, cargo's test runner or the framework itself decided (the table's oracle, `oracle` holds the command and the literal output), written as
 * `CALL caller -> bound item`, `ROUTE VERB path -> handler`, `TEST name`, `IMPLEMENTS type -> trait`, `INHERITS trait -> supertrait` and `IMPORT file -> file`. The model of a row says what the worker owes:
 * - `positive`: every expected fact is proven (a `verified` edge, an emitted route or `Test` node) and the worker emits nothing the oracle does not register;
 * - `outside`: the facts are legal and certain for the compiler or the framework but not proven by the worker: it never claims a fact as `verified`, except the facts the row lists in `allowVerified`,
 *   and it still emits nothing the oracle does not register;
 * - `negative`: the oracle registers nothing for the form: the worker emits no route, no test and no `verified` edge for it.
 *
 * The worker is driven the way the adapter drives it: one NDJSON `analyze` request per fixture on the stdin of the built binary (`.rs` files with workspace-relative paths). The worker does not read
 * manifests, so a fixture carries none (the oracle's tools are listed in `oracle.tools`, the `[features]` of the manifest in `manifest`).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isCargoAvailable } from "../adapters/rust/src/cargo.js";
import {
  RUST_WORKER_BINARY_PATH,
  bootstrapRustWorkerBinary,
  buildRustWorkerBinary,
  runWorkerProtocol,
} from "./rust-worker-build.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "standard", "rust");

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly realistic: boolean;
  readonly oracle: { readonly commands: readonly string[]; readonly tools: readonly string[]; readonly output: string };
  readonly model: "positive" | "outside" | "negative";
  readonly scope: readonly string[];
  readonly facts: readonly string[];
  readonly manifest?: string;
  /** For an `outside` row: the expected facts the worker may prove (the part of the row that is inside what the worker models). */
  readonly allowVerified?: readonly string[];
}

interface Ref {
  readonly kind: string;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

interface Response {
  readonly id: string;
  readonly status: string;
  readonly nodes: readonly (Ref & { readonly attributes: Readonly<Record<string, unknown>> })[];
  readonly edges: readonly { readonly kind: string; readonly from: Ref; readonly to: Ref; readonly resolution: string }[];
}

/** The text of a node as the table writes it: the qualified name, with `@path` when the node has a file. */
function refOf(ref: Ref): string {
  if (ref.kind === "UnknownExternal") return `?${ref.qualifiedName}`;
  if (ref.kind === "File") return ref.relativePath ?? ref.qualifiedName;
  if (ref.kind === "Endpoint") return ref.qualifiedName;
  return ref.relativePath === undefined ? ref.qualifiedName : `${ref.qualifiedName}@${ref.relativePath}`;
}

const nameOf = (text: string): string => text.split("@")[0] ?? text;
/** A fact names an item by qualified name, or by `name@path` when the path matters. */
const same = (wanted: string, actual: string): boolean => (wanted.includes("@") ? wanted === actual : wanted === nameOf(actual));
/** `crate::tests::x::top` is listed by the runner as the test; the worker may report its enclosing fn or test. */
const sameTest = (wanted: string, actual: string): boolean => same(wanted, actual) || nameOf(wanted).startsWith(`${nameOf(actual)}::`);

interface Judgement {
  /** Emitted facts the oracle does not register (a route or test that does not exist, a `verified` edge that is not a fact). */
  readonly wrong: string[];
  /** The expected facts the worker proves. */
  readonly proven: string[];
  /** Emitted routes whose resolution is not `verified`. */
  readonly unverifiedRoutes: string[];
}

function judge(expected: Expected, response: Response): Judgement {
  const wrong: string[] = [];
  const proven: string[] = [];
  const unverifiedRoutes: string[] = [];
  const truth = expected.facts.filter((line) => !line.endsWith("-> NONE"));
  const edgesOf = (...kinds: string[]): { kind: string; from: string; to: string; resolution: string }[] =>
    response.edges
      .filter((edge) => kinds.includes(edge.kind))
      .map((edge) => ({ kind: edge.kind, from: refOf(edge.from), to: refOf(edge.to), resolution: edge.resolution }));
  const callers = new Map<string, Set<string>>();
  for (const line of expected.facts.filter((fact) => fact.startsWith("CALL "))) {
    const [caller, bound] = line.slice(5).split(" -> ") as [string, string];
    callers.set(caller, (callers.get(caller) ?? new Set<string>()).add(bound));
  }
  const kinds = expected.scope.includes("testedges") ? ["CALLS", "TESTS"] : ["CALLS"];
  for (const edge of edgesOf(...kinds)) {
    if (edge.resolution !== "verified" || edge.to.startsWith("?")) continue;
    for (const [caller, bound] of callers) {
      if (!(same(caller, edge.from) || nameOf(edge.from) === nameOf(caller))) continue;
      if (![...bound].some((target) => same(target, edge.to))) wrong.push(`CALLS verified ${edge.from} -> ${edge.to}`);
    }
  }
  for (const line of truth.filter((fact) => fact.startsWith("CALL "))) {
    const [caller, bound] = line.slice(5).split(" -> ") as [string, string];
    if (edgesOf(...kinds).some((e) => e.resolution === "verified" && (same(caller, e.from) || nameOf(e.from) === nameOf(caller)) && same(bound, e.to))) proven.push(line);
  }
  if (expected.scope.includes("routes")) {
    const routes = new Set(truth.filter((fact) => fact.startsWith("ROUTE ")).map((fact) => fact.slice(6)));
    for (const edge of edgesOf("ROUTES_TO")) {
      const line = `${edge.from} -> ${nameOf(edge.to)}`;
      if (!routes.has(line)) wrong.push(`ROUTE ${line}`);
      else if (edge.resolution === "verified") proven.push(`ROUTE ${line}`);
      if (edge.resolution !== "verified") unverifiedRoutes.push(`ROUTE ${line}`);
    }
  }
  if (expected.scope.includes("tests")) {
    const wanted = truth.filter((fact) => fact.startsWith("TEST ")).map((fact) => fact.slice(5));
    const emitted = response.nodes.filter((node) => node.kind === "Test").map(refOf);
    for (const test of emitted) if (!wanted.some((name) => sameTest(name, test))) wrong.push(`TEST ${test}`);
    for (const name of wanted) if (emitted.some((test) => sameTest(name, test))) proven.push(`TEST ${name}`);
  }
  for (const [scope, kind, word] of [
    ["implements", "IMPLEMENTS", "IMPLEMENTS"],
    ["inherits", "INHERITS", "INHERITS"],
    ["imports", "IMPORTS", "IMPORT"],
  ] as const) {
    if (!expected.scope.includes(scope)) continue;
    const wanted = truth.filter((fact) => fact.startsWith(`${word} `)).map((fact) => fact.slice(word.length + 1).split(" -> ") as [string, string]);
    const edges = edgesOf(kind).filter((edge) => edge.resolution === "verified" && !edge.to.startsWith("?"));
    const matches = (pair: [string, string], edge: { from: string; to: string }): boolean =>
      word === "IMPORT" ? pair[0] === edge.from && pair[1] === edge.to : same(pair[0], edge.from) && same(pair[1], edge.to);
    for (const edge of edges) if (!wanted.some((pair) => matches(pair, edge))) wrong.push(`${kind} verified ${edge.from} -> ${edge.to}`);
    for (const pair of wanted) if (edges.some((edge) => matches(pair, edge))) proven.push(`${word} ${pair[0]} -> ${pair[1]}`);
  }
  return { wrong, proven, unverifiedRoutes };
}

function filesOf(directory: string): { path: string; content: string }[] {
  const found: { path: string; content: string }[] = [];
  const visit = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      if (statSync(full).isDirectory()) visit(full);
      else if (name.endsWith(".rs")) found.push({ path: path.relative(directory, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
    }
  };
  visit(directory);
  return found;
}

const cargoAvailable = isCargoAvailable();
const bootstrap = bootstrapRustWorkerBinary({ cargoAvailable, binaryExists: () => existsSync(RUST_WORKER_BINARY_PATH), runBuild: buildRustWorkerBinary });

const rows = readdirSync(ROOT).sort();
const expectedOf = (id: string): Expected => JSON.parse(readFileSync(path.join(ROOT, id, "expected.json"), "utf8")) as Expected;

describe.skipIf(!bootstrap.workerReady)("the Rust standard", () => {
  const responses = new Map<string, Response>();

  it("has a fixture for every row of the table and for the scope-attribute rows R-ACT-21 to 23 and the gated-statement and alternatives rows C-CFG-03 to 08, and the qualified-self row C-QSELF-01", () => {
    expect(rows.length).toBe(197);
    expect(rows.filter((id) => !/^[CHIRT]-[A-Z]+-\d{2}$/.test(id))).toEqual([]);
  });

  it("answers every fixture", async () => {
    const run = await runWorkerProtocol({
      requests: rows.map((id) => ({ id, type: "analyze", protocolVersion: "1", files: filesOf(path.join(ROOT, id)) })),
      timeoutMs: 300_000,
    });
    expect(run.exitCode).toBe(0);
    for (const line of run.lines) {
      const response = JSON.parse(line) as Response;
      responses.set(response.id, response);
    }
    expect([...responses.keys()].sort()).toEqual(rows);
    for (const response of responses.values()) expect(["ready", "partial"]).toContain(response.status);
  }, 300_000);

  for (const id of rows) {
    const expected = expectedOf(id);
    it(`${id} (${expected.model}): ${expected.rule}`, () => {
      const response = responses.get(id);
      expect(response, "the worker answered").toBeDefined();
      const judgement = judge(expected, response as Response);
      // Every model: nothing the oracle does not register.
      expect(judgement.wrong).toEqual([]);
      const truth = expected.facts.filter((line) => !line.endsWith("-> NONE"));
      if (expected.model === "positive") {
        expect(truth.filter((fact) => !judgement.proven.includes(fact))).toEqual([]);
        expect(judgement.unverifiedRoutes).toEqual([]);
      } else if (expected.model === "outside") {
        expect(judgement.proven.filter((fact) => !(expected.allowVerified ?? []).includes(fact))).toEqual([]);
      } else {
        expect(truth).toEqual([]);
        expect(judgement.proven).toEqual([]);
      }
    });
  }

  it("keeps every fixture manifest-free and path-free", () => {
    for (const id of rows) {
      const names = readdirSync(path.join(ROOT, id), { recursive: true }).map(String);
      expect(names.filter((name) => /(^|\/)(Cargo\.(toml|lock)|go\.(mod|sum)|package(-lock)?\.json|requirements.*\.txt)$/.test(name)), id).toEqual([]);
    }
  });
});
