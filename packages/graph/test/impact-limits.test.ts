import { describe, expect, it } from "vitest";

import { GraphRepositoryError } from "@causoryn/domain/ports";

import { IMPACT_LIMIT_CEILINGS, resolveImpactLimits } from "../src/index.js";

/**
 * The impact limit rule in one place (`resolveImpactLimits`): the same function runs inside
 * analyzeImpact and for a caller that skips the graph walk but must accept and reject the same
 * input. Evidence: TS v2.1 §20 (results resource budget).
 */
describe("resolveImpactLimits", () => {
  it("an unset limit is the ceiling and adds no note", () => {
    const notes: string[] = [];
    expect(resolveImpactLimits({}, notes)).toEqual(IMPACT_LIMIT_CEILINGS);
    expect(notes).toEqual([]);
  });

  it("a valid limit below the ceiling is kept", () => {
    const notes: string[] = [];
    expect(resolveImpactLimits({ maxDepth: 2, maxPaths: 3, maxNodes: 4 }, notes)).toEqual({
      maxDepth: 2,
      maxPaths: 3,
      maxNodes: 4,
    });
    expect(notes).toEqual([]);
  });

  it("a limit above the ceiling is clamped and the clamp is noted", () => {
    const notes: string[] = [];
    const limits = resolveImpactLimits({ maxNodes: IMPACT_LIMIT_CEILINGS.maxNodes + 1 }, notes);
    expect(limits.maxNodes).toBe(IMPACT_LIMIT_CEILINGS.maxNodes);
    expect(notes).toEqual([
      `maxNodes=${String(IMPACT_LIMIT_CEILINGS.maxNodes + 1)} exceeds the ceiling and was clamped to ${String(IMPACT_LIMIT_CEILINGS.maxNodes)} (resource budget)`,
    ]);
  });

  it("a limit that is not a positive integer throws graph/impact-invalid-input", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      try {
        resolveImpactLimits({ maxDepth: bad }, []);
        expect.unreachable(`maxDepth=${String(bad)} must throw`);
      } catch (error) {
        expect(error).toBeInstanceOf(GraphRepositoryError);
        expect((error as GraphRepositoryError).code).toBe("graph/impact-invalid-input");
      }
    }
  });
});
