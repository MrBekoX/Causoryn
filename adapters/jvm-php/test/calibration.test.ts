/**
 * Calibration of the request time formula. It runs generated inputs (about 1 MB in one file, and
 * 5,000 small files), records wall time and the worker's peak resident memory in the test output,
 * and checks that the run finished inside the formula's time (a timeout would have produced an
 * unavailable worker). The margin is printed, not asserted tightly: a loaded machine changes it.
 * Rule: change the formula constants only when the printed margin is below 3x.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { TreeSitterLanguage } from "@causoryn/domain";
import { analyzeTreeSitterWorkspace, requestTimeoutMs } from "../src/index.js";
import { generateLargeFile, generateSmallFiles } from "./helpers/generated-sources.js";
import { ChildRssSampler } from "./helpers/rss-sampler.js";
import { removeTempDirs } from "./helpers/stub-workers.js";
import { BUNDLES } from "./helpers/worker-bundles.js";

afterEach(removeTempDirs);

const LANGUAGES: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

interface Shape {
  readonly name: string;
  readonly files: (language: TreeSitterLanguage) => { path: string; content: string }[];
}

const SHAPES: readonly Shape[] = [
  {
    name: "1 MB in one file",
    files: (language) => [{ path: "src/Big.txt", content: generateLargeFile(language, 1_000_000) }],
  },
  { name: "5,000 small files", files: (language) => generateSmallFiles(language, 5_000) },
];

/** The large shape (20 MB in ten files near the 2 MB file cap) only runs when asked for; it takes a while. */
const LARGE_SHAPE: Shape = {
  name: "20 MB in ten files",
  files: (language) =>
    Array.from({ length: 10 }, (_, index) => ({
      path: `src/Big${String(index)}.txt`,
      content: generateLargeFile(language, 1_990_000, index),
    })),
};
const SHAPES_TO_RUN = process.env["CAUSORYN_CALIBRATE_LARGE"] === "1" ? [...SHAPES, LARGE_SHAPE] : SHAPES;

for (const bundle of BUNDLES) {
  for (const language of LANGUAGES) {
    const registered = bundle.languages.has(language);
    describe(`calibration: ${bundle.name}, ${language}${registered ? "" : " (NOT RUN: not registered)"}`, () => {
      for (const shape of SHAPES_TO_RUN) {
        it.skipIf(!registered)(
          `${shape.name}`,
          async () => {
            const files = shape.files(language).map((file) => ({
              ...file,
              path: file.path.replace(/\.txt$/u, language === "kotlin" ? ".kt" : `.${language}`),
            }));
            const bytes = files.reduce((sum, file) => sum + file.content.length, 0);
            const timeoutMs = requestTimeoutMs(bytes);
            const sampler = new ChildRssSampler();
            sampler.start(75);
            const started = performance.now();
            const result = await analyzeTreeSitterWorkspace(language, {
              workspaceId: "calibration",
              files,
              options: { workerPath: bundle.workerPath },
            });
            const wallMs = performance.now() - started;
            const peaks = sampler.stop();
            console.log(
              `[calibration] ${bundle.name} ${language} ${shape.name}: ${String(files.length)} files, ${String(bytes)} bytes, wall ${String(Math.round(wallMs))} ms, formula ${String(timeoutMs)} ms, margin ${(timeoutMs / wallMs).toFixed(1)}x, child peak RSS ${peaks.peaksMiB.join("+")} MiB, nodes ${String(result.nodes.length)}, edges ${String(result.edges.length)}`,
            );
            expect(result.workerAvailable, result.warnings.join("\n")).toBe(true);
            expect(wallMs).toBeLessThan(timeoutMs);
          },
          300_000,
        );
      }
    });
  }
}
