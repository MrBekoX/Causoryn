/**
 * Realistic shapes of a large project use a small part of the work budget and keep every verified call. Many classes that each declare a nested type of a common name and read it
 * (`Builder` of a generated message, `ViewHolder` of an adapter) are a normal code base: the walk that finds the nearest class that declares the member type is shared by the
 * classes of a chain, so it costs a lookup for each class, not a walk of every class of the request that declares the name.
 * - Java and Kotlin: 2,000 classes that each declare and read a nested `Builder`, and an Android-like shape with a `ViewHolder`.
 * - PHP: a class with a large trait graph in which every trait declares the method, and thousands of subclasses that call it (the shape that held the worker for half a minute).
 * - A question about graph membership or about the imports of a file that a call or a type read asks is answered from a set that is built once (PHP: the `__callStatic` fallback and the
 *   protected constructor of a class with a graph of 8,000 types; Java: a type name that a field may obscure; Kotlin: the star imports of a file), so the work does not grow with calls x graph.
 * Each one stays under a tenth of the budget, has no budget diagnostic, and every call that was verified before the shape grew is verified.
 */
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import {
  javaBuilders,
  javaFieldReceiverCalls,
  javaViewHolders,
  kotlinBuilders,
  kotlinInternalAlternatives,
  kotlinStarImportCalls,
  phpEveryTraitDeclares,
  phpMagicCalls,
  phpProtectedConstructors,
  phpTestMethods,
  phpTraitGraph,
} from "./fixtures/tree-sitter/budget-shapes.js";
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

describe("a scan of a graph or of the imports of a file is counted and shared, never repeated for each call", () => {
  it("PHP, 16,000 calls of a class with a graph of 8,448 types to a class that has only __callStatic: the membership of the caller in the graph is asked once", async () => {
    const { response, steps } = await measureWork("php", phpMagicCalls(256, 32, 16_000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    const calls = response.edges.filter((edge) => edge.kind === "CALLS");
    expect(calls).toHaveLength(160);
    expect(calls.every((edge) => edge.to.qualifiedName.endsWith("__callStatic") && edge.resolution !== "verified")).toBe(true);
  }, 120_000);

  it("PHP, 2,000 subclasses of a class with a graph of 8,448 types that each create a class with a protected constructor: the relation of two classes is asked once for each pair", async () => {
    const { response, steps } = await measureWork("php", phpProtectedConstructors(256, 32, 2000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.endsWith(".g"))).toHaveLength(2000);
  }, 120_000);

  it("Java, 8,000 calls of `K.f()` from a class with a graph of 4,224 types while a field named K exists elsewhere", async () => {
    const { response, steps } = await measureWork("java", javaFieldReceiverCalls(128, 32, 8000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.edges.filter((edge) => edge.kind === "CALLS")).toHaveLength(80);
  }, 120_000);

  it("Kotlin, a file with 30 star imports and 500 calls and type reads stays under a tenth of the budget, and its verified calls stay verified", async () => {
    const { response, steps } = await measureWork("kotlin", kotlinStarImportCalls(30, 500));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(verifiedCalls(response)).toBe(5);
  }, 120_000);

  it("Kotlin, a file with 2,000 star imports and 2,000 calls pays for every scan of the imports: the budget stops it and the request is answered", async () => {
    const { response, steps } = await measureWork("kotlin", kotlinStarImportCalls(2000, 2000));
    expect(["ready", "partial"]).toContain(response.status);
    expect(response.diagnostics.filter((entry) => entry.message === BUDGET_DIAGNOSTIC)).toHaveLength(1);
    expect(steps).toBeGreaterThan(GOLDEN_STEPS);
    // Nothing after the spend is verified (see `budgetGuard`): the calls that stay verified are the ones recorded before it.
    expect(verifiedCalls(response)).toBeLessThan(20);
  }, 120_000);

  it("Kotlin, 6,000 calls of an internal function while 3,000 methods of the same name take two arguments: the list of callables that take the call is built once for the name and the arity", async () => {
    const { response, steps } = await measureWork("kotlin", kotlinInternalAlternatives(3000, 6000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    // The scan of the 3,000 callables of the name is paid once (not for each of the 6,000 calls, and not left unpaid).
    expect(steps).toBeGreaterThanOrEqual(3000);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(verifiedCalls(response)).toBe(60);
  }, 120_000);

  it("PHP, a test class that extends a class outside the request through a chain of 12 classes and has 8,000 test methods: the external supertypes of the class are listed once", async () => {
    const { response, steps } = await measureWork("php", phpTestMethods(12, 8000));
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.edges.filter((edge) => edge.kind === "TESTS").length).toBeGreaterThan(0);
  }, 120_000);
});
