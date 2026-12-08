/**
 * Realistic shapes of a large project use a small part of the work budget and keep every verified call. Many classes that each declare a nested type of a common name and read it
 * (`Builder` of a generated message, `ViewHolder` of an adapter) are a normal code base: the walk that finds the nearest class that declares the member type is shared by the
 * classes of a chain, so it costs a lookup for each class, not a walk of every class of the request that declares the name.
 * - Java and Kotlin: 2,000 classes that each declare and read a nested `Builder`, and an Android-like shape with a `ViewHolder`.
 * - PHP: a class with a large trait graph in which every trait declares the method, and thousands of subclasses that call it (the shape that held the worker for half a minute).
 * Each one stays under a tenth of the budget, has no budget diagnostic, and every call that was verified before the shape grew is verified.
 */
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { javaBuilders, javaViewHolders, kotlinBuilders, phpEveryTraitDeclares, phpTraitGraph } from "./fixtures/tree-sitter/budget-shapes.js";
import { GOLDEN_STEPS, measureWork } from "./fixtures/tree-sitter/work-meter.js";

const verifiedCalls = (response: Awaited<ReturnType<typeof measureWork>>["response"]): number => response.edges.filter((edge) => edge.kind === "CALLS" && edge.resolution === "verified").length;

describe("realistic shapes stay far from the work budget and keep their verified calls", () => {
  it("Java: 2,000 classes that each declare and read a nested Builder", async () => {
    const { response, steps } = await measureWork("java", javaBuilders(2000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    // `new Builder()`, `new Ci(this)` and nothing else are calls: both are verified, in every class.
    expect(verifiedCalls(response)).toBe(2 * 2000);
  }, 120_000);

  it("Java: 3,000 adapters that each declare and read a ViewHolder", async () => {
    const { response, steps } = await measureWork("java", javaViewHolders(3000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    // `new ViewHolder(v)` is verified; `h.bind()` is a call on a typed receiver and is heuristic.
    expect(verifiedCalls(response)).toBe(3000);
  }, 120_000);

  it("Kotlin: 2,000 classes that each declare and read a nested Builder", async () => {
    const { response, steps } = await measureWork("kotlin", kotlinBuilders(2000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(verifiedCalls(response)).toBeGreaterThanOrEqual(2 * 2000);
  }, 120_000);

  it.each([
    ["331 KB: 256 traits that each use 16 traits, 2,000 subclasses", 16, 2000],
    ["656 KB: 256 traits that each use 32 traits, 4,000 subclasses", 32, 4000],
  ] as const)("PHP, every trait declares the method, %s", async (_label, deep, subclasses) => {
    const { response, steps } = await measureWork("php", phpEveryTraitDeclares(256, deep, subclasses));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    // The call `$this->m()` of each subclass reaches `B.m` and is capped (several declarations of the name are visible): none is left out and none is unresolved.
    const calls = response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.endsWith(".g"));
    expect(calls).toHaveLength(subclasses);
    expect(calls.every((edge) => edge.to.qualifiedName === "B.m")).toBe(true);
  }, 120_000);

  it("PHP, only the class declares the method: the 2,000 calls through a graph of 145 types are verified (a graph of more than 512 types is open, so no call through one is)", async () => {
    const { response, steps } = await measureWork("php", phpTraitGraph(16, 8, 2000, { call: "$this->m()", parentMethod: true }));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(verifiedCalls(response)).toBe(2000);
  }, 120_000);
});
