import type { ContractCandidate } from "../../src/types.js";

/**
 * Shared fixtures of the matcher and hostile-shape tests (WP7b): one `ContractCandidate` factory,
 * one deterministic PRNG and one wall-clock helper, so every oracle test draws its cases from the
 * same generators.
 */

/** A minimal valid candidate; `partial` overrides the defaults (and must carry id, source kind, name). */
export function contract(
  partial: Partial<ContractCandidate> & Pick<ContractCandidate, "contractId" | "sourceKind" | "name">,
): ContractCandidate {
  return {
    nodeKind: partial.sourceKind === "openapi" ? "ApiContract" : partial.sourceKind === "asyncapi" ? "EventContract" : "SchemaContract",
    qualifiedName: partial.name,
    responseSchemaIds: [],
    properties: [],
    requiredPropertyNames: [],
    resolvedRefs: [],
    certainty: "full",
    evidence: { relativePath: `specs/${partial.contractId}.yaml`, startLine: 1, endLine: 3 },
    diagnostics: [],
    ...partial,
  };
}

/** Deterministic pseudo-random numbers (mulberry32): the same seed gives the same cases. */
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Runs `run` and returns its value with the wall-clock milliseconds it took. */
export function timed<T>(run: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}
