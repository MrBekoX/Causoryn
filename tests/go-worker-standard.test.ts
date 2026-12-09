/**
 * The Go standard: every row of the rules table is a fixture (`tests/fixtures/standard/go/<ROW-ID>/`) with the example files and an `expected.json`. The facts in `expected.json` are what the
 * real tool printed (the table's oracle: `go/types` through `go/packages` for calls, embedding and imports, the framework's own route table, `go test -list` and `go test -json` for tests); the
 * oracle's literal output is stored next to them. The model of a row says what the worker owes:
 * - `positive`: it emits every fact of the oracle as a `verified` edge, a route or a test, and nothing that the oracle contradicts;
 * - `outside`: the facts are legal and certain for the tool but not proven by the worker; it may give a `heuristic` edge, an `unresolved` edge or nothing, and it never claims a fact `verified`, or emits a
 *   route or a test, that the oracle contradicts;
 * - `negative`: the oracle has no fact of that kind for the example; the worker emits nothing that the oracle does not register.
 * The worker is driven the way the product does: one `analyze` request holding every `.go` file as `files` and every `go.mod` as `moduleFiles`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "fixtures", "standard", "go");
const WORKER_DIR = path.join(HERE, "..", "native", "go-worker");
const WORKER_BINARY = path.join(WORKER_DIR, "bin", "go-worker-standard.exe");
const GO_BINARY = process.env["CAUSORYN_GO_BINARY"]?.trim() || "go";
const goAvailable = spawnSync(GO_BINARY, ["version"], { encoding: "utf8", shell: false }).status === 0;

type Model = "positive" | "outside" | "negative";

interface Alt {
  readonly compiled: readonly string[];
  readonly calls: readonly string[];
  readonly embeds: readonly string[];
  readonly imports: readonly string[];
}

interface Facts {
  readonly calls?: readonly string[];
  readonly alts?: readonly Alt[];
  readonly ignoredFiles?: readonly string[];
  readonly embeds?: readonly (readonly [string, string, string])[];
  readonly imports?: readonly { readonly file: string; readonly path: string; readonly kind: string; readonly files: readonly string[] }[];
  readonly routes?: readonly (readonly [string, string, string])[];
  readonly listed?: readonly string[];
  readonly required?: readonly string[];
  readonly subtests?: readonly string[];
}

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly kind: "calls" | "embed" | "imports" | "routes" | "tests";
  readonly model: Model;
  readonly oracle: { readonly command: readonly string[]; readonly output: string };
  readonly facts: Facts;
}

interface Ref {
  readonly kind: string;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

interface Response {
  readonly status: string;
  readonly nodes: readonly (Ref & { readonly attributes?: Readonly<Record<string, unknown>> })[];
  readonly edges: readonly { readonly kind: string; readonly from: Ref; readonly to: Ref; readonly resolution: string; readonly evidence?: readonly { readonly span?: { readonly startLine: number } }[] }[];
}

interface Edge {
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  readonly resolution: string;
  readonly lines: readonly number[];
}

function filesOf(directory: string): { files: { path: string; content: string }[]; moduleFiles: { relativePath: string; content: string }[] } {
  const files: { path: string; content: string }[] = [];
  const moduleFiles: { relativePath: string; content: string }[] = [];
  const visit = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const relative = path.relative(directory, full).split(path.sep).join("/");
      if (statSync(full).isDirectory()) visit(full);
      else if (name.endsWith(".go")) files.push({ path: relative, content: readFileSync(full, "utf8") });
      else if (name === "go.mod") moduleFiles.push({ relativePath: relative, content: readFileSync(full, "utf8") });
    }
  };
  visit(directory);
  return { files, moduleFiles };
}

function analyze(directory: string): Response {
  const { files, moduleFiles } = filesOf(directory);
  const request = { id: "row", type: "analyze", protocolVersion: "1", files, ...(moduleFiles.length > 0 ? { moduleFiles } : {}) };
  const run = spawnSync(WORKER_BINARY, [], { input: `${JSON.stringify(request)}\n`, encoding: "utf8", shell: false, maxBuffer: 64 * 1024 * 1024 });
  expect(run.status).toBe(0);
  return JSON.parse(run.stdout.split("\n")[0] ?? "") as Response;
}

const refOf = (ref: Ref): string => {
  if (ref.kind === "Endpoint") return `endpoint(${ref.qualifiedName})@${ref.relativePath ?? ""}`;
  if (ref.kind === "UnknownExternal") return `ext::${ref.qualifiedName}`;
  return `${ref.relativePath ?? ""}::${ref.qualifiedName}`;
};

/** A File node prints as `a/b.go::a/b.go`: its path. */
const fileRef = (ref: string): string => {
  const at = ref.indexOf("::");
  return at > 0 && ref.slice(0, at) === ref.slice(at + 2) ? ref.slice(0, at) : ref;
};

const fileOfRef = (ref: string): string => ref.split("::")[0] ?? "";

function edgesOf(response: Response): Edge[] {
  return response.edges
    .filter((edge) => edge.kind !== "CONTAINS")
    .map((edge) => ({
      kind: edge.kind,
      from: refOf(edge.from),
      to: refOf(edge.to),
      resolution: edge.resolution,
      lines: [...new Set((edge.evidence ?? []).map((evidence) => evidence.span?.startLine ?? 0))].sort((a, b) => a - b),
    }));
}

interface Judgement {
  /** What the oracle contradicts: a verified edge, a route or a test that the tool does not have. */
  readonly wrong: string[];
  /** What the worker does not give as the oracle has it (a missing or non-verified fact, a heuristic edge to another workspace node). */
  readonly gaps: string[];
}

function judgeCalls(expected: Expected, edges: readonly Edge[], tests: boolean, out: Judgement): void {
  const facts = expected.facts;
  const oracle = new Set(facts.calls ?? []);
  const ignored = new Set(facts.ignoredFiles ?? []);
  for (const edge of edges) {
    if (!["CALLS", "TESTS"].includes(edge.kind) || edge.resolution !== "verified") continue;
    for (const line of edge.lines) {
      const key = `${edge.from}|${edge.to}|${line}`;
      const label = `${edge.kind} ${edge.from} -> ${edge.to} at line ${line}`;
      if (oracle.has(key)) {
        for (const alt of facts.alts ?? []) if (alt.compiled.includes(fileOfRef(edge.from)) && !alt.calls.includes(key)) out.wrong.push(`${label} does not hold in another build context`);
      } else if (ignored.has(fileOfRef(edge.from))) out.gaps.push(`${label} is verified in a file excluded by build constraints`);
      else out.wrong.push(`${label} is verified but the oracle has no such call`);
    }
  }
  if (tests) return;
  for (const key of oracle) {
    const [from, to, line] = key.split("|") as [string, string, string];
    if (!edges.some((edge) => edge.kind === "CALLS" && edge.resolution === "verified" && edge.from === from && edge.to === to && edge.lines.includes(Number(line)))) out.gaps.push(`call ${key} has no verified CALLS edge`);
  }
  for (const edge of edges) {
    if (edge.kind !== "CALLS" || edge.resolution !== "heuristic" || edge.to.startsWith("ext::")) continue;
    for (const line of edge.lines) if (!oracle.has(`${edge.from}|${edge.to}|${line}`)) out.gaps.push(`heuristic CALLS ${edge.from} -> ${edge.to} at line ${line} is not an oracle call`);
  }
}

function judgeEmbeds(expected: Expected, edges: readonly Edge[], out: Judgement): void {
  const facts = expected.facts;
  const embeds = facts.embeds ?? [];
  const oracle = new Set(embeds.filter(([, , kind]) => kind === "workspace").map(([owner, target]) => `${owner}|${target}`));
  const ignored = new Set(facts.ignoredFiles ?? []);
  const inherits = edges.filter((edge) => edge.kind === "INHERITS");
  for (const edge of inherits) {
    if (edge.resolution !== "verified") continue;
    const key = `${edge.from}|${edge.to}`;
    if (oracle.has(key)) {
      for (const alt of facts.alts ?? []) if (alt.compiled.includes(fileOfRef(edge.from)) && !alt.embeds.includes(key)) out.wrong.push(`INHERITS ${key} does not hold in another build context`);
    } else if (ignored.has(fileOfRef(edge.from))) out.gaps.push(`INHERITS ${key} is verified in a file excluded by build constraints`);
    else out.wrong.push(`INHERITS ${key} is verified but the oracle has no such embedded type`);
  }
  for (const [owner, target, kind] of embeds) {
    const got = inherits.filter((edge) => edge.from === owner);
    if (kind === "workspace" ? !got.some((edge) => edge.to === target && edge.resolution === "verified") : got.length === 0) out.gaps.push(`embedding ${owner} -> ${target} (${kind}) is not reported as the oracle has it`);
  }
}

function judgeImports(expected: Expected, edges: readonly Edge[], out: Judgement): void {
  const facts = expected.facts;
  const imports = facts.imports ?? [];
  const allowed = new Map<string, Set<string>>();
  for (const entry of imports) allowed.set(entry.file, new Set([...(allowed.get(entry.file) ?? []), ...entry.files]));
  const ignored = new Set(facts.ignoredFiles ?? []);
  const found = edges.filter((edge) => edge.kind === "IMPORTS");
  for (const edge of found) {
    if (edge.resolution !== "verified") continue;
    const file = fileRef(edge.from);
    const target = fileRef(edge.to);
    const label = `IMPORTS ${file} -> ${target}`;
    if (allowed.get(file)?.has(target) === true) {
      for (const alt of facts.alts ?? []) if (alt.compiled.includes(file) && !alt.imports.includes(`${file}|${target}`)) out.wrong.push(`${label} does not hold in another build context`);
    } else if (ignored.has(file)) out.gaps.push(`${label} is verified in a file excluded by build constraints`);
    else out.wrong.push(`${label} is verified but the oracle's package does not compile that file`);
  }
  for (const entry of imports) {
    const own = found.filter((edge) => fileRef(edge.from) === entry.file);
    if (entry.kind === "workspace") {
      const linked = new Set(own.filter((edge) => edge.resolution === "verified").map((edge) => fileRef(edge.to)));
      if (entry.files.some((file) => !linked.has(file))) out.gaps.push(`import ${entry.file} ${entry.path} is not verified to every file of the package`);
    } else if (entry.kind === "unresolved" && own.some((edge) => edge.resolution === "verified" && edge.to === `ext::${entry.path}`)) out.wrong.push(`import ${entry.file} ${entry.path} is verified although it does not resolve`);
  }
}

const STANDARD_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "CONNECT", "TRACE"];

function judgeRoutes(expected: Expected, response: Response, edges: readonly Edge[], out: Judgement): void {
  const routes = expected.facts.routes ?? [];
  const byPath = new Map<string, Map<string, string>>();
  for (const [method, route, handler] of routes) byPath.set(route, (byPath.get(route) ?? new Map()).set(method, handler));
  const covered = (method: string, route: string): string | undefined => {
    const methods = byPath.get(route);
    if (methods === undefined) return undefined;
    if (methods.has(method)) return methods.get(method);
    if (method === "*" && STANDARD_METHODS.every((name) => methods.has(name)) && new Set(STANDARD_METHODS.map((name) => methods.get(name))).size === 1) return methods.get("GET");
    return undefined;
  };
  const endpoints = response.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName.split(" ") as [string, string]);
  for (const [method, route] of endpoints) {
    if (covered(method, route) === undefined) out.wrong.push(`Endpoint '${method} ${route}' is emitted but the framework registers no such route`);
  }
  const routesTo = edges.filter((edge) => edge.kind === "ROUTES_TO");
  const endpointOf = (ref: string): [string, string] | undefined => {
    const match = /^endpoint\((\S+) (.*)\)@/.exec(ref);
    return match === null ? undefined : [match[1] ?? "", match[2] ?? ""];
  };
  const targetOf = (ref: string): string => (ref.includes("::") ? ref.slice(ref.indexOf("::") + 2) : ref);
  for (const edge of routesTo) {
    const endpoint = endpointOf(edge.from);
    const handler = endpoint === undefined ? undefined : covered(endpoint[0], endpoint[1]);
    if (endpoint !== undefined && handler !== undefined && edge.resolution === "verified" && handler !== targetOf(edge.to)) out.wrong.push(`ROUTES_TO ${endpoint[0]} ${endpoint[1]} -> ${edge.to} is verified but the framework's handler is ${handler}`);
  }
  for (const [method, route, handler] of routes) {
    const hits = endpoints.filter(([m, p]) => p === route && (m === method || m === "*") && covered(m, p) !== undefined);
    if (hits.length === 0) out.gaps.push(`route ${method} ${route} has no Endpoint`);
    else if (!hits.some(([m, p]) => routesTo.some((edge) => { const e = endpointOf(edge.from); return e?.[0] === m && e[1] === p && edge.resolution === "verified" && targetOf(edge.to) === handler; }))) out.gaps.push(`route ${method} ${route} has no verified ROUTES_TO ${handler}`);
  }
}

function judgeTests(expected: Expected, response: Response, edges: readonly Edge[], out: Judgement): void {
  const listed = new Set(expected.facts.listed ?? []);
  const emitted = new Set<string>();
  for (const node of response.nodes.filter((entry) => entry.kind === "Test")) {
    const file = node.relativePath ?? "";
    const directory = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
    const key = `${directory}|${node.qualifiedName.slice(node.qualifiedName.indexOf(".") + 1)}`;
    emitted.add(key);
    if (!listed.has(key)) out.wrong.push(`Test ${file}::${node.qualifiedName} is emitted but 'go test -list' does not list it`);
  }
  for (const key of expected.facts.required ?? []) if (!emitted.has(key)) out.gaps.push(`test ${key} has no Test node`);
  if ((expected.facts.subtests ?? []).length > 0) out.gaps.push("subtests are not modelled");
  if (expected.facts.calls !== undefined) judgeCalls(expected, edges, true, out);
}

function judge(expected: Expected, response: Response): Judgement {
  const out: Judgement = { wrong: [], gaps: [] };
  const edges = edgesOf(response);
  if (expected.kind === "routes") judgeRoutes(expected, response, edges, out);
  else if (expected.kind === "tests") judgeTests(expected, response, edges, out);
  else {
    if (expected.kind === "embed") judgeEmbeds(expected, edges, out);
    if (expected.kind === "imports") judgeImports(expected, edges, out);
    judgeCalls(expected, edges, false, out);
  }
  return out;
}

const rows = readdirSync(ROOT).sort();

describe.skipIf(!goAvailable)("the Go standard", () => {
  beforeAll(() => {
    mkdirSync(path.dirname(WORKER_BINARY), { recursive: true });
    const build = spawnSync(GO_BINARY, ["build", "-o", WORKER_BINARY, "./cmd/worker"], { cwd: WORKER_DIR, encoding: "utf8", shell: false, timeout: 600_000 });
    expect(build.status, build.stderr).toBe(0);
  }, 600_000);

  it("has a fixture for every row of the table", () => {
    expect(rows.length).toBe(255);
  });

  for (const id of rows) {
    const directory = path.join(ROOT, id);
    const expected = JSON.parse(readFileSync(path.join(directory, "expected.json"), "utf8")) as Expected;
    it(`${id} (${expected.model}): ${expected.rule}`, () => {
      expect(expected.oracle.output.length).toBeGreaterThan(0);
      const response = analyze(directory);
      expect(response.status).not.toBe("error");
      const verdict = judge(expected, response);
      expect(verdict.wrong).toEqual([]);
      if (expected.model !== "outside") expect(verdict.gaps).toEqual([]);
    });
  }
});
