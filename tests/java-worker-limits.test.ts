/**
 * Size and shape limits of the Java analyzer: the complexity cap, hostile shapes that must stay
 * linear (very wide classes, bodies, argument lists, import lists), a body at the edge of the work
 * budget, and the 1 MB generated golden run through the built production bundle with its time and
 * peak child memory measured and printed.
 */
import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { MAX_CYCLOMATIC } from "../adapters/jvm-php/src/worker/limits.js";
import { annotatedWithImports, classWith, generatedProject, methodWith } from "./fixtures/java/generated.js";
import { NESTING_SHAPES, nestedSource } from "./fixtures/tree-sitter/hostile-corpus.js";
import { analyzeOne, cyclomatic, edges, names, runProductionWorker } from "./fixtures/java/harness.js";
import { javaBuilders, javaDeepReads, javaManyOwners, javaNestedLocalExtends, javaNestedMemberExtends, javaViewHolders } from "./fixtures/tree-sitter/budget-shapes.js";
import { expectAnswered, runShape } from "./fixtures/tree-sitter/shape-run.js";
import { GOLDEN_STEPS, measureWork } from "./fixtures/tree-sitter/work-meter.js";

/** The V8 flags the host puts on the Java process. */
const JAVA_FLAGS = ["--max-semi-space-size=8"];
const PRELOAD = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "java", "max-rss-preload.cjs");

async function timed<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly ms: number }> {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
}

describe("complexity cap and work budget", () => {
  it("caps the cyclomatic value at 100000 for a body with more decisions", async () => {
    const source = methodWith(120_000, "if(a){}");
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(2_000_000);
    const { value, ms } = await timed(() => analyzeOne(source));
    expect(cyclomatic(value, "Method", "Big.f")).toBe(MAX_CYCLOMATIC);
    expect(value.status).toBe("ready");
    console.info(`java limits: 120000 decisions in one body -> cyclomatic ${String(MAX_CYCLOMATIC)} in ${ms.toFixed(0)} ms`);
  }, 60_000);

  it("counts exactly below the cap", async () => {
    const response = await analyzeOne(methodWith(99_998, "if(a){}"));
    expect(cyclomatic(response, "Method", "Big.f")).toBe(99_999);
  }, 60_000);

  it("keeps the count of a very large body and does not report the cap for it", async () => {
    // Unary expression statements are the shape with the most visited nodes per byte. A file of about
    // 1 MB visits 1.7 million nodes, below the budget of 4 million. A file near the 2 MB request cap
    // is not usable here: the parser itself reaches its 64 MiB memory limit first (PARSE_ABORTED), so
    // the work budget is a second guard that only a smaller parser limit could reach.
    const source = methodWith(330_000, "-a;", "void f(int a)");
    expect(Buffer.byteLength(source, "utf8")).toBeLessThan(1_100_000);
    const { value, ms } = await timed(() => analyzeOne(source));
    expect(value.status).toBe("ready");
    expect(cyclomatic(value, "Method", "Big.f")).toBe(1);
    console.info(`java limits: ${String(Buffer.byteLength(source, "utf8"))} bytes in one body -> cyclomatic 1 in ${ms.toFixed(0)} ms`);
  }, 120_000);

  it("adds the counts of overloads and caps the sum", async () => {
    const source = `class Two {\n void f(boolean a) {${"if(a){}".repeat(60_000)}}\n void f(boolean a, int b) {${"if(a){}".repeat(60_000)}}\n}\n`;
    const response = await analyzeOne(source);
    expect(cyclomatic(response, "Method", "Two.f")).toBe(MAX_CYCLOMATIC);
  }, 60_000);
});

describe("hostile shapes stay linear", () => {
  // Each shape is generated at two sizes, 10x apart. The counted steps of the work budget are the deterministic guard: the larger run takes at most 12x the steps of the smaller one (a
  // walk that grows with the square of the input takes 100x) and never spends the budget. The wall time compares two runs on the same machine, so a slow runner slows both: 25x the smaller run plus 3 s still guards the shapes that take no counted steps.
  const SHAPES: readonly (readonly [string, (count: number) => string])[] = [
    ["members of one class", (count) => classWith(count, (index) => `  int field${String(index)};`)],
    ["methods of one class", (count) => classWith(count, (index) => `  void m${String(index)}(int a) { m${String((index + 1) % count)}(a); }`)],
    ["overloads of one method name", (count) => classWith(count, (index) => `  void same(${"int a,".repeat(index % 8)}int z) { same(1); }`)],
    ["statements in one body", (count) => methodWith(count, "g();")],
    ["arguments of one call", (count) => `class Big { void f() { g(${"1,".repeat(count)}1); } }\n`],
    ["imports", (count) => `package p;\n${Array.from({ length: count }, (_, index) => `import a.b.T${String(index)};`).join("\n")}\nclass Big {}\n`],
    ["enum constants", (count) => `enum E { ${Array.from({ length: count }, (_, index) => `C${String(index)}`).join(", ")} }\n`],
    ["nested types in a chain", (count) => `${Array.from({ length: count }, (_, index) => `class N${String(index)} {`).join("")}${"}".repeat(count)}\n`],
    ["annotations on one method", (count) => `class Big { ${"@A ".repeat(count)} void f() {} }\n`],
    ["parameters of one method", (count) => `class Big { void f(${Array.from({ length: count }, (_, index) => `int p${String(index)}`).join(", ")}) { g(p0); } }\n`],
    ["locals in one body", (count) => methodWith(count, "int x = 1; x.y();")],
    [
      "annotated methods next to many imports",
      (count) => annotatedWithImports(count),
    ],
    ["interfaces in one list", (count) => `class Big implements ${Array.from({ length: count }, (_, index) => `I${String(index)}`).join(", ")} {}\n`],
  ];

  for (const [label, make] of SHAPES) {
    it(`analyzes ${label} in about linear time`, async () => {
      const small = make(2_000);
      const large = make(20_000);
      const first = await timed(() => measureWork("java", [{ path: "App.java", content: small }]));
      const second = await timed(() => measureWork("java", [{ path: "App.java", content: large }]));
      expect(["ready", "partial"]).toContain(second.value.response.status);
      expect(second.value.response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC), `${label}: the work budget was spent`).toBe(false);
      expect(second.value.steps, `${label}: 2,000 took ${String(first.value.steps)} steps, 20,000 took ${String(second.value.steps)} steps`).toBeLessThanOrEqual(12 * first.value.steps + 16);
      expect(second.value.steps).toBeLessThan(GOLDEN_STEPS);
      expect(second.ms, `${label}: 2,000 took ${first.ms.toFixed(0)} ms, 20,000 took ${second.ms.toFixed(0)} ms`).toBeLessThan(25 * Math.max(first.ms, 40) + 3_000);
    }, 120_000);
  }

});

describe("production bundle", () => {
  it("ends 100,000 levels of nesting with one diagnostic per file and keeps the other files", async () => {
    for (const shape of NESTING_SHAPES) {
      const files = [
        { path: "Deep.java", content: nestedSource("java", shape, 100_000) },
        { path: "After.java", content: "class After { void ok() {} }\n" },
      ];
      const run = await runProductionWorker(files, 120_000);
      expect(run.exitCode, `${shape}: ${run.stderr}`).toBe(0);
      const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
      expect(names(response, "File"), shape).toEqual(["After.java", "Deep.java"]);
      expect(response.diagnostics.filter((entry) => entry.relativePath === "Deep.java"), shape).toHaveLength(1);
      expect(response.status, shape).toBe("partial");
      expect(names(response, "Class"), shape).toContain("After");
    }
  }, 240_000);
});

describe("1 MB generated golden through the production bundle", () => {
  it("analyzes about 1 MB of Java without a diagnostic, within the wall-time backstop and with the child under 450 MiB", async () => {
    const source = generatedProject(1_000_000);
    const bytes = Buffer.byteLength(source, "utf8");
    expect(bytes).toBeGreaterThanOrEqual(1_000_000);
    expect(bytes).toBeLessThan(1_100_000);
    const started = performance.now();
    const run = await runProductionWorker([{ path: "Gen.java", content: source }], 120_000, { v8Flags: [...JAVA_FLAGS, "--require", PRELOAD], permission: false });
    const wallMs = performance.now() - started;
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.responses).toHaveLength(1);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
    const maxRssKiB = Number(/test: maxrss (\d+)/u.exec(run.stderr)?.[1]);
    expect(Number.isFinite(maxRssKiB), run.stderr).toBe(true);
    const rssMiB = maxRssKiB / 1024;
    const responseMs = run.responseTimesMs[0] ?? wallMs;

    const nodeCounts: Record<string, number> = {};
    for (const entry of response.nodes) nodeCounts[entry.kind] = (nodeCounts[entry.kind] ?? 0) + 1;
    const edgeCounts: Record<string, number> = {};
    for (const entry of response.edges) edgeCounts[entry.kind] = (edgeCounts[entry.kind] ?? 0) + 1;
    console.info(
      `java golden: ${String(bytes)} bytes, response in ${responseMs.toFixed(0)} ms (process ${wallMs.toFixed(0)} ms), peak child RSS ${rssMiB.toFixed(1)} MiB, ` +
        `status ${response.status}, nodes ${JSON.stringify(nodeCounts)}, edges ${JSON.stringify(edgeCounts)}, diagnostics ${String(response.diagnostics.length)}`,
    );

    expect(response.status).toBe("ready");
    expect(response.diagnostics).toEqual([]);
    expect(wallMs).toBeLessThan(30_000);
    expect(rssMiB).toBeLessThan(450);
    expect(edges(response, "TESTS").length).toBeGreaterThan(0);
    expect(edges(response, "ROUTES_TO").length).toBeGreaterThan(0);
    expect(edges(response, "INHERITS").length).toBeGreaterThan(0);
  }, 180_000);
});

describe("java fields and static calls in one request (1 MB)", () => {
  // The question whether a field of the name of a type may be in scope is asked for every call on a type name, and it must cost the same however many fields the
  // request declares: 40,000 fields and 40,000 calls took 27 s when every call scanned every field.
  const FIELDS = 40_000;
  const CALLS = 40_000;
  const fields = `package p;\nclass F {\n${Array.from({ length: FIELDS }, (_, at) => `  int x${String(at)};`).join("\n")}\n}\n`;
  const caller = `package p;\nclass A {\n  void m() {\n${Array.from({ length: CALLS }, () => "    K.s();").join("\n")}\n  }\n}\n`;
  const target = "package p;\nclass K { static void s() {} }\n";

  it("is about 1 MB of source in three files", () => {
    expect(Buffer.byteLength(fields, "utf8") + Buffer.byteLength(caller, "utf8")).toBeGreaterThan(900_000);
    expect(Buffer.byteLength(fields, "utf8") + Buffer.byteLength(caller, "utf8")).toBeLessThan(1_100_000);
  });

  it("proves the static calls without spending the work budget, within the wall-time backstop", async () => {
    const started = performance.now();
    const run = await runProductionWorker([{ path: "p/F.java", content: fields }, { path: "p/K.java", content: target }, { path: "p/A.java", content: caller }], 120_000, { v8Flags: JAVA_FLAGS, permission: false });
    const seconds = (performance.now() - started) / 1000;
    expect(run.exitCode, run.stderr).toBe(0);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
    console.info(`java fields: ${String(FIELDS)} fields, ${String(CALLS)} calls, ${seconds.toFixed(2)} s`);
    expect(response.status).toBe("ready");
    expect(edges(response, "CALLS").filter((edge) => edge.to.qualifiedName === "p.K.s" && edge.resolution === "verified")).toHaveLength(1);
    // 40,000 calls that each scan 40,000 fields are 1.6 billion steps, far over the budget of 1,000,000; the shared question costs 80,005 steps (measured), so the budget is not spent.
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);
});

describe("java local and anonymous classes nested hundreds of levels deep (29 KB and 30 KB)", () => {
  // The name of a type read inside nested bodies asks every enclosing type for the member types it declares and inherits. Each answer is asked once per type and name, and the
  // chain of enclosing types is followed through the declaration that holds each one, so the cost of a name grows with the depth, not with its square: 600 nested local
  // classes took 11 s and 400 classes nested in anonymous bodies took 12 s when every question walked the chain again.
  const nested = (depth: number, open: string, close: string): string =>
    `package p; class A { static void foo() {} void m() { class K { K() {} }\n${Array.from({ length: depth }, (_, at) => `${open.replace("%d", String(at))}\n`).join("")}${close.repeat(depth)}\n} }\n`;
  const local = nested(600, "class C%d { void g() { new K(); } void n() {", "} }");
  const anonymous = nested(400, "new B() { void h() { class C%d { void g() { new K(); } void n() {", "} } } };");
  const base = { path: "p/B.java", content: "package p; class B { }\n" };

  it("are about 29 KB and 30 KB of source", () => {
    expect(Buffer.byteLength(local, "utf8")).toBeGreaterThan(25_000);
    expect(Buffer.byteLength(local, "utf8")).toBeLessThan(35_000);
    expect(Buffer.byteLength(anonymous, "utf8")).toBeGreaterThan(25_000);
    expect(Buffer.byteLength(anonymous, "utf8")).toBeLessThan(35_000);
  });

  it("600 nested local classes: every constructor call of the outer local class is proven, within the wall-time backstop (the file is partial: its deepest names are cut)", async () => {
    const started = performance.now();
    const run = await runProductionWorker([base, { path: "p/A.java", content: local }], 120_000, { v8Flags: JAVA_FLAGS, permission: false });
    const seconds = (performance.now() - started) / 1000;
    expect(run.exitCode, run.stderr).toBe(0);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
    console.info(`java nested local classes: 600 levels, ${seconds.toFixed(2)} s`);
    // The qualified names of the deepest classes are longer than a name is kept, so the file is reported as not fully analyzed (a cut name), and the local class is still proven.
    expect(response.status, JSON.stringify(response.diagnostics)).toBe("partial");
    expect(edges(response, "CALLS").filter((edge) => edge.to.qualifiedName.endsWith("K.K") && edge.resolution === "verified")).toHaveLength(600);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);

  it("400 local classes nested in anonymous bodies: every call is read, the work budget is not spent, and the answer comes within the wall-time backstop", async () => {
    const started = performance.now();
    const run = await runProductionWorker([base, { path: "p/A.java", content: anonymous }], 120_000, { v8Flags: JAVA_FLAGS, permission: false });
    const seconds = (performance.now() - started) / 1000;
    expect(run.exitCode, run.stderr).toBe(0);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
    console.info(`java local classes in anonymous bodies: 400 levels, ${seconds.toFixed(2)} s`);
    expect(response.status, JSON.stringify(response.diagnostics)).toBe("partial");
    expect(edges(response, "CALLS").filter((edge) => edge.to.qualifiedName.endsWith("K.K"))).toHaveLength(400);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);

  it("400 local classes nested in anonymous bodies: the walk costs at most 400,000 steps of the work budget (measured: 319,600)", async () => {
    const { response, steps } = await measureWork("java", [base, { path: "p/A.java", content: anonymous }]);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(400_000);
  }, 120_000);
});

describe("java anonymous bodies that each create a local class declared before, nested 36 levels (3 KB)", () => {
  // Every level holds an anonymous creation of a local class in the initializer of the previous level, and reads a local class of the method. An anonymous supertype
  // that was read again for every earlier level doubled the work every two levels: 36 levels took 98 s. The supertypes of the bodies around a name are checked once per
  // list of bodies, and a name asks each body of its chain once, so the work follows the depth.
  const chain = (depth: number): string => {
    const supertypes = Array.from({ length: depth }, (_, at) => `class S${String(at)} { }`).join("\n");
    const open = Array.from({ length: depth }, (_, at) => `new S${String(at)}() { void h() { class L${String(at)} { void g() { new K(); } {`).join("\n");
    const close = Array.from({ length: depth }, () => "} } } };").join("\n");
    return `package p; class A { void m() { class K { K() {} }\n${supertypes}\nclass L { {\n${open}\n${close}\n} } } }\n`;
  };

  it("36 levels are about 3 KB of source", () => {
    expect(Buffer.byteLength(chain(36), "utf8")).toBeGreaterThan(2_500);
    expect(Buffer.byteLength(chain(36), "utf8")).toBeLessThan(3_500);
  });

  it.each([36, 400])("%i levels: every call is read within the wall-time backstop, and none is proven", async (depth) => {
    const started = performance.now();
    const run = await runProductionWorker([{ path: "p/A.java", content: chain(depth) }], 120_000, { v8Flags: JAVA_FLAGS, permission: false });
    const seconds = (performance.now() - started) / 1000;
    expect(run.exitCode, run.stderr).toBe(0);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
    console.info(`java anonymous creations of local classes: ${String(depth)} levels, ${seconds.toFixed(2)} s`);
    const calls = edges(response, "CALLS").filter((edge) => edge.to.qualifiedName.endsWith("K.K"));
    expect(calls).toHaveLength(depth);
    // The supertype of each body is a local class of the method, which a name read in the body may be told from only by where the creation stands: the name is open.
    expect(calls.filter((edge) => edge.resolution === "verified")).toHaveLength(0);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(30);
  }, 180_000);
});

describe("java thousands of reads of local classes inside local classes nested 2,000 levels deep (about 290 KB)", () => {
  // 6,000 local classes are declared in one method, and the innermost of 2,000 nested local classes creates each of them once. Whether a member type of the name hides a local
  // class was asked of every class around the read, one by one, for every read: 44 s. Each class keeps jump pointers and the classes that declare a member type of a name are
  // read from an index, so a read costs a logarithm of the depth.
  const depth = 2000;
  const reads = 6000;
  const source = (): string => {
    const declarations = Array.from({ length: reads }, (_, at) => `class K${String(at)} { K${String(at)}() {} }`).join(" ");
    const open = Array.from({ length: depth }, (_, at) => `class L${String(at)} { void g() { `).join("");
    const close = "} } ".repeat(depth);
    const creations = Array.from({ length: reads }, (_, at) => `new K${String(at)}();`).join(" ");
    return `package p; class A { void m() { ${declarations} ${open}${creations} ${close}} }
`;
  };

  it("is about 290 KB of source", () => {
    expect(Buffer.byteLength(source(), "utf8")).toBeGreaterThan(250_000);
    expect(Buffer.byteLength(source(), "utf8")).toBeLessThan(330_000);
  });

  it("every read is proven, within the wall-time backstop through the production command line (about 3 s without its size flag)", async () => {
    const started = performance.now();
    const run = await runProductionWorker([{ path: "p/A.java", content: source() }], 120_000, { v8Flags: JAVA_FLAGS, permission: false });
    const seconds = (performance.now() - started) / 1000;
    expect(run.exitCode, run.stderr).toBe(0);
    const response = run.responses[0] as unknown as Awaited<ReturnType<typeof analyzeOne>>;
    console.info(`java local classes read at depth ${String(depth)}: ${String(reads)} reads, ${seconds.toFixed(2)} s`);
    const calls = edges(response, "CALLS").filter((edge) => /\.K\d+\.K\d+$/u.test(edge.to.qualifiedName));
    expect(calls).toHaveLength(reads);
    expect(calls.filter((edge) => edge.resolution === "verified")).toHaveLength(reads);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(seconds, `took ${seconds.toFixed(2)} s`).toBeLessThan(40);
  }, 180_000);
});

describe("java walks the input makes long: each shape is answered through the production command line, within the wall-time backstop", () => {
  // Every walk of the call resolver (the classes around a read, the owners of a member type, the local classes of a file) pays its steps to one budget of the request. A shape
  // that is cheap enough is answered whole; a shape that is not stops on the budget, and its later calls are heuristic (never verified). The request is never an error.
  it("many classes declare a member type of the name that thousands of local classes read: every read is proven", async () => {
    const run = await runShape("java", javaManyOwners(10_000, 3000), "many-owners");
    expectAnswered(run);
    expect(run.response.status).toBe("ready");
    expect(run.verified).toBe(3000);
  }, 120_000);

  it("a thousand nested local classes read thousands of top-level classes: the request is answered", async () => {
    const run = await runShape("java", javaDeepReads(1000, 3000), "deep-reads");
    expectAnswered(run);
    expect(run.calls.length).toBe(3000);
  }, 120_000);

  it("the same reads of local classes declared in the method are proven", async () => {
    const run = await runShape("java", javaDeepReads(1000, 3000, { local: true }), "deep-local-reads");
    expectAnswered(run);
    expect(run.verified).toBe(3000);
  }, 120_000);

  it.each([150, 190, 200])("local classes whose names are %i characters long: the request is answered, the long names are cut with a diagnostic", async (pad) => {
    const run = await runShape("java", javaDeepReads(1000, 1500, { local: true, pad }), `names-${String(pad)}`);
    expectAnswered(run);
    expect(run.calls.length).toBe(1500);
  }, 120_000);

  it.each([450, 600, 5000])("%i nested local classes that each extend a class: no ADAPTER_INTERNAL status, the request is ready or partial", async (depth) => {
    const run = await runShape("java", javaNestedLocalExtends(depth), `local-extends-${String(depth)}`);
    expectAnswered(run);
    // At 5,000 levels the syntax tree is deeper than the walk reads, and the calls below that depth are not read (one diagnostic says so).
    if (depth < 5000) expect(run.calls.length).toBeGreaterThan(0);
    else expect(run.response.diagnostics.length).toBeGreaterThan(0);
  }, 120_000);

  it.each([450, 5000])("%i nested member classes that each extend a class: no ADAPTER_INTERNAL status, the request is ready or partial", async (depth) => {
    const run = await runShape("java", javaNestedMemberExtends(depth), `member-extends-${String(depth)}`);
    expectAnswered(run);
  }, 120_000);
});

describe("java thousands of classes that each declare and read a nested Builder or ViewHolder", () => {
  // The walk that finds the nearest class that declares a member type of the name is shared by the classes of a chain: 2,000 generated messages (a `Builder` each) and 2,000 adapters
  // (a `ViewHolder` each) use a small part of the work budget, keep every call proven and are answered in seconds.
  it("2,000 classes that each declare a nested Builder and read it: every call is proven and the work budget is not spent", async () => {
    const run = await runShape("java", javaBuilders(2000), "builders-2000");
    expectAnswered(run);
    expect(run.response.status).toBe("ready");
    expect(run.budgetDiagnostics).toBe(0);
    expect(run.verified).toBe(2 * 2000);
  }, 120_000);

  it("2,000 adapters that each declare a ViewHolder and read it: every creation is proven and the work budget is not spent", async () => {
    const run = await runShape("java", javaViewHolders(2000), "viewholders-2000");
    expectAnswered(run);
    expect(run.budgetDiagnostics).toBe(0);
    expect(run.verified).toBe(2000);
  }, 120_000);
});
