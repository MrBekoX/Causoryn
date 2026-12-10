import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Measurement of web-tree-sitter 0.27.2 with the official Java, Kotlin and PHP grammar builds
 * (the evidence behind the Java / Kotlin / PHP analyzer design). It lives in tests/bench-release,
 * which the default `npm test` run excludes (wall-clock and memory measurements are not a
 * correctness gate); run it with
 *
 *   npx vitest run --config vitest.bench.config.ts tests/bench-release/tree-sitter-jvm-php-measure.test.ts
 *
 * It needs `web-tree-sitter@0.27.2` in node_modules and the three pinned grammar files under
 * native/tree-sitter-worker/grammars/; without either it skips with that reason.
 *
 * What it proves, each in a fresh Node process (so a crash or a memory peak belongs to one scenario):
 * - the runtime and the grammars load from BYTES (`Parser.init({ wasmBinary })`,
 *   `Language.load(Uint8Array)`): no path reaches the Emscripten loader, `fetch` is replaced by a
 *   throwing counter and must stay at 0 calls;
 * - the grammar files equal the pinned digests and carry a `dylink.0` section (static data check);
 * - ABI compatibility, parse time and peak memory (`process.memoryUsage`, `resourceUsage().maxRSS`)
 *   for a small realistic file and for generated files up to the 2 MB default file limit;
 * - hostile input: very deep nesting, 10 MB files, NUL / replacement / lone-surrogate text;
 * - cancellation through `progressCallback`, its determinism, and reuse of a cancelled parser;
 * - a bounded WebAssembly.Memory turns memory exhaustion into a catchable abort that poisons the
 *   module, and a child process under Node's permission model can still parse.
 *
 * Numbers are printed as one JSON report (and written to the file named by
 * CAUSORYN_MEASURE_REPORT when set); only invariants the design depends on are asserted.
 */

const REPO_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const GRAMMARS_DIR = path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars");
const LOCK_FILE = path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json");
const CHILD_SCRIPT = path.join(REPO_ROOT, "tests", "bench-release", "tree-sitter-measure-child.mjs");

type Language = "java" | "kotlin" | "php";
const LANGUAGES: readonly Language[] = ["java", "kotlin", "php"];

interface GrammarPin {
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly abiVersion: number;
}
interface Lock {
  readonly runtime: { readonly version: string; readonly files: Record<string, { readonly sha256: string }> };
  readonly grammars: Record<Language, GrammarPin>;
}

function loadSkipReason(): string | undefined {
  try {
    createRequire(import.meta.url).resolve("web-tree-sitter/web-tree-sitter.wasm");
  } catch {
    return "web-tree-sitter is not installed (npm install --no-save web-tree-sitter@0.27.2)";
  }
  if (!existsSync(LOCK_FILE)) return "native/tree-sitter-worker/grammars.lock.json is missing";
  for (const language of LANGUAGES) {
    if (!existsSync(path.join(GRAMMARS_DIR, `tree-sitter-${language}.wasm`))) {
      return `the pinned ${language} grammar is missing under native/tree-sitter-worker/grammars`;
    }
  }
  return undefined;
}

const skipReason = loadSkipReason();
const lock: Lock | undefined = skipReason === undefined ? (JSON.parse(readFileSync(LOCK_FILE, "utf8")) as Lock) : undefined;
const report: Record<string, unknown> = {};

interface Memory {
  readonly rssMiB: number;
  readonly maxRssMiB: number;
}
interface Walk {
  readonly nodes: number;
  readonly errors: number;
  readonly missing: number;
  readonly maxDepth: number;
  readonly walkMs: number;
  readonly topLevel: Record<string, number>;
}
interface NamedError {
  readonly name: string;
  readonly message: string;
}
interface CancelRun {
  readonly returnedNull: boolean;
  readonly calls: number;
  readonly stoppedAtOffset: number;
}
interface CancelOutcomes {
  readonly neverCancel: readonly { readonly finished: boolean; readonly calls: number; readonly lastOffset: number }[];
  readonly cancelImmediately: { readonly returnedNull: boolean; readonly calls: number };
  readonly cancelAtQuarter: { readonly runs: readonly CancelRun[] };
  readonly reuseAfterCancel: { readonly hasError: boolean };
  readonly callbackThrows: { readonly thrown: NamedError; readonly afterThrow: { readonly hasError: boolean } };
}
/** The fields the scenarios of the child return; a scenario fills only its own subset. */
interface ScenarioResult {
  readonly fetchCalls: number;
  readonly abi: {
    readonly compatible: boolean;
    readonly languageAbiVersion: number;
    readonly runtimeLanguageVersion: number;
    readonly runtimeMinCompatibleVersion: number;
    readonly nodeTypeCount: number;
  };
  readonly loaded: {
    readonly grammarSha256: string;
    readonly nodeImportMs: number;
    readonly runtimeInitMs: number;
    readonly languageLoadMs: number;
  };
  readonly finalMemory: Memory;
  readonly rootHasError: boolean;
  readonly walk: Walk;
  readonly smoke: Walk;
  readonly sourceBytes: number;
  readonly parseMs: number;
  readonly parseMsFirst: number;
  readonly parseMsMedian: number;
  readonly throughputMiBPerSec: number;
  readonly memoryBeforeParse: Memory;
  readonly memoryAfterWalk: Memory;
  readonly memoryAfter: Memory;
  readonly parseError: NamedError | null;
  readonly walkError: NamedError | null;
  readonly afterFailure: { readonly error?: NamedError };
  readonly parsed: boolean;
  readonly memoryLimitMiB: number | null;
  readonly outcomes: unknown;
}

interface ChildOutcome {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly wallMs: number;
  readonly stderrHead: string;
  readonly json: { ok: boolean; result?: ScenarioResult; error?: NamedError } | undefined;
}

function runChild(spec: Record<string, unknown>, options: { nodeFlags?: readonly string[]; timeoutMs?: number } = {}): ChildOutcome {
  const started = process.hrtime.bigint();
  const completed = spawnSync(
    process.execPath,
    [...(options.nodeFlags ?? []), CHILD_SCRIPT, JSON.stringify({ grammarsDir: GRAMMARS_DIR, ...spec })],
    { encoding: "utf8", timeout: options.timeoutMs ?? 120_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true, cwd: REPO_ROOT },
  );
  const wallMs = Number(process.hrtime.bigint() - started) / 1e6;
  let json: ChildOutcome["json"];
  const lastLine = (completed.stdout ?? "").trim().split("\n").filter((line) => line.length > 0).pop();
  if (lastLine !== undefined) {
    try {
      json = JSON.parse(lastLine);
    } catch {
      json = undefined;
    }
  }
  return {
    exitCode: completed.status,
    signal: completed.signal,
    wallMs: Math.round(wallMs),
    stderrHead: (completed.stderr ?? "").slice(0, 200),
    json,
  };
}

/** The result object of a scenario that must have succeeded. */
function resultOf(outcome: ChildOutcome): ScenarioResult {
  expect(outcome.json?.ok, `${JSON.stringify(outcome.json)} ${outcome.stderrHead}`).toBe(true);
  return outcome.json?.result as ScenarioResult;
}

function sha256Of(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** Whether a wasm binary starts with the magic and carries a custom section named `dylink.0`. */
function hasDylink0(bytes: Uint8Array): boolean {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) return false;
  let offset = 8;
  const readLeb = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const byte = bytes[offset++] as number;
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result >>> 0;
      shift += 7;
    }
  };
  while (offset < bytes.length) {
    const id = bytes[offset++] as number;
    const size = readLeb();
    const end = offset + size;
    if (id === 0) {
      const nameLength = readLeb();
      const name = Buffer.from(bytes.subarray(offset, offset + nameLength)).toString("utf8");
      if (name === "dylink.0") return true;
    }
    offset = end;
  }
  return false;
}

describe.skipIf(skipReason !== undefined)("tree-sitter Java / Kotlin / PHP measurement", () => {
  afterAll(() => {
    const text = JSON.stringify(report, null, 2);
    console.log(`TREE_SITTER_MEASUREMENT ${text}`);
    const target = process.env["CAUSORYN_MEASURE_REPORT"];
    if (target !== undefined && target.length > 0) writeFileSync(target, `${text}\n`, "utf8");
  });

  it("pins: the grammar and runtime files equal the lock digests and carry dylink.0", () => {
    const runtimeWasm = createRequire(import.meta.url).resolve("web-tree-sitter/web-tree-sitter.wasm");
    expect(sha256Of(runtimeWasm)).toBe(lock?.runtime.files["web-tree-sitter.wasm"]?.sha256);
    for (const language of LANGUAGES) {
      const pin = lock?.grammars[language] as GrammarPin;
      const file = path.join(GRAMMARS_DIR, `tree-sitter-${language}.wasm`);
      const bytes = readFileSync(file);
      expect(bytes.length, `${language} size`).toBe(pin.bytes);
      expect(sha256Of(file), `${language} sha256`).toBe(pin.sha256);
      expect(hasDylink0(bytes), `${language} has a dylink.0 section`).toBe(true);
    }
  });

  describe.each(LANGUAGES)("%s", (language) => {
    it("loads from bytes, is ABI compatible and parses a small realistic file without errors", () => {
      const outcome = runChild({ scenario: "small", language });
      const result = resultOf(outcome);
      const pin = lock?.grammars[language] as GrammarPin;
      expect(result.fetchCalls).toBe(0);
      expect(result.abi.compatible).toBe(true);
      expect(result.abi.languageAbiVersion).toBe(pin.abiVersion);
      expect(result.abi.runtimeMinCompatibleVersion).toBeLessThanOrEqual(result.abi.languageAbiVersion);
      expect(result.abi.runtimeLanguageVersion).toBeGreaterThanOrEqual(result.abi.languageAbiVersion);
      expect(result.loaded.grammarSha256).toBe(pin.sha256);
      expect(result.rootHasError).toBe(false);
      expect(result.walk.errors).toBe(0);
      expect(result.walk.missing).toBe(0);
      report[`${language}.small`] = {
        abi: result.abi,
        nodeTypeCount: result.abi.nodeTypeCount,
        nodeImportMs: result.loaded.nodeImportMs,
        runtimeInitMs: result.loaded.runtimeInitMs,
        languageLoadMs: result.loaded.languageLoadMs,
        parseMsFirst: result.parseMsFirst,
        parseMsMedian: result.parseMsMedian,
        topLevel: result.walk.topLevel,
        memory: result.finalMemory,
        childWallMs: outcome.wallMs,
      };
    });

    it("parses generated files up to the 2 MB default file limit and reports time and peak memory", () => {
      const rows: Record<string, unknown>[] = [];
      for (const bytes of [100_000, 500_000, 1_000_000, 2_000_000]) {
        const outcome = runChild({ scenario: "large", language, bytes });
        const result = resultOf(outcome);
        expect(result.rootHasError, `${bytes} bytes`).toBe(false);
        expect(result.walk.errors).toBe(0);
        // Not a performance gate: only a sanity ceiling far above the observed seconds.
        expect(result.parseMs).toBeLessThan(60_000);
        rows.push({
          sourceBytes: result.sourceBytes,
          parseMs: result.parseMs,
          throughputMiBPerSec: result.throughputMiBPerSec,
          nodes: result.walk.nodes,
          walkMs: Math.round(result.walk.walkMs),
          rssBeforeParseMiB: result.memoryBeforeParse.rssMiB,
          peakRssMiB: result.memoryAfterWalk.maxRssMiB,
          childWallMs: outcome.wallMs,
        });
      }
      report[`${language}.large`] = rows;
    }, 300_000);

    it("survives hostile nesting up to depth 100,000 with an iterative walk (no crash, no hang)", () => {
      const rows: Record<string, unknown>[] = [];
      for (const shape of ["parens", "blocks", "chain", "array"]) {
        for (const depth of [1_000, 10_000, 100_000]) {
          const outcome = runChild({ scenario: "deep", language, shape, depth }, { timeoutMs: 120_000 });
          expect(outcome.signal, `${shape} ${depth}`).toBeNull();
          expect(outcome.exitCode, `${shape} ${depth}`).toBe(0);
          const result = resultOf(outcome);
          expect(result.parseError).toBeNull();
          expect(result.walkError).toBeNull();
          rows.push({
            shape,
            depth,
            parseMs: result.parseMs,
            maxTreeDepth: result.walk.maxDepth,
            nodes: result.walk.nodes,
            errorNodes: result.walk.errors,
            peakRssMiB: result.memoryAfter.maxRssMiB,
          });
        }
      }
      report[`${language}.deep`] = rows;
    }, 600_000);

    it("does not crash on NUL, replacement characters, lone surrogates, BOM, empty and huge tokens", () => {
      const outcome = runChild({ scenario: "text", language });
      const result = resultOf(outcome);
      const outcomes = result.outcomes as Record<string, { readonly ok: boolean }>;
      for (const [name, row] of Object.entries(outcomes)) {
        expect(row.ok, name).toBe(true);
      }
      report[`${language}.text`] = outcomes;
    }, 120_000);

    it("cancels through progressCallback (true cancels, deterministic point, parser reusable)", () => {
      const outcome = runChild({ scenario: "cancel", language, bytes: 1_000_000 });
      const result = resultOf(outcome);
      const o = result.outcomes as CancelOutcomes;
      const [firstFull, secondFull] = o.neverCancel;
      const [firstCut, secondCut] = o.cancelAtQuarter.runs;
      expect(firstFull?.finished).toBe(true);
      // The callback is called at deterministic points of the parse: the same input gives the same counts.
      expect(firstFull?.calls).toBe(secondFull?.calls);
      expect(firstFull?.lastOffset).toBe(secondFull?.lastOffset);
      expect(o.cancelImmediately.returnedNull).toBe(true);
      expect(o.cancelImmediately.calls).toBe(1);
      expect(firstCut?.returnedNull).toBe(true);
      expect(firstCut?.calls).toBe(secondCut?.calls);
      expect(firstCut?.stoppedAtOffset).toBe(secondCut?.stoppedAtOffset);
      expect(o.reuseAfterCancel.hasError).toBe(false);
      expect(o.callbackThrows.thrown.message).toBe("boom");
      expect(o.callbackThrows.afterThrow.hasError).toBe(false);
      report[`${language}.cancel`] = o;
    }, 120_000);
  });

  it("a bounded WebAssembly.Memory turns exhaustion into a catchable abort that poisons the module", () => {
    // 2 MB of PHP needs more than 64 MiB of linear memory and less than 256 MiB.
    const tight = runChild({ scenario: "memcap", language: "php", bytes: 2_000_000, memory: { initialPages: 512, maximumPages: 1024 } });
    expect(tight.exitCode).toBe(0);
    const tightResult = resultOf(tight);
    expect(tightResult.parsed).toBe(false);
    expect(tightResult.parseError?.name).toBe("RuntimeError");
    // After the abort even a tiny parse fails: the module has to be discarded, never reused.
    expect(tightResult.afterFailure.error?.name).toBe("RuntimeError");

    const roomy = runChild({ scenario: "memcap", language: "php", bytes: 2_000_000, memory: { initialPages: 512, maximumPages: 4096 } });
    const roomyResult = resultOf(roomy);
    expect(roomyResult.parsed).toBe(true);
    expect(roomyResult.parseError).toBeNull();

    const tenMegabytes: Record<string, unknown>[] = [];
    for (const language of LANGUAGES) {
      for (const maximumPages of [4096, 8192, undefined]) {
        const outcome = runChild(
          {
            scenario: "memcap",
            language,
            bytes: 10_000_000,
            ...(maximumPages === undefined ? {} : { memory: { initialPages: 512, maximumPages } }),
          },
          { timeoutMs: 180_000 },
        );
        expect(outcome.exitCode, `${language} ${String(maximumPages)}`).toBe(0);
        const result = resultOf(outcome);
        tenMegabytes.push({
          language,
          memoryLimitMiB: result.memoryLimitMiB,
          parsed: result.parsed,
          parseMs: result.parseMs,
          error: result.parseError?.name ?? null,
          peakRssMiB: result.memoryAfter.maxRssMiB,
        });
      }
    }
    report["memcap.2MB.php"] = { tight64MiB: tightResult.parseError, roomy256MiB: { parsed: roomyResult.parsed, parseMs: roomyResult.parseMs } };
    report["memcap.10MB"] = tenMegabytes;
  }, 600_000);

  it("Kotlin: V8 --liftoff-only trades parse speed for a much smaller memory peak", () => {
    const rows: Record<string, unknown>[] = [];
    for (const nodeFlags of [[], ["--liftoff-only"]] as const) {
      for (const language of LANGUAGES) {
        const outcome = runChild({ scenario: "large", language, bytes: 1_000_000 }, { nodeFlags });
        const result = resultOf(outcome);
        expect(result.rootHasError).toBe(false);
        rows.push({
          nodeFlags: nodeFlags.join(" ") || "(default)",
          language,
          parseMs: result.parseMs,
          peakRssMiB: result.memoryAfterWalk.maxRssMiB,
        });
      }
    }
    // The same flag set from inside the child (v8.setFlagsFromString) after V8 started: recorded only,
    // the observed result (no effect on the Kotlin peak) is why the adapter must pass it on the command line.
    const inChild = runChild({ scenario: "large", language: "kotlin", bytes: 1_000_000, v8Flags: ["--liftoff-only"] });
    const inChildResult = resultOf(inChild);
    rows.push({
      nodeFlags: "(set in the child with v8.setFlagsFromString)",
      language: "kotlin",
      parseMs: inChildResult.parseMs,
      peakRssMiB: inChildResult.memoryAfterWalk.maxRssMiB,
    });
    report["liftoff"] = rows;
  }, 300_000);

  it("a child under Node's permission model (fs read limited to the runtime, grammars and script) still parses", () => {
    const requireFromHere = createRequire(import.meta.url);
    const runtimeDir = path.dirname(requireFromHere.resolve("web-tree-sitter/web-tree-sitter.wasm"));
    const flags = [
      "--permission",
      `--allow-fs-read=${runtimeDir}`,
      `--allow-fs-read=${GRAMMARS_DIR}`,
      `--allow-fs-read=${path.dirname(CHILD_SCRIPT)}`,
      `--allow-fs-read=${path.join(REPO_ROOT, "package.json")}`,
    ];
    const outcome = runChild({ scenario: "init", language: "java" }, { nodeFlags: flags });
    const result = resultOf(outcome);
    expect(result.smoke.errors).toBe(0);

    const denied = spawnSync(
      process.execPath,
      [
        ...flags,
        "-e",
        'const fs=require("fs");const out={};try{fs.readFileSync(require("os").homedir());}catch(e){out.read=e.code}try{fs.writeFileSync("x.tmp","x")}catch(e){out.write=e.code}try{require("child_process").spawnSync("node",["-v"])}catch(e){out.spawn=e.code}console.log(JSON.stringify(out))',
      ],
      { encoding: "utf8", windowsHide: true, cwd: REPO_ROOT },
    );
    const codes = JSON.parse(denied.stdout.trim()) as Record<string, string>;
    expect(codes).toEqual({ read: "ERR_ACCESS_DENIED", write: "ERR_ACCESS_DENIED", spawn: "ERR_ACCESS_DENIED" });
    report["permissionModel"] = { parsed: true, denied: codes, childWallMs: outcome.wallMs };
  });

  it("start-up cost of one parser process per language (median of 5)", () => {
    const baseline: number[] = [];
    for (let run = 0; run < 5; run += 1) {
      const started = process.hrtime.bigint();
      spawnSync(process.execPath, ["-e", "0"], { windowsHide: true, cwd: REPO_ROOT });
      baseline.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;
    const rows: Record<string, unknown> = { nodeBaselineMs: Math.round(median(baseline)) };
    for (const language of LANGUAGES) {
      const walls: number[] = [];
      for (let run = 0; run < 5; run += 1) walls.push(runChild({ scenario: "init", language }).wallMs);
      rows[language] = Math.round(median(walls));
    }
    report["startup"] = rows;
  }, 120_000);
});
