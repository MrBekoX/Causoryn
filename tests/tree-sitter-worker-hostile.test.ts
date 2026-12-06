/**
 * Hostile input for the tree-sitter worker, for all three grammars through the test-only parse-only
 * language support: very deep nesting, huge single lines, odd text, a parse tick budget that is
 * spent, a wasm memory limit that is exhausted, the Node permission model, and the calibration of
 * the production tick budget against realistic and adversarial sources.
 *
 * Every source is generated in memory (tests/fixtures/tree-sitter/hostile-corpus.ts); nothing is
 * committed as a megabyte file. Child processes run with the production command line.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { MAX_WALK_DEPTH, tickBudget } from "../adapters/jvm-php/src/worker/limits.js";
import type { TreeSitterLanguage } from "../adapters/jvm-php/src/worker/types.js";
import {
  FILE_EXTENSION,
  LANGUAGE_IDS,
  NESTING_SHAPES,
  ambiguousSources,
  nestedSource,
  realisticSource,
  singleLineComment,
  singleLineExpression,
  smallSource,
} from "./fixtures/tree-sitter/hostile-corpus.js";
import { requestLine, runWorkerProcess, type TestEntryOptions } from "./helpers/tree-sitter-worker-process.js";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

interface Response {
  readonly id: string;
  readonly status: string;
  readonly abortedPath?: string;
  readonly nodes: { kind: string; qualifiedName: string }[];
  readonly diagnostics: { relativePath: string; code: string; message: string; line: number }[];
}

async function analyze(
  language: TreeSitterLanguage,
  files: readonly { path: string; content: string }[],
  testOptions?: TestEntryOptions,
  extra: Record<string, unknown> = {},
): Promise<{ response: Response; stdout: string; stderr: string; exitCode: number | null }> {
  const run = await runWorkerProcess({
    bundle: "test",
    language,
    input: [requestLine("h", language, files, extra)],
    ...(testOptions === undefined ? {} : { testOptions }),
    timeoutMs: 180_000,
  });
  expect(run.responses).toHaveLength(1);
  return { response: run.responses[0] as unknown as Response, stdout: run.stdoutLines.join("\n"), stderr: run.stderr, exitCode: run.exitCode };
}

function fileNodes(response: Response): string[] {
  return response.nodes.filter((node) => node.kind === "File").map((node) => node.qualifiedName);
}

describe.each(LANGUAGE_IDS)("hostile input: %s", (language) => {
  const ext = FILE_EXTENSION[language];

  it("survives nesting 100,000 levels deep: one ADAPTER_INTERNAL per file, linear time, no crash", async () => {
    const requests: string[] = [requestLine("small", language, [{ path: `small.${ext}`, content: smallSource(language) }])];
    for (const shape of NESTING_SHAPES) {
      requests.push(requestLine(`control-${shape}`, language, [{ path: `control.${ext}`, content: nestedSource(language, shape, 10_000) }]));
    }
    for (const shape of NESTING_SHAPES) {
      requests.push(requestLine(`deep-${shape}`, language, [{ path: `deep.${ext}`, content: nestedSource(language, shape, 100_000) }]));
    }
    const run = await runWorkerProcess({ bundle: "test", language, input: requests, timeoutMs: 180_000 });
    expect(run.exitCode).toBe(0);
    expect(run.responses).toHaveLength(requests.length);
    const durations = run.responseTimesMs.map((time, index) => time - (run.responseTimesMs[index - 1] ?? 0));
    const small = durations[0] ?? 0;
    const responses = run.responses as unknown as Response[];

    for (const [index, shape] of NESTING_SHAPES.entries()) {
      const control = responses[1 + index] as Response;
      expect(fileNodes(control), `control ${shape}`).toEqual([`control.${ext}`]);
      const deep = responses[1 + NESTING_SHAPES.length + index] as Response;
      expect(deep.id).toBe(`deep-${shape}`);
      expect(deep.status, `deep ${shape}`).toBe("partial");
      expect(fileNodes(deep)).toEqual([`deep.${ext}`]);
      expect(deep.diagnostics, `deep ${shape}`).toEqual([
        expect.objectContaining({ relativePath: `deep.${ext}`, code: "ADAPTER_INTERNAL", message: expect.stringContaining(String(MAX_WALK_DEPTH)) }),
      ]);
      const controlMs = Math.max((durations[1 + index] ?? 0) - small, 20);
      const deepMs = (durations[1 + NESTING_SHAPES.length + index] ?? 0) - small;
      // 10x the nesting is allowed 8x the linear time of the control, plus a constant for scheduling noise.
      expect(deepMs, `deep ${shape} took ${deepMs.toFixed(0)} ms, control ${controlMs.toFixed(0)} ms`).toBeLessThan(8 * 10 * controlMs + 4_000);
    }
  }, 240_000);

  it("handles a 2 MB single-line comment and a long single-line expression", async () => {
    const comment = singleLineComment(language, 1_999_990);
    const expression = singleLineExpression(language, 400_000);
    expect(Buffer.byteLength(comment, "utf8")).toBeLessThanOrEqual(2_000_000);
    const run = await runWorkerProcess({
      bundle: "test",
      language,
      input: [
        requestLine("comment", language, [{ path: `c.${ext}`, content: comment }]),
        requestLine("expression", language, [{ path: `e.${ext}`, content: expression }]),
        requestLine("after", language, [{ path: `s.${ext}`, content: smallSource(language) }]),
      ],
      timeoutMs: 180_000,
    });
    expect(run.exitCode).toBe(0);
    const [commentResponse, expressionResponse, after] = run.responses as unknown as Response[];
    expect(commentResponse?.status).toBe("ready");
    expect(fileNodes(commentResponse as Response)).toEqual([`c.${ext}`]);
    expect(fileNodes(expressionResponse as Response)).toEqual([`e.${ext}`]);
    expect(["ready", "partial"]).toContain(expressionResponse?.status);
    expect(after?.status).toBe("ready");
  }, 240_000);

  it("analyzes NUL, BOM, empty, whitespace-only and CRLF files and rejects a lone surrogate", async () => {
    const files = [
      { path: `nul.${ext}`, content: smallSource(language, "Nul").replace("Nul", "N\u0000ul") },
      { path: `bom.${ext}`, content: `\ufeff${smallSource(language, "Bom")}` },
      { path: `empty.${ext}`, content: "" },
      { path: `space.${ext}`, content: "  \n\t\n  " },
      { path: `crlf.${ext}`, content: smallSource(language, "Crlf").replaceAll("\n", "\r\n") },
      { path: `replacement.${ext}`, content: smallSource(language, "Rep").replace("Rep", "R\ufffdep") },
    ];
    const surrogate = `{"id":"lone","type":"analyze","language":"${language}","files":[{"path":"x.${ext}","content":"\\ud800"}]}\n`;
    const run = await runWorkerProcess({
      bundle: "test",
      language,
      input: [requestLine("odd", language, files), surrogate, requestLine("alive", language, [{ path: `s.${ext}`, content: smallSource(language) }])],
    });
    expect(run.exitCode).toBe(0);
    const [odd, lone, alive] = run.responses as unknown as (Response & { error?: { code: string } })[];
    expect(fileNodes(odd as Response).sort()).toEqual(files.map((file) => file.path).sort());
    expect(lone?.error?.code).toBe("INVALID_ARGUMENT");
    expect(alive?.status).toBe("ready");
    expect(run.stdoutLines.every((line) => line.startsWith("{"))).toBe(true);
  });

  it("cancels a parse that spends its tick budget, deterministically, and keeps the other files", async () => {
    const files = [
      { path: `a.${ext}`, content: smallSource(language, "Tiny") },
      { path: `b.${ext}`, content: realisticSource(language, 200_000) },
    ];
    const options: TestEntryOptions = { tickBase: 20, tickBytesDivisor: 1_000_000_000 };
    const first = await analyze(language, files, options);
    const second = await analyze(language, files, options);
    expect(second.stdout).toBe(first.stdout);
    expect(first.response.status).toBe("partial");
    expect(first.response.abortedPath).toBeUndefined();
    expect(fileNodes(first.response)).toEqual([`a.${ext}`, `b.${ext}`]);
    expect(first.response.nodes.filter((node) => node.kind === "Class").map((node) => node.qualifiedName)).toEqual(["a"]);
    expect(first.response.diagnostics).toEqual([
      expect.objectContaining({ relativePath: `b.${ext}`, code: "PARSE_BUDGET_EXCEEDED", message: expect.stringMatching(/byte offset \d+ after 21 progress callbacks \(budget 20\)/u) }),
    ]);
  }, 120_000);

  it("turns wasm memory exhaustion at 64 MiB into PARSE_ABORTED with abortedPath, keeps earlier facts, and the retry skips the file", async () => {
    const files = [
      { path: `a.${ext}`, content: smallSource(language, "First") },
      { path: `b.${ext}`, content: realisticSource(language, 2_000_000) },
      { path: `c.${ext}`, content: smallSource(language, "Last") },
    ];
    const capped: TestEntryOptions = { wasmMaxPages: 1_024 };
    const first = await analyze(language, files, capped);
    expect(first.exitCode).toBe(0);
    expect(first.response.status).toBe("partial");
    expect(first.response.abortedPath).toBe(`b.${ext}`);
    expect(fileNodes(first.response)).toEqual([`a.${ext}`, `b.${ext}`, `c.${ext}`]);
    expect(first.response.nodes.filter((node) => node.kind === "Class").map((node) => node.qualifiedName)).toEqual(["a"]);
    expect(first.response.diagnostics.map((diagnostic) => `${diagnostic.relativePath}:${diagnostic.code}`)).toEqual([
      `b.${ext}:PARSE_ABORTED`,
      `c.${ext}:PARSE_ABORTED`,
    ]);
    expect(first.stdout.split("\n")).toHaveLength(1);

    const retry = await analyze(language, files, capped, { skipPaths: [`b.${ext}`] });
    expect(retry.response.abortedPath).toBeUndefined();
    expect(retry.response.status).toBe("partial");
    expect(retry.response.nodes.filter((node) => node.kind === "Class").map((node) => node.qualifiedName)).toEqual(["a", "c"]);
    expect(retry.response.diagnostics).toEqual([expect.objectContaining({ relativePath: `b.${ext}`, code: "FILE_SKIPPED" })]);
  }, 240_000);

  it("runs under the permission model: reading outside, writing and spawning are denied, parsing works", async () => {
    const run = await runWorkerProcess({
      bundle: "test",
      language,
      input: [requestLine("perm", language, [{ path: `s.${ext}`, content: smallSource(language) }])],
      testOptions: { probe: true },
    });
    expect(run.exitCode).toBe(0);
    const probe = /test: probe (\{.*\})/u.exec(run.stderr)?.[1];
    expect(probe, run.stderr).toBeDefined();
    expect(JSON.parse(probe ?? "{}")).toEqual({
      readOutside: "ERR_ACCESS_DENIED",
      write: "ERR_ACCESS_DENIED",
      spawn: "ERR_ACCESS_DENIED",
    });
    expect(run.responses[0]).toMatchObject({ id: "perm", status: "ready" });
  });
});

// ---------------------------------------------------------------------------------------------
// Calibration of the production tick budget (10,000 + bytes / 16)
// ---------------------------------------------------------------------------------------------

interface Runtime {
  readonly parse: (language: TreeSitterLanguage, source: string) => number;
}

async function loadRuntime(): Promise<Runtime> {
  const require = createRequire(path.join(REPO_ROOT, "package.json"));
  const treeSitter = (await import(pathToFileURL(require.resolve("web-tree-sitter")).href)) as typeof import("web-tree-sitter");
  await treeSitter.Parser.init({ wasmBinary: readFileSync(require.resolve("web-tree-sitter/web-tree-sitter.wasm")) });
  const grammars = new Map<TreeSitterLanguage, import("web-tree-sitter").Language>();
  for (const language of LANGUAGE_IDS) {
    const file = path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars", `tree-sitter-${language}.wasm`);
    grammars.set(language, await treeSitter.Language.load(new Uint8Array(readFileSync(file))));
  }
  const parser = new treeSitter.Parser();
  return {
    parse: (language, source) => {
      parser.setLanguage(grammars.get(language) ?? null);
      let ticks = 0;
      const tree = parser.parse(source, null, {
        progressCallback: () => {
          ticks += 1;
          return false;
        },
      });
      tree?.delete();
      parser.reset();
      return ticks;
    },
  };
}

describe("tick budget calibration", () => {
  it("keeps realistic sources at a third of the budget and adversarial ones below it", async () => {
    const runtime = await loadRuntime();
    const rows: string[] = [];
    let worstRatio = 0;
    for (const language of LANGUAGE_IDS) {
      const corpus: Record<string, string> = {
        realistic: realisticSource(language, 1_000_000),
        "nested-10k": nestedSource(language, "parens", 10_000),
        ...ambiguousSources(language, 300_000),
      };
      for (const [name, source] of Object.entries(corpus)) {
        const bytes = Buffer.byteLength(source, "utf8");
        const ticks = runtime.parse(language, source);
        const budget = tickBudget(bytes);
        const used = ticks / budget;
        worstRatio = Math.max(worstRatio, name === "realistic" ? 0 : used);
        rows.push(`${language.padEnd(6)} ${name.padEnd(14)} ${String(bytes).padStart(8)} B  ${String(ticks).padStart(7)} ticks  ${(bytes / Math.max(ticks, 1)).toFixed(1).padStart(7)} B/tick  budget ${String(budget).padStart(7)}  used ${(used * 100).toFixed(0)}%`);
        if (name === "realistic") expect(used, `${language} realistic`).toBeLessThan(0.34);
        expect(ticks, `${language} ${name}`).toBeLessThan(budget);
      }
    }
    console.info(`tick budget calibration (budget = 10,000 + bytes / 16)\n${rows.join("\n")}\nworst adversarial use: ${(worstRatio * 100).toFixed(0)}%`);
    expect(worstRatio).toBeLessThan(0.9);
  }, 240_000);
});
