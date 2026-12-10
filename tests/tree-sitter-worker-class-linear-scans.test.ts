/**
 * Two reads that are made for each route, each test or each text must not walk what they read again for every one of them.
 *
 * - The unicode escape scan of a Java file (`hasDangerousEscape`) matches each run of backslashes once. A pattern that restarts at every backslash of a run and scans the rest of it
 *   costs the square of the run (a string of 320 000 backslashes took half a minute). The guard is the time of one size against four times that size on the same machine (a linear
 *   scan takes about four times as long, a quadratic one sixteen times), plus one request with a very long run through the worker.
 * - The first segment of a qualified annotation name (`headIsType`) is looked up once for each distinct head of a file, however many routes or tests carry it. The guard is the number of
 *   type lookups of the index at n and at 4n members: it must not grow with n.
 */
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasDangerousEscape } from "../adapters/jvm-php/src/worker/common/java-escapes.js";
import { SymbolIndex } from "../adapters/jvm-php/src/worker/common/symbols.js";
import { analyzeJava } from "./fixtures/java/harness.js";

/** The most that four times the input may cost: a linear scan is near 4, a quadratic one near 16 and more. */
const MAX_RATIO = 9;

/** The shortest time that is measured (a time below it is the timer, not the scan). */
const FLOOR_MS = 3;

/** The shortest time of a whole request that is measured: a request has a fixed cost (the parse of a small file, the response), and a collection pause is about as long as the scan. */
const REQUEST_FLOOR_MS = 40;

function best(work: () => void, runs = 3): number {
  let low = Number.POSITIVE_INFINITY;
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now();
    work();
    low = Math.min(low, performance.now() - started);
  }
  return low;
}

describe("the unicode escape scan reads a run of backslashes once", () => {
  const shapes: readonly (readonly [string, (n: number) => string, boolean])[] = [
    ["a run of backslashes in a string, then a harmless escape", (n) => `class C { String s = "${"\\".repeat(n)}x"; String t = "\\u0041"; }`, false],
    ["a run of backslashes in a comment", (n) => `class C { /* ${"\\".repeat(n)} */ }`, false],
    ["a run of backslashes that ends in a dangerous escape (odd run)", (n) => `class C { String s = "${"\\".repeat(2 * n)}\\u0022"; }`, true],
    ["an even run before u0022 is no escape", (n) => `class C { String s = "${"\\".repeat(2 * n)}u0022"; }`, false],
    ["many runs of two backslashes", (n) => `class C { String s = "${"\\\\a".repeat(n)}"; }`, false],
  ];

  it.each(shapes)("%s: four times the input costs about four times as much", (_title, text, dangerous) => {
    const small = 20_000;
    expect(hasDangerousEscape(text(small))).toBe(dangerous);
    const t1 = best(() => hasDangerousEscape(text(small)), 2);
    const t4 = best(() => hasDangerousEscape(text(4 * small)), 2);
    expect(t4, `n=${small}: ${t1.toFixed(1)} ms, 4n: ${t4.toFixed(1)} ms`).toBeLessThanOrEqual(MAX_RATIO * Math.max(t1, FLOOR_MS));
  });

  it("a request with a string of 320 000 backslashes costs about four times the one with 80 000, and the file is read (the run is no escape, the other one is harmless)", async () => {
    const request = (run: number): string => `package p;\nclass C {\n  String s = "${"\\".repeat(run)}x";\n  String t = "\\u0041";\n  void f() { }\n  void g() { f(); }\n}\n`;
    const timed = async (run: number): Promise<number> => {
      let low = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const started = performance.now();
        const response = await analyzeJava([{ path: "p/C.java", content: request(run) }]);
        low = Math.min(low, performance.now() - started);
        expect(response.edges.filter((edge) => edge.kind === "CALLS").map((edge) => edge.resolution)).toEqual(["verified"]);
      }
      return low;
    };
    await timed(1_000);
    const small = await timed(80_000);
    const large = await timed(320_000);
    // The bound is read from the same run: the request of four times the size, against the request of one fourth, with the floor of a time that is the timer and the fixed cost of a request.
    expect(large, `n=80000: ${small.toFixed(1)} ms, 4n: ${large.toFixed(1)} ms`).toBeLessThanOrEqual(MAX_RATIO * Math.max(small, REQUEST_FLOOR_MS));
  }, 120_000);
});

describe("the head of a qualified annotation name is looked up once for each distinct head of a file", () => {
  afterEach(() => vi.restoreAllMocks());

  const SPRING = "org.springframework.web.bind.annotation";
  const tests = (n: number): string => `package p;\nclass T {\n${Array.from({ length: n }, (_, i) => `  @org.junit.jupiter.api.Test void t${i}() { }`).join("\n")}\n}\n`;
  const routes = (n: number): string =>
    `package p;\n@${SPRING}.RestController\nclass R {\n${Array.from({ length: n }, (_, i) => `  @${SPRING}.GetMapping("/r${i}") String r${i}() { return ""; }`).join("\n")}\n}\n`;

  /** The type lookups that the index answers while `source` is analyzed. */
  async function lookups(source: string): Promise<{ readonly count: number; readonly edges: string[] }> {
    const spy = vi.spyOn(SymbolIndex.prototype, "resolveTypeName");
    const response = await analyzeJava([{ path: "p/F.java", content: source }]);
    const count = spy.mock.calls.length;
    spy.mockRestore();
    return { count, edges: response.edges.filter((edge) => edge.kind === "TESTS" || edge.kind === "ROUTES_TO").map((edge) => `${edge.kind}:${edge.resolution}`) };
  }

  it("tests: 4n tests with one qualified head make no more type lookups than n tests", async () => {
    const small = await lookups(tests(100));
    const large = await lookups(tests(400));
    expect(large.count, `n=100: ${small.count} lookups, n=400: ${large.count}`).toBeLessThanOrEqual(small.count + 2);
  });

  it("routes: 4n routes with one qualified head make no more type lookups than n routes", async () => {
    const small = await lookups(routes(100));
    const large = await lookups(routes(400));
    expect(large.count, `n=100: ${small.count} lookups, n=400: ${large.count}`).toBeLessThanOrEqual(small.count + 2);
    expect(large.edges.filter((edge) => edge === "ROUTES_TO:verified")).toHaveLength(400);
  });

  it("the answer is the same for every member: a head that is a type of the file caps all of them, a head that is none caps none", async () => {
    const plain = await lookups(routes(50));
    expect(new Set(plain.edges)).toEqual(new Set(["ROUTES_TO:verified"]));
    const capped = await lookups(`${routes(50)}class org {}\n`);
    expect(new Set(capped.edges)).toEqual(new Set(["ROUTES_TO:heuristic"]));
  });
});
