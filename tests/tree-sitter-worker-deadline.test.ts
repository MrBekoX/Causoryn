/**
 * The two wall-clock guards of the tree-sitter worker: the time budget of one file's parse
 * (`PARSE_TIME_EXCEEDED`) and the deadline of a whole request (`REQUEST_DEADLINE_EXCEEDED`).
 *
 * Both guards read a clock, so these tests give the worker a clock that they control: a clock that
 * moves by a fixed step on every read, or one that only moves when a test says so. The worker code
 * is the real one (real wasm parser, real outline extraction, real fact assembly); only the time
 * source is replaced, which makes every cut point reproducible.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeRequest } from "../adapters/jvm-php/src/worker/analyze.js";
import { RequestDeadline, type Clock } from "../adapters/jvm-php/src/worker/deadline.js";
import type { BuiltResponse } from "../adapters/jvm-php/src/worker/facts.js";
import type { EmbeddedLock } from "../adapters/jvm-php/src/worker/integrity.js";
import { JAVA_SUPPORT } from "../adapters/jvm-php/src/worker/java/outline.js";
import {
  ANALYZER_VERSION,
  DEFAULT_LIMITS,
  MAX_DEADLINE_MS,
  PARSE_SHARE_OF_DEADLINE,
  perFileParseBudgetMs,
  type WorkerLimits,
} from "../adapters/jvm-php/src/worker/limits.js";
import { ParserRuntime } from "../adapters/jvm-php/src/worker/runtime.js";
import type { LanguageSupport } from "../adapters/jvm-php/src/worker/types.js";
import { parseRequestLine, validateRequest } from "../adapters/jvm-php/src/worker/validate.js";
import { realisticSource, smallSource } from "./fixtures/tree-sitter/hostile-corpus.js";
import { WORKER_DIST_DIR, requestLine, runWorkerProcess } from "./helpers/tree-sitter-worker-process.js";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function embeddedLock(): EmbeddedLock {
  type Locked = { sha256: string; bytes: number; file: string };
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json"), "utf8")) as {
    runtime: { files: Record<string, Locked> };
    grammars: Record<string, Locked>;
  };
  const runtime = lock.runtime.files["web-tree-sitter.wasm"] as Locked;
  const java = lock.grammars["java"] as Locked;
  return {
    runtime: { "web-tree-sitter.wasm": { sha256: runtime.sha256, bytes: runtime.bytes } },
    grammars: { java: { file: path.basename(java.file), sha256: java.sha256, bytes: java.bytes } },
  };
}

/** The clock the runtimes read; every test installs its own. */
let activeClock: Clock = () => 0;
const runtimes = new Map<string, ParserRuntime>();
const limitsOf = (patch: Partial<WorkerLimits> = {}): WorkerLimits => ({ ...DEFAULT_LIMITS, ...patch });

/** A started runtime for these limits (the runtime keeps its limits; the wasm module itself is shared). */
async function runtimeFor(limits: WorkerLimits = DEFAULT_LIMITS): Promise<ParserRuntime> {
  const key = JSON.stringify(limits);
  const known = runtimes.get(key);
  if (known !== undefined) return known;
  const started = await ParserRuntime.start({
    assetsDir: path.join(WORKER_DIST_DIR, "tree-sitter"),
    support: JAVA_SUPPORT,
    limits,
    log: () => undefined,
    lock: embeddedLock(),
    clock: () => activeClock(),
  });
  runtimes.set(key, started);
  return started;
}

afterAll(() => {
  for (const started of runtimes.values()) started.dispose();
});

/** A clock that moves by `step` milliseconds on every read. */
function steppedClock(step: number): Clock {
  let now = 0;
  return () => {
    now += step;
    return now;
  };
}

interface Run {
  readonly response: BuiltResponse;
  readonly line: string;
}

async function analyze(
  files: readonly { path: string; content: string }[],
  options: {
    readonly clock: Clock;
    readonly allowanceMs?: number;
    readonly limits?: WorkerLimits;
    readonly support?: LanguageSupport;
    readonly maxOutlineItems?: number;
  },
): Promise<Run> {
  activeClock = options.clock;
  const request = validateRequest(parseRequestLine(Buffer.from(requestLine("t", "java", files), "utf8")), "java", true);
  const response = analyzeRequest(request, {
    support: options.support ?? JAVA_SUPPORT,
    runtime: await runtimeFor(options.limits),
    limits: options.limits ?? DEFAULT_LIMITS,
    analyzerVersion: ANALYZER_VERSION,
    maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
    log: () => undefined,
    deadline: new RequestDeadline(options.allowanceMs, options.clock),
    ...(options.maxOutlineItems === undefined ? {} : { maxOutlineItems: options.maxOutlineItems }),
  });
  return { response, line: JSON.stringify(response) };
}

const codesOf = (response: BuiltResponse): [string, string][] => response.diagnostics.map((entry) => [entry.relativePath, entry.code]);
const classesOf = (response: BuiltResponse): string[] => response.nodes.filter((node) => node.kind === "Class").map((node) => node.qualifiedName);
const fileNodesOf = (response: BuiltResponse): string[] => response.nodes.filter((node) => node.kind === "File").map((node) => node.qualifiedName);

describe("the parse time budget of a file", () => {
  it("is a constant plus a per-byte term", async () => {
    expect(perFileParseBudgetMs(0)).toBe(5_000);
    expect(perFileParseBudgetMs(64)).toBe(5_001);
    expect(perFileParseBudgetMs(1_000_000)).toBe(20_625);
    expect(perFileParseBudgetMs(2_000_000)).toBe(36_250);
    expect(perFileParseBudgetMs(1_000, limitsOf({ parseTimeBaseMs: 7, parseBytesPerMs: 10 }))).toBe(107);
  });

  it("cancels a parse that outlasts the budget, with a reproducible cut point", async () => {
    const source = realisticSource("java", 200_000);
    const bytes = Buffer.byteLength(source, "utf8");
    const guarded = await runtimeFor(limitsOf({ parseTimeBaseMs: 20, parseBytesPerMs: 1_000_000_000 }));
    activeClock = steppedClock(1);
    expect(guarded.parse(source, bytes)).toEqual({ kind: "time", budgetMs: 20 });
    activeClock = steppedClock(1);
    const outcome = (await runtimeFor()).parse(source, bytes);
    expect(outcome.kind).toBe("tree");
    if (outcome.kind === "tree") outcome.tree.delete();
  });

  it("keeps the file's File node, analyzes the other files and ends partial", async () => {
    const files = [
      { path: "a/A.java", content: smallSource("java", "A") },
      { path: "b/Big.java", content: realisticSource("java", 200_000) },
      { path: "c/C.java", content: smallSource("java", "C") },
    ];
    const run = await analyze(files, { clock: steppedClock(1), limits: limitsOf({ parseTimeBaseMs: 20, parseBytesPerMs: 1_000_000_000 }) });
    expect(run.response.status).toBe("partial");
    expect(fileNodesOf(run.response)).toEqual(["a/A.java", "b/Big.java", "c/C.java"]);
    expect(codesOf(run.response)).toEqual([["b/Big.java", "PARSE_TIME_EXCEEDED"]]);
    expect(run.response.diagnostics[0]?.message).toContain("time budget of 20 ms");
    expect(classesOf(run.response)).toEqual(expect.arrayContaining(["demo.A", "demo.C"]));
    expect(classesOf(run.response).some((name) => name.includes("Order"))).toBe(false);
    expect(run.response.abortedPath).toBeUndefined();
  });

  it("gives the same bytes on every run, because the cut point depends on the order of the clock reads only", async () => {
    const files = [{ path: "Big.java", content: realisticSource("java", 200_000) }];
    const limits = limitsOf({ parseTimeBaseMs: 20, parseBytesPerMs: 1_000_000_000 });
    const first = await analyze(files, { clock: steppedClock(1), limits });
    const second = await analyze(files, { clock: steppedClock(1), limits });
    expect(second.line).toBe(first.line);
  });

  it("does not fire for a file that stays inside its budget", async () => {
    const run = await analyze([{ path: "Big.java", content: realisticSource("java", 200_000) }], { clock: steppedClock(1) });
    expect(run.response.diagnostics).toEqual([]);
    expect(run.response.status).toBe("ready");
  });

  it("lets the tick budget win when both are spent, because the tick budget is the clock-free guard", async () => {
    const run = await analyze([{ path: "Big.java", content: realisticSource("java", 200_000) }], {
      clock: steppedClock(1),
      limits: limitsOf({ tickBase: 0, tickBytesDivisor: 1_000_000_000, parseTimeBaseMs: 0, parseBytesPerMs: 1_000_000_000 }),
    });
    expect(codesOf(run.response)).toEqual([["Big.java", "PARSE_BUDGET_EXCEEDED"]]);
  });
});

describe("the request deadline", () => {
  it("is never spent without an allowance and reads no clock", async () => {
    let reads = 0;
    const deadline = new RequestDeadline(undefined, () => {
      reads += 1;
      return reads;
    });
    expect(deadline.expired).toBe(false);
    expect(deadline.parseExpired).toBe(false);
    expect(reads).toBe(0);
  });

  it("gives the parse phase a share of the allowance and the whole request the rest", async () => {
    let now = 0;
    const deadline = new RequestDeadline(1_000, () => now);
    expect(PARSE_SHARE_OF_DEADLINE).toBe(0.5);
    now = 500;
    expect(deadline.parseExpired).toBe(false);
    now = 501;
    expect(deadline.parseExpired).toBe(true);
    expect(deadline.expired).toBe(false);
    now = 1_000;
    expect(deadline.expired).toBe(false);
    now = 1_001;
    expect(deadline.expired).toBe(true);
  });

  it("stays spent once it was spent", async () => {
    let now = 0;
    const deadline = new RequestDeadline(10, () => now);
    now = 11;
    expect(deadline.expired).toBe(true);
    now = 0;
    expect(deadline.expired).toBe(true);
    expect(deadline.parseExpired).toBe(true);
  });

  it("accepts the largest allowance of the protocol", async () => {
    expect(MAX_DEADLINE_MS).toBe(3_600_000);
  });

  it("cancels the parse of the file in progress and marks it and every later file, but keeps the earlier files' facts", async () => {
    const files = [
      { path: "a/A.java", content: smallSource("java", "A") },
      { path: "b/Big.java", content: realisticSource("java", 200_000) },
      { path: "c/C.java", content: smallSource("java", "C") },
      { path: "d/D.java", content: smallSource("java", "D") },
    ];
    const run = await analyze(files, { clock: steppedClock(1), allowanceMs: 4_000 });
    expect(run.response.status).toBe("partial");
    expect(fileNodesOf(run.response)).toEqual(["a/A.java", "b/Big.java", "c/C.java", "d/D.java"]);
    expect(codesOf(run.response)).toEqual([
      ["b/Big.java", "REQUEST_DEADLINE_EXCEEDED"],
      ["c/C.java", "REQUEST_DEADLINE_EXCEEDED"],
      ["d/D.java", "REQUEST_DEADLINE_EXCEEDED"],
    ]);
    expect(classesOf(run.response)).toEqual(["demo.A"]);
    expect(run.response.abortedPath).toBeUndefined();
  });

  it("gives the same bytes on every run", async () => {
    const files = [
      { path: "a/A.java", content: smallSource("java", "A") },
      { path: "b/Big.java", content: realisticSource("java", 200_000) },
    ];
    const first = await analyze(files, { clock: steppedClock(1), allowanceMs: 4_000 });
    const second = await analyze(files, { clock: steppedClock(1), allowanceMs: 4_000 });
    expect(second.line).toBe(first.line);
  });

  it("discards the outline of a file whose syntax walk the deadline interrupted", async () => {
    // Time passes only while the outline of a file is extracted: the parse itself finished in time.
    let now = 0;
    let walking = false;
    const clock: Clock = () => {
      if (walking) now += 1;
      return now;
    };
    const support: LanguageSupport = {
      ...JAVA_SUPPORT,
      outline: (root, file, walkLimits) => {
        walking = file.path === "b/Big.java";
        try {
          return JAVA_SUPPORT.outline(root, file, walkLimits);
        } finally {
          walking = false;
        }
      },
    };
    const files = [
      { path: "a/A.java", content: smallSource("java", "A") },
      { path: "b/Big.java", content: realisticSource("java", 200_000) },
      { path: "c/C.java", content: smallSource("java", "C") },
    ];
    const run = await analyze(files, { clock, allowanceMs: 10, support });
    expect(codesOf(run.response)).toEqual([
      ["b/Big.java", "REQUEST_DEADLINE_EXCEEDED"],
      ["c/C.java", "REQUEST_DEADLINE_EXCEEDED"],
    ]);
    expect(classesOf(run.response)).toEqual(["demo.A"]);
  });

  it("leaves FILE_SKIPPED files as they are", async () => {
    activeClock = steppedClock(1);
    const files = [
      { path: "a/Big.java", content: realisticSource("java", 200_000) },
      { path: "b/B.java", content: smallSource("java", "B") },
    ];
    const request = validateRequest(
      parseRequestLine(Buffer.from(requestLine("t", "java", files, { skipPaths: ["b/B.java"] }), "utf8")),
      "java",
      true,
    );
    const response = analyzeRequest(request, {
      support: JAVA_SUPPORT,
      runtime: await runtimeFor(),
      limits: DEFAULT_LIMITS,
      analyzerVersion: ANALYZER_VERSION,
      maxResponseBytes: DEFAULT_LIMITS.maxResponseBytes,
      log: () => undefined,
      deadline: new RequestDeadline(4_000, activeClock),
    });
    expect(codesOf(response)).toEqual([
      ["a/Big.java", "REQUEST_DEADLINE_EXCEEDED"],
      ["b/B.java", "FILE_SKIPPED"],
    ]);
  });

  describe("while the facts of the request are resolved", () => {
    const callerSource = (name: string): string =>
      `class ${name} {\n${Array.from({ length: 300 }, (_, index) => `    void m${String(index)}() {\n    }\n`).join("")}    void all() {\n${Array.from({ length: 300 }, (_, index) => `        m${String(index)}();\n`).join("")}    }\n}\n`;

    /** Time stands still until the last outline is done; from then on every read costs 100 ms. */
    function clockWithLateTicking(): { readonly clock: Clock; readonly support: LanguageSupport } {
      let now = 0;
      let ticking = false;
      const clock: Clock = () => {
        if (ticking) now += 100;
        return now;
      };
      const support: LanguageSupport = {
        ...JAVA_SUPPORT,
        outline: (root, file, walkLimits) => {
          const outline = JAVA_SUPPORT.outline(root, file, walkLimits);
          if (file.path === "b/B.java") {
            now = 600;
            ticking = true;
          }
          return outline;
        },
      };
      return { clock, support };
    }

    const files = [
      { path: "a/A.java", content: callerSource("A") },
      { path: "b/B.java", content: callerSource("B") },
    ];

    it("stops the fact work, keeps what was emitted and marks every file whose facts may be incomplete", async () => {
      const uncut = await analyze(files, { clock: () => 0 });
      const { clock, support } = clockWithLateTicking();
      const cut = await analyze(files, { clock, allowanceMs: 1_000, support });
      expect(uncut.response.status).toBe("ready");
      expect(classesOf(cut.response)).toEqual(["A", "B"]);
      expect(cut.response.status).toBe("partial");
      expect(codesOf(cut.response)).toEqual([
        ["a/A.java", "REQUEST_DEADLINE_EXCEEDED"],
        ["b/B.java", "REQUEST_DEADLINE_EXCEEDED"],
      ]);
      expect(cut.response.diagnostics[0]?.message).toContain("facts");
      const callCount = (response: BuiltResponse): number => response.edges.filter((edge) => edge.kind === "CALLS").length;
      expect(callCount(uncut.response)).toBe(600);
      expect(callCount(cut.response)).toBeLessThan(600);
      expect(fileNodesOf(cut.response)).toEqual(["a/A.java", "b/B.java"]);
    });

    it("does not touch the response when the time is not spent", async () => {
      const spare = await analyze(files, { clock: () => 0, allowanceMs: 1_000 });
      const none = await analyze(files, { clock: () => 0 });
      expect(spare.line).toBe(none.line);
    });
  });
});

describe("a file the worker received but did not analyze", () => {
  /**
   * `p.App` extends `Tool`, bound through the wildcard import `q.*`; `later` could declare `p.Tool`,
   * which would win. The supertype is proven only when every file was analyzed.
   */
  const withLate = (later: { path: string; content: string }): { path: string; content: string }[] => [
    { path: "a/App.java", content: "package p;\nimport q.*;\nclass App extends Tool {}\n" },
    { path: "b/Tool.java", content: "package q;\npublic class Tool {}\n" },
    later,
  ];
  const inherits = (response: BuiltResponse): string[] =>
    response.edges.filter((edge) => edge.kind === "INHERITS").map((edge) => `${edge.from.qualifiedName} -> ${edge.to.qualifiedName} ${edge.resolution}`);
  const SMALL = { path: "c/Tool.java", content: "package p;\nclass Other {}\n" };

  it("keeps the supertype verified when every file was analyzed", async () => {
    const run = await analyze(withLate(SMALL), { clock: steppedClock(1) });
    expect(codesOf(run.response)).toEqual([]);
    expect(inherits(run.response)).toEqual(["p.App -> q.Tool verified"]);
  });

  it("caps it when a file ran out of its parse time budget", async () => {
    const run = await analyze(withLate({ path: "c/Big.java", content: realisticSource("java", 200_000) }), {
      clock: steppedClock(1),
      limits: limitsOf({ parseTimeBaseMs: 20, parseBytesPerMs: 1_000_000_000 }),
    });
    expect(codesOf(run.response)).toEqual([["c/Big.java", "PARSE_TIME_EXCEEDED"]]);
    expect(inherits(run.response)).toEqual(["p.App -> q.Tool heuristic"]);
  });

  it("caps it when a file ran out of its parse tick budget", async () => {
    const run = await analyze(withLate({ path: "c/Big.java", content: realisticSource("java", 200_000) }), {
      clock: steppedClock(1),
      limits: limitsOf({ tickBase: 200, tickBytesDivisor: 1_000_000_000 }),
    });
    expect(codesOf(run.response)).toEqual([["c/Big.java", "PARSE_BUDGET_EXCEEDED"]]);
    expect(inherits(run.response)).toEqual(["p.App -> q.Tool heuristic"]);
  });

  it("caps it when the request deadline came before a file", async () => {
    const run = await analyze(
      [...withLate({ path: "c/Big.java", content: realisticSource("java", 200_000) }), { path: "d/Tool.java", content: "package p;\nclass Tool {}\n" }],
      { clock: steppedClock(1), allowanceMs: 4_000 },
    );
    expect(codesOf(run.response)).toEqual([
      ["c/Big.java", "REQUEST_DEADLINE_EXCEEDED"],
      ["d/Tool.java", "REQUEST_DEADLINE_EXCEEDED"],
    ]);
    expect(inherits(run.response)).toEqual(["p.App -> q.Tool heuristic"]);
  });

  it("caps it when the allowance of analyzed declarations ended before a file", async () => {
    const files = withLate({ path: "d/Tool.java", content: "package p;\nclass Tool {}\n" });
    const whole = await analyze(files, { clock: steppedClock(1) });
    expect(inherits(whole.response)).toEqual(["p.App -> p.Tool verified"]);
    const cut = await analyze(files, { clock: steppedClock(1), maxOutlineItems: 5 });
    expect(codesOf(cut.response)).toEqual([["d/Tool.java", "ADAPTER_INTERNAL"]]);
    expect(inherits(cut.response)).toEqual(["p.App -> q.Tool heuristic"]);
  });

  it("gives the same bytes on every run", async () => {
    const files = withLate({ path: "c/Big.java", content: realisticSource("java", 200_000) });
    const limits = limitsOf({ parseTimeBaseMs: 20, parseBytesPerMs: 1_000_000_000 });
    const first = await analyze(files, { clock: steppedClock(1), limits });
    const second = await analyze(files, { clock: steppedClock(1), limits });
    expect(second.line).toBe(first.line);
  });
});

describe("through the worker process", () => {
  const files = [
    { path: "a/A.java", content: smallSource("java", "A") },
    { path: "b/Big.java", content: realisticSource("java", 200_000) },
    { path: "c/C.java", content: smallSource("java", "C") },
  ];

  it("applies the deadlineMs of the request (test entry with a stepped clock) and answers the same bytes twice", async () => {
    const run = async (): Promise<Awaited<ReturnType<typeof runWorkerProcess>>> =>
      runWorkerProcess({
        bundle: "test",
        language: "java",
        input: [requestLine("w", "java", files, { deadlineMs: 4_000 })],
        testOptions: { clockStepMs: 1, languages: ["java"] },
        timeoutMs: 120_000,
      });
    const first = await run();
    const second = await run();
    expect(second.stdoutLines).toEqual(first.stdoutLines);
    const response = first.responses[0] as unknown as BuiltResponse;
    expect(response.status).toBe("partial");
    expect(codesOf(response)).toEqual([
      ["b/Big.java", "REQUEST_DEADLINE_EXCEEDED"],
      ["c/C.java", "REQUEST_DEADLINE_EXCEEDED"],
    ]);
    expect(fileNodesOf(response)).toEqual(["a/A.java", "b/Big.java", "c/C.java"]);
  }, 120_000);

  it("applies the parse time limits of the test entry", async () => {
    const run = await runWorkerProcess({
      bundle: "test",
      language: "java",
      input: [requestLine("w", "java", files)],
      testOptions: { clockStepMs: 1, languages: ["java"], parseTimeBaseMs: 20, parseBytesPerMs: 1_000_000_000 },
      timeoutMs: 120_000,
    });
    const response = run.responses[0] as unknown as BuiltResponse;
    expect(codesOf(response)).toEqual([["b/Big.java", "PARSE_TIME_EXCEEDED"]]);
  }, 120_000);
});
