import type { GraphNode } from "@causoryn/domain";

import type { PathIndex } from "./coverage-paths.js";
import type { CoverageReport } from "./coverage-types.js";
import type { MappedFile } from "./test-plan-coverage-spans.js";
import type { TestNameResolver } from "./test-plan-test-names.js";
import type { TestPlanCoverageReportSummary } from "./test-plan-types.js";

/**
 * Mapping stage of the coverage signal (WP8 / D21): which report files speak about which
 * snapshot file, and how many could not be mapped (counted, never echoed).
 */

export interface ReportMapping {
  readonly byPath: ReadonlyMap<string, readonly MappedFile[]>;
  readonly summaries: readonly TestPlanCoverageReportSummary[];
  readonly diagnostics: readonly string[];
}

/** Maps every report file onto a snapshot file (counted, never echoed when it does not map). */
export function mapReportFiles(reports: readonly CoverageReport[], fileIndex: PathIndex): ReportMapping {
  const byPath = new Map<string, MappedFile[]>();
  const summaries: TestPlanCoverageReportSummary[] = [];
  const diagnostics: string[] = [];
  reports.forEach((report, offset) => {
    const reportIndex = offset + 1;
    let mappedFiles = 0;
    let unmatchedFiles = 0;
    let ambiguousFiles = 0;
    for (const file of report.files) {
      const resolution = fileIndex.resolve(file.path);
      if (resolution.kind === "unmatched") {
        unmatchedFiles += 1;
      } else if (resolution.kind === "ambiguous") {
        ambiguousFiles += 1;
      } else {
        mappedFiles += 1;
        const list = byPath.get(resolution.path) ?? [];
        list.push({ reportIndex, report, file, snapshotPath: resolution.path });
        byPath.set(resolution.path, list);
      }
    }
    summaries.push({
      index: reportIndex,
      format: report.format,
      testIdentity: report.testIdentity,
      files: report.files.length,
      mappedFiles,
      unmatchedFiles,
      ambiguousFiles,
    });
    for (const note of report.diagnostics) diagnostics.push(`coverage report #${String(reportIndex)}: ${note}`);
    if (unmatchedFiles > 0) {
      diagnostics.push(
        `coverage report #${String(reportIndex)}: ${String(unmatchedFiles)} report file(s) not in the snapshot were ignored`,
      );
    }
    if (ambiguousFiles > 0) {
      diagnostics.push(
        `coverage report #${String(reportIndex)}: ${String(ambiguousFiles)} report file(s) with ambiguous path mapping were ignored`,
      );
    }
  });
  return { byPath, summaries, diagnostics };
}

/** A test name is met once per changed symbol that it reaches: resolve each distinct name once. */
export function memoised(resolver: TestNameResolver): TestNameResolver {
  const cache = new Map<string, readonly GraphNode[]>();
  return {
    resolve(name: string): readonly GraphNode[] {
      let resolved = cache.get(name);
      if (resolved === undefined) {
        resolved = resolver.resolve(name);
        cache.set(name, resolved);
      }
      return resolved;
    },
  };
}
