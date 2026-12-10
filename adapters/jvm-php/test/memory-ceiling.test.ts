/**
 * Memory ceiling: a Kotlin request and a PHP request running at the same time (stricter than the
 * production pipeline, which runs one language after the other) must keep the total resident memory
 * of both worker processes under 450 MiB. The probe reads the children's memory through the
 * sidecar process registry. It runs against the test-only bundle (real runtime and grammars) and
 * against the production bundle once both languages are registered there.
 */
import { afterEach, describe, expect, it } from "vitest";
import { analyzeTreeSitterWorkspace } from "../src/index.js";
import { generateLargeFile } from "./helpers/generated-sources.js";
import { ChildRssSampler } from "./helpers/rss-sampler.js";
import { removeTempDirs } from "./helpers/stub-workers.js";
import { BUNDLES } from "./helpers/worker-bundles.js";

afterEach(removeTempDirs);

const CEILING_MIB = 450;
/** About 1 MB of source per language (the size the Kotlin and PHP measurements were made with). */
const SOURCE_BYTES = 1_000_000;

for (const bundle of BUNDLES) {
  const ready = bundle.languages.has("kotlin") && bundle.languages.has("php");
  describe(`memory ceiling: ${bundle.name}${ready ? "" : " (NOT RUN: Kotlin and PHP are not both registered)"}`, () => {
    it.skipIf(!ready)(
      `a parallel Kotlin and PHP request stay under ${String(CEILING_MIB)} MiB of child RSS in total`,
      async () => {
        const sampler = new ChildRssSampler();
        sampler.start(75);
        let results;
        try {
          results = await Promise.all([
            analyzeTreeSitterWorkspace("kotlin", {
              workspaceId: "memory-kotlin",
              files: [{ path: "src/Big.kt", content: generateLargeFile("kotlin", SOURCE_BYTES) }],
              options: { workerPath: bundle.workerPath },
            }),
            analyzeTreeSitterWorkspace("php", {
              workspaceId: "memory-php",
              files: [{ path: "src/Big.php", content: generateLargeFile("php", SOURCE_BYTES) }],
              options: { workerPath: bundle.workerPath },
            }),
          ]);
        } finally {
          // Stopped below, after the report line.
        }
        const peaks = sampler.stop();
        console.log(
          `[memory-ceiling] ${bundle.name}: child peaks ${peaks.peaksMiB.join(" + ")} MiB, total ${String(peaks.totalMiB)} MiB (ceiling ${String(CEILING_MIB)} MiB)`,
        );
        for (const result of results) expect(result.workerAvailable).toBe(true);
        // Both children were observed: a probe that saw nothing proves nothing.
        expect(peaks.peaksMiB).toHaveLength(2);
        for (const peak of peaks.peaksMiB) expect(peak).toBeGreaterThan(0);
        expect(peaks.totalMiB).toBeLessThanOrEqual(CEILING_MIB);
      },
      120_000,
    );
  });
}
