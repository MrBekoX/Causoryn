/**
 * The C# framework standard: every row of the rules table is a fixture (`tests/fixtures/standard/csharp/<ROW-ID>/`) with the example files, a `Row.csproj`
 * (no package references) and an `expected.json`. The facts in `expected.json` are what the compiler or the framework itself registers (the table's oracle):
 *   calls    the CALLS edges Roslyn binds (`Kind:From -> Kind:To`)
 *   hier     the INHERITS / IMPLEMENTS edges of the explicit base lists
 *   imports  the file-to-file references of the semantic model
 *   routes   `VERB /path -> Kind:Handler` from ASP.NET Core's EndpointDataSource (`-`: the handler is a lambda or a delegate)
 *   tests    the test names the runner lists (and, for the edge rows, the verified TESTS edges)
 * The model of a row (per variant: the framework version the oracle ran) says what the worker owes:
 * - `positive`: it emits exactly the expected facts, every fact `verified`;
 * - `outside`: the facts are legal but not all inside what the worker proves; it never claims a `verified` fact the oracle does not register (a missing or `heuristic` fact is fine);
 * - `negative`: the example registers no route and no test, and the worker emits none.
 *
 * The test frameworks are not packages of the fixture: a stub assembly with the attribute types of each framework (named like the real assembly, because MSTest 4 is told
 * apart from MSTest 3 by the assembly that declares the attribute) is compiled once into a temporary directory and handed to the adapter as a reference directory.
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeCSharpWorkspace } from "../adapters/csharp-roslyn/src/index.js";
import { buildRoslynWorkerBinary } from "./roslyn-worker-build.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "fixtures", "standard", "csharp");
const WORKER_DLL = path.join(HERE, "..", "native", "roslyn-worker", "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");

type Model = "positive" | "outside" | "negative";

interface VariantFacts {
  readonly model: Model;
  readonly calls?: readonly string[];
  readonly hierarchy?: readonly string[];
  readonly imports?: readonly string[];
  readonly compileOnly?: readonly string[];
  readonly routes?: readonly string[];
  readonly tests?: readonly string[];
  readonly testEdges?: readonly string[];
}

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly feature: "calls" | "hier" | "imports" | "routes" | "tests";
  readonly oracle: { readonly command: string; readonly output: Readonly<Record<string, readonly string[]>> };
  readonly model: Model;
  readonly variants: Readonly<Record<string, VariantFacts>>;
}

interface NodeRef {
  readonly kind: string;
  readonly qualifiedName: string;
}

interface Response {
  readonly nodes: readonly { readonly kind: string; readonly qualifiedName: string; readonly attributes?: Readonly<Record<string, unknown>> }[];
  readonly edges: readonly { readonly kind: string; readonly from: NodeRef; readonly to: NodeRef; readonly resolution: string }[];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Stub assemblies of the test frameworks
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

interface Stub {
  readonly assembly: string;
  readonly namespace: string;
  readonly attributes: readonly string[];
  /** Attribute types that derive from another attribute of the stub (`Theory : Fact`). */
  readonly derived: Readonly<Record<string, string>>;
}

const XUNIT: Stub = {
  assembly: "xunit.core",
  namespace: "Xunit",
  attributes: ["Fact", "InlineData", "MemberData", "ClassData", "Trait", "Collection"],
  derived: { Theory: "Fact" },
};
const NUNIT: Stub = {
  assembly: "nunit.framework",
  namespace: "NUnit.Framework",
  attributes: ["Test", "TestCase", "TestCaseSource", "Theory", "TestFixture", "Values", "Range", "SetUp", "TearDown", "OneTimeSetUp", "OneTimeTearDown", "Ignore", "Category"],
  derived: {},
};
const MSTEST_NAMESPACE = "Microsoft.VisualStudio.TestTools.UnitTesting";
const MSTEST_ATTRIBUTES = ["TestClass", "TestMethod", "DataRow", "TestInitialize", "TestCleanup", "ClassInitialize", "ClassCleanup", "AssemblyInitialize", "Ignore", "TestCategory"];
const MSTEST3: Stub = { assembly: "Microsoft.VisualStudio.TestPlatform.TestFramework", namespace: MSTEST_NAMESPACE, attributes: MSTEST_ATTRIBUTES, derived: { DataTestMethod: "TestMethod" } };
const MSTEST4: Stub = { assembly: "MSTest.TestFramework", namespace: MSTEST_NAMESPACE, attributes: MSTEST_ATTRIBUTES, derived: { DataTestMethod: "TestMethod" } };

const STUB_OF_VARIANT: Readonly<Record<string, Stub>> = {
  xunit2: XUNIT,
  xunit3: XUNIT,
  nunit4: NUNIT,
  nunit5: NUNIT,
  mstest3: MSTEST3,
  mstest4: MSTEST4,
};

function stubSource(stub: Stub): string {
  const type = (name: string, base: string): string =>
    `  [System.AttributeUsage(System.AttributeTargets.All, AllowMultiple = true, Inherited = true)]\n` +
    `  public class ${name}Attribute : ${base}\n  {\n    public ${name}Attribute() { }\n    public ${name}Attribute(params object[] arguments) { }\n` +
    `    public string? Skip { get; set; }\n    public string? DisplayName { get; set; }\n    public string? Description { get; set; }\n  }\n`;
  const lines = [`namespace ${stub.namespace}\n{`];
  for (const name of stub.attributes) lines.push(type(name, "System.Attribute"));
  for (const [name, base] of Object.entries(stub.derived)) lines.push(type(name, `${base}Attribute`));
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

let stubRoot = "";
const stubDirs = new Map<string, string>();

function buildStub(stub: Stub): string {
  const dir = path.join(stubRoot, stub.assembly);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "Stub.cs"), stubSource(stub));
  writeFileSync(
    path.join(dir, `${stub.assembly}.csproj`),
    `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n    <Nullable>enable</Nullable>\n    <AssemblyName>${stub.assembly}</AssemblyName>\n  </PropertyGroup>\n</Project>\n`,
  );
  const out = path.join(dir, "out");
  const build = spawnSync("dotnet", ["build", dir, "-c", "Release", "-o", out, "-nologo", "-v:q", "-m:1"], {
    encoding: "utf8",
    shell: false,
    timeout: 240_000,
    env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: "1", DOTNET_NOLOGO: "1" },
  });
  if (build.status !== 0 || !existsSync(path.join(out, `${stub.assembly}.dll`))) {
    throw new Error(`stub assembly ${stub.assembly} did not build (exit=${String(build.status)}): ${String(build.stdout).slice(-600)}`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;

function sourcesOf(directory: string): { path: string; content: string }[] {
  const found: { path: string; content: string }[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && entry.name.endsWith(".cs")) found.push({ path: path.relative(directory, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
    }
  };
  visit(directory);
  return found;
}

const temps: string[] = [];
const ref = (node: NodeRef): string => `${node.kind}:${node.qualifiedName}`;

function normalizePath(route: string): string {
  return `/${route.replace(/^\/+/, "")}`;
}

interface Emitted {
  readonly calls: ReadonlySet<string>;
  readonly hierarchy: ReadonlySet<string>;
  readonly imports: ReadonlySet<string>;
  /** `VERB /path` of every Endpoint node. */
  readonly endpoints: ReadonlySet<string>;
  /** `VERB /path -> handler` of every verified ROUTES_TO edge. */
  readonly verifiedRoutes: ReadonlySet<string>;
  readonly tests: ReadonlySet<string>;
  readonly testEdges: ReadonlySet<string>;
}

function emittedOf(response: Response): Emitted {
  const verified = (kind: string | readonly string[]) =>
    response.edges.filter((edge) => (typeof kind === "string" ? edge.kind === kind : kind.includes(edge.kind)) && edge.resolution === "verified");
  const endpoints = new Set<string>();
  const tests = new Set<string>();
  for (const node of response.nodes) {
    if (node.kind === "Endpoint") endpoints.add(`${String(node.attributes?.["method"])} ${normalizePath(String(node.attributes?.["path"]))}`);
    if (node.kind === "Test") tests.add(node.qualifiedName);
  }
  const routeKey = (name: string): string => {
    const at = name.indexOf(" ");
    return `${name.slice(0, at)} ${normalizePath(name.slice(at + 1))}`;
  };
  return {
    calls: new Set(verified("CALLS").map((edge) => `${ref(edge.from)} -> ${ref(edge.to)}`)),
    hierarchy: new Set(verified(["INHERITS", "IMPLEMENTS"]).map((edge) => `${edge.kind} ${ref(edge.from)} -> ${ref(edge.to)}`)),
    imports: new Set(verified("IMPORTS").map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`)),
    endpoints,
    verifiedRoutes: new Set(verified("ROUTES_TO").map((edge) => `${routeKey(edge.from.qualifiedName)} -> ${ref(edge.to)}`)),
    tests,
    testEdges: new Set(verified("TESTS").map((edge) => `${ref(edge.from)} -> ${ref(edge.to)}`)),
  };
}

const minus = (emitted: ReadonlySet<string>, allowed: readonly string[]): string[] => [...emitted].filter((fact) => !allowed.includes(fact)).sort();
const lacking = (emitted: ReadonlySet<string>, wanted: readonly string[]): string[] => wanted.filter((fact) => !emitted.has(fact)).sort();

/** The route facts the worker may claim: the endpoint, and a handler only when it is the one the framework registers. */
function checkRoutes(emitted: Emitted, facts: VariantFacts): void {
  const wanted = facts.routes ?? [];
  const keys = wanted.map((fact) => fact.slice(0, fact.indexOf(" -> ")));
  expect(minus(emitted.endpoints, keys)).toEqual([]);
  const handlers = new Map<string, string[]>();
  for (const fact of wanted) {
    const at = fact.indexOf(" -> ");
    handlers.set(fact.slice(0, at), [...(handlers.get(fact.slice(0, at)) ?? []), fact.slice(at + 4)]);
  }
  const wrongHandler = [...emitted.verifiedRoutes].filter((claim) => {
    const at = claim.indexOf(" -> ");
    const known = handlers.get(claim.slice(0, at)) ?? [];
    return !known.includes("-") && !known.includes(claim.slice(at + 4));
  });
  expect(wrongHandler.sort()).toEqual([]);
}

function check(feature: Expected["feature"], facts: VariantFacts, emitted: Emitted): void {
  const exact = facts.model === "positive";
  if (facts.model === "negative") {
    expect([...emitted.endpoints, ...emitted.tests, ...emitted.testEdges].sort()).toEqual([]);
    return;
  }
  switch (feature) {
    case "calls":
      expect(minus(emitted.calls, facts.calls ?? [])).toEqual([]);
      if (exact) expect(lacking(emitted.calls, facts.calls ?? [])).toEqual([]);
      return;
    case "hier":
      expect(minus(emitted.hierarchy, facts.hierarchy ?? [])).toEqual([]);
      if (exact) expect(lacking(emitted.hierarchy, facts.hierarchy ?? [])).toEqual([]);
      return;
    case "imports":
      expect(minus(emitted.imports, [...(facts.imports ?? []), ...(facts.compileOnly ?? [])])).toEqual([]);
      if (exact) expect(lacking(emitted.imports, facts.imports ?? [])).toEqual([]);
      return;
    case "routes": {
      checkRoutes(emitted, facts);
      if (exact) {
        const keys = (facts.routes ?? []).map((fact) => fact.slice(0, fact.indexOf(" -> ")));
        expect(lacking(emitted.endpoints, keys)).toEqual([]);
      }
      return;
    }
    case "tests":
      expect(minus(emitted.tests, facts.tests ?? [])).toEqual([]);
      if (exact) expect(lacking(emitted.tests, facts.tests ?? [])).toEqual([]);
      if (facts.testEdges !== undefined) {
        expect(minus(emitted.testEdges, facts.testEdges)).toEqual([]);
        if (exact) expect(lacking(emitted.testEdges, facts.testEdges)).toEqual([]);
      }
  }
}

// At most three analyses at a time: each one starts an MSBuild evaluation and a worker process.
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  while (running >= 3) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

async function analyze(id: string, variant: string, feature: Expected["feature"]): Promise<Response> {
  const copy = mkdtempSync(path.join(realpathSync(tmpdir()), "csharp-standard-"));
  temps.push(copy);
  const source = path.join(ROOT, id);
  for (const name of readdirSync(source)) if (name !== "expected.json") cpSync(path.join(source, name), path.join(copy, name), { recursive: true });
  const stub = feature === "tests" ? STUB_OF_VARIANT[variant] : undefined;
  const referenceDirs = stub === undefined ? undefined : [stubDirs.get(stub.assembly) as string];
  const result = await analyzeCSharpWorkspace({
    workspaceId: `standard-${id}-${variant}`,
    rootDir: copy,
    files: sourcesOf(copy),
    ...(referenceDirs === undefined ? {} : { referenceDirs }),
    options: { workerDllPath: WORKER_DLL, requestTimeoutMs: 120_000 },
  });
  expect(result.workerAvailable).toBe(true);
  return result as unknown as Response;
}

const rows = existsSync(ROOT) ? readdirSync(ROOT).sort() : [];

describe.skipIf(!dotnetAvailable)("the C# framework standard", () => {
  beforeAll(() => {
    const build = buildRoslynWorkerBinary();
    if (build.status !== 0 || !existsSync(WORKER_DLL)) throw new Error(`worker build failed (exit=${String(build.status)}); tests are not run against a stale binary`);
    stubRoot = mkdtempSync(path.join(realpathSync(tmpdir()), "csharp-standard-stubs-"));
    temps.push(stubRoot);
    for (const stub of new Set(Object.values(STUB_OF_VARIANT))) stubDirs.set(stub.assembly, buildStub(stub));
  }, 600_000);

  afterAll(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("has a fixture for every row of the table", () => {
    expect(rows.length).toBe(178);
  });

  for (const id of rows) {
    const expected = JSON.parse(readFileSync(path.join(ROOT, id, "expected.json"), "utf8")) as Expected;
    for (const [variant, facts] of Object.entries(expected.variants)) {
      const label = Object.keys(expected.variants).length > 1 ? `${id} [${variant}]` : id;
      it.concurrent(
        `${label} (${facts.model}): ${expected.rule}`,
        async () => {
          const response = await slot(() => analyze(id, variant, expected.feature));
          check(expected.feature, facts, emittedOf(response));
        },
        180_000,
      );
    }
  }
});
