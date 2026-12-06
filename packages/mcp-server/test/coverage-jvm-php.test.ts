import { createSnapshot, type SnapshotGraph, type SnapshotNodeInput } from "@causoryn/domain";
import type { WorkspaceSummaryMeta } from "@causoryn/domain/ports";
import { describe, expect, it } from "vitest";

import { coverageFromSummaryMeta, coverageOf } from "../src/tools/shared/coverage.js";

/**
 * Coverage tiers of the tree-sitter languages. Java, Kotlin and PHP claim lexical and class scope
 * resolution with declared types (L2, like Python): a language with symbols is L2, a language with
 * only File nodes (the worker was unavailable) stays L0, and the in-memory and the summary-based
 * builders agree.
 */

type Coverage = ReturnType<typeof coverageOf>;

/** The per-language rows of a coverage (always present for a snapshot with languages). */
function byLanguage(coverage: Coverage): NonNullable<Coverage["byLanguage"]> {
  return coverage.byLanguage ?? {};
}

const LANGUAGES = ["java", "kotlin", "php"] as const;

function span(relativePath: string) {
  return { relativePath, startLine: 1, endLine: 5, sourceHash: `sha256:${relativePath}` };
}

function fileNode(language: string, relativePath: string): SnapshotNodeInput {
  return { kind: "File", qualifiedName: relativePath, relativePath, location: span(relativePath), language };
}

function classNode(language: string, relativePath: string): SnapshotNodeInput {
  return { kind: "Class", qualifiedName: `${language}.Main`, relativePath, location: span(relativePath), language };
}

function snapshot(nodes: readonly SnapshotNodeInput[]): SnapshotGraph {
  return createSnapshot({
    workspaceId: "ws_coverage_jvm_php",
    revision: { id: "r1", sequence: 1 },
    configHash: "cfg",
    analyzerFingerprint: "fp",
    state: "ready",
    createdAt: "2026-12-06T09:00:00.000Z",
    nodes: [{ kind: "Workspace", qualifiedName: "ws" }, ...nodes],
    edges: [],
  });
}

function summaryMeta(
  languageCoverage: WorkspaceSummaryMeta["languageCoverage"],
): WorkspaceSummaryMeta {
  return {
    snapshotId: "s1",
    workspaceId: "ws_coverage_jvm_php",
    state: "ready",
    revisionId: "r1",
    revisionSequence: 1,
    stale: false,
    nodeCount: 0,
    edgeCount: 0,
    evidenceCount: 0,
    fileCount: languageCoverage.length,
    languages: languageCoverage.map((entry) => ({ language: entry.language, files: entry.files })),
    frameworks: [],
    entrypoints: [],
    edgesByKind: {},
    resolutions: { verified: 0, heuristic: 0, unresolved: 0 },
    languageCoverage,
  };
}

describe("coverage tier of the tree-sitter languages", () => {
  for (const language of LANGUAGES) {
    it(`reports ${language} with symbols as L2, snapshot-wide and per language`, () => {
      const path = `src/Main.${language}`;
      const coverage = coverageOf(snapshot([fileNode(language, path), classNode(language, path)]));
      expect(coverage.tier).toBe("L2");
      expect(byLanguage(coverage)[language]?.tier).toBe("L2");
      expect(byLanguage(coverage)[language]?.files).toBe(1);
    });

    it(`keeps ${language} at L0 when only its File nodes exist`, () => {
      const coverage = coverageOf(snapshot([fileNode(language, `src/Main.${language}`)]));
      expect(coverage.tier).toBe("L0");
      expect(byLanguage(coverage)[language]?.tier).toBe("L0");
    });

    it(`gives the summary-based builder the same ${language} answer`, () => {
      const withSymbols = coverageFromSummaryMeta(
        summaryMeta([
          { language, files: 1, hasNonFileSymbols: true, hasSemanticEdges: false, verifiedEdges: 0, heuristicEdges: 0, unresolvedEdges: 0 },
        ]),
      );
      expect(withSymbols.tier).toBe("L2");
      expect(byLanguage(withSymbols)[language]?.tier).toBe("L2");
      const fileOnly = coverageFromSummaryMeta(
        summaryMeta([
          { language, files: 1, hasNonFileSymbols: false, hasSemanticEdges: false, verifiedEdges: 0, heuristicEdges: 0, unresolvedEdges: 0 },
        ]),
      );
      expect(fileOnly.tier).toBe("L0");
      expect(byLanguage(fileOnly)[language]?.tier).toBe("L0");
    });
  }

  it("lists the three languages next to the older ones in sorted key order", () => {
    const nodes: SnapshotNodeInput[] = [];
    for (const language of [...LANGUAGES, "go"]) {
      nodes.push(fileNode(language, `src/Main.${language}`), classNode(language, `src/Main.${language}`));
    }
    const coverage = coverageOf(snapshot(nodes));
    expect(Object.keys(byLanguage(coverage))).toEqual(["go", "java", "kotlin", "php"]);
    expect(byLanguage(coverage)["go"]?.tier).toBe("L1");
    expect(byLanguage(coverage)["java"]?.tier).toBe("L2");
  });
});
