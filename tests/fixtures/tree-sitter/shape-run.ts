/**
 * Runs the built production worker (the production command line: `--max-old-space-size=1024 --optimize-for-size` and the flags of the language) on one generated shape and
 * reads the answer, so the tests of the three languages ask the same questions of it.
 */
import { performance } from "node:perf_hooks";
import { expect } from "vitest";
import { BUDGET_DIAGNOSTIC } from "../../../adapters/jvm-php/src/worker/common/work-budget.js";
import { requestLine, runWorkerProcess } from "../../helpers/tree-sitter-worker-process.js";
import type { ShapeFile } from "./budget-shapes.js";

/** The V8 flags the host puts on the process of each language. */
export const LANGUAGE_FLAGS = {
  java: ["--max-semi-space-size=8"],
  kotlin: ["--liftoff-only", "--max-semi-space-size=4"],
  php: ["--max-semi-space-size=8"],
} as const;

/** A portable backstop for the wall time of a shape on any CI runner (the walks are bounded by the work budget, which is counted, never timed); at most about 8 s on a developer machine. */
export const SHAPE_SECONDS = 60;

export interface ShapeResponse {
  readonly status: string;
  readonly error?: { readonly code: string; readonly message: string };
  readonly diagnostics: readonly { readonly relativePath: string; readonly code: string; readonly message: string }[];
  readonly edges: readonly { readonly kind: string; readonly from: { readonly qualifiedName: string }; readonly to: { readonly qualifiedName: string }; readonly resolution: string }[];
}

export interface ShapeRun {
  readonly seconds: number;
  readonly response: ShapeResponse;
  readonly calls: readonly ShapeResponse["edges"][number][];
  readonly verified: number;
  readonly budgetDiagnostics: number;
}

/** Runs `files` through the production worker of `language` and returns the response with the seconds it took. */
export async function runShape(language: keyof typeof LANGUAGE_FLAGS, files: readonly ShapeFile[], label: string): Promise<ShapeRun> {
  const started = performance.now();
  const run = await runWorkerProcess({
    bundle: "production",
    language,
    input: [requestLine("p", language, files)],
    timeoutMs: 120_000,
    v8Flags: LANGUAGE_FLAGS[language],
  });
  const seconds = (performance.now() - started) / 1000;
  expect(run.exitCode, run.stderr).toBe(0);
  expect(run.responses, run.stderr).toHaveLength(1);
  const response = run.responses[0] as unknown as ShapeResponse;
  const calls = response.edges.filter((edge) => edge.kind === "CALLS");
  const verified = calls.filter((edge) => edge.resolution === "verified").length;
  const budgetDiagnostics = response.diagnostics.filter((entry) => entry.message === BUDGET_DIAGNOSTIC).length;
  console.info(`${language} shape ${label}: ${seconds.toFixed(2)} s, status ${response.status}, calls ${String(calls.length)} (${String(verified)} verified), budget diagnostics ${String(budgetDiagnostics)}`);
  return { seconds, response, calls, verified, budgetDiagnostics };
}

/** The request was answered: `ready` or `partial`, never an error of the worker, within the time of a shape, and the budget is announced at most once. */
export function expectAnswered(run: ShapeRun): void {
  expect(run.response.error, JSON.stringify(run.response.error)).toBeUndefined();
  expect(["ready", "partial"]).toContain(run.response.status);
  expect(run.budgetDiagnostics).toBeLessThanOrEqual(1);
  expect(run.seconds, `took ${run.seconds.toFixed(2)} s`).toBeLessThan(SHAPE_SECONDS);
}
