/**
 * The work budget of a request (`WorkBudget`): what one request may spend on walks the input makes long, and the share of it that real code uses.
 * - The unit: charges are summed, a charge that passes the limit spends the budget for good, and a spent budget never pays again.
 * - The goldens (1 MB of generated source of each language, the fixture projects) use at most a tenth of the budget, so a request that is no hostile shape never meets it.
 * - A hostile shape spends it, is answered with one diagnostic for the request, and its calls after that point are `heuristic` with the one reason, never `verified`.
 */
import { describe, expect, it } from "vitest";
import { BUDGET_DIAGNOSTIC, BUDGET_REASON, MAX_REQUEST_WORK, WorkBudget } from "../adapters/jvm-php/src/worker/common/work-budget.js";
import { generatedProject as javaGolden } from "./fixtures/java/generated.js";
import { loadFixture as loadJava } from "./fixtures/java/harness.js";
import { generatedProject as kotlinGolden } from "./fixtures/kotlin/generated.js";
import { buildGolden } from "./fixtures/php/golden.js";
import { loadFixture as loadPhp } from "./fixtures/php/harness.js";
import { javaNestedLocalExtends, javaNestedMemberExtends, kotlinDeepReads, phpTraitGraph } from "./fixtures/tree-sitter/budget-shapes.js";
import { GOLDEN_STEPS, measureWork } from "./fixtures/tree-sitter/work-meter.js";

describe("WorkBudget", () => {
  it("sums the charges and is spent once a charge passes the limit", () => {
    const budget = new WorkBudget(10);
    expect(budget.charge()).toBe(true);
    expect(budget.charge(9)).toBe(true);
    expect(budget.steps).toBe(10);
    expect(budget.spent).toBe(false);
    expect(budget.charge()).toBe(false);
    expect(budget.spent).toBe(true);
  });

  it("stays spent: a spent budget never pays again, and does not count the steps it refuses", () => {
    const budget = new WorkBudget(3);
    expect(budget.charge(4)).toBe(false);
    const steps = budget.steps;
    for (let at = 0; at < 100; at += 1) expect(budget.charge()).toBe(false);
    expect(budget.steps).toBe(steps);
    expect(budget.spent).toBe(true);
  });

  it("pays for a charge of several steps at once", () => {
    const budget = new WorkBudget(100);
    expect(budget.charge(60)).toBe(true);
    expect(budget.charge(60)).toBe(false);
  });

  it("is a budget of a million steps by default, and the goldens may use a tenth of it", () => {
    expect(MAX_REQUEST_WORK).toBe(1_000_000);
    expect(GOLDEN_STEPS).toBe(100_000);
  });
});

describe("the share of the work budget that real code uses", () => {
  const usage: string[] = [];
  const share = (label: string, steps: number): void => {
    usage.push(`${label}: ${String(steps)} steps (${((100 * steps) / MAX_REQUEST_WORK).toFixed(1)} % of the budget)`);
    console.info(`work budget ${usage[usage.length - 1] ?? ""}`);
  };

  it("1 MB of generated Java uses at most a tenth, and the request has no budget diagnostic", async () => {
    const { response, steps } = await measureWork("java", [{ path: "Gen.java", content: javaGolden(1_000_000) }]);
    share("java golden", steps);
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
  }, 120_000);

  it("1 MB of generated Kotlin uses at most a tenth", async () => {
    const { response, steps } = await measureWork("kotlin", [{ path: "src/main/kotlin/Gen.kt", content: kotlinGolden(1_000_000) }]);
    share("kotlin golden", steps);
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
  }, 120_000);

  it("1 MB of generated PHP uses at most a tenth", async () => {
    const { response, steps } = await measureWork("php", buildGolden(1_000_000));
    share("php golden", steps);
    expect(steps).toBeGreaterThan(0);
    expect(steps).toBeLessThan(GOLDEN_STEPS);
    expect(response.diagnostics.some((entry) => entry.message === BUDGET_DIAGNOSTIC)).toBe(false);
  }, 120_000);

  it("the Java and PHP fixture projects use a small part of it", async () => {
    const java = await measureWork("java", loadJava("shop"));
    const php = await measureWork("php", loadPhp("laravel-app"));
    share("java shop", java.steps);
    share("php laravel-app", php.steps);
    expect(java.steps).toBeLessThan(GOLDEN_STEPS / 10);
    expect(php.steps).toBeLessThan(GOLDEN_STEPS / 10);
  }, 120_000);
});

describe("a request that spends the work budget", () => {
  /** The resolutions of the calls that were not looked up because the budget was spent (they carry the one reason). */
  const cutCalls = (response: Awaited<ReturnType<typeof measureWork>>["response"]): string[] =>
    response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity?.reason === BUDGET_REASON).map((edge) => edge.resolution);

  it.each([
    ["java", "1,500 nested local classes that each extend a class", javaNestedLocalExtends(1500)],
    ["java", "2,000 nested member classes that each extend a class", javaNestedMemberExtends(2000)],
    ["kotlin", "6,000 classes read from the innermost of 100 nested classes", kotlinDeepReads(100, 6000)],
  ] as const)("%s, %s: one diagnostic for the request, and every call that was not looked up is heuristic", async (language, _label, files) => {
    const { response, steps } = await measureWork(language, files);
    expect(steps).toBeGreaterThan(MAX_REQUEST_WORK);
    const announced = response.diagnostics.filter((entry) => entry.message === BUDGET_DIAGNOSTIC);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.relativePath).toBe("");
    expect(announced[0]?.code).toBe("ADAPTER_INTERNAL");
    expect(response.status).toBe("partial");
    const cut = cutCalls(response);
    if (language === "kotlin") expect(cut.length).toBeGreaterThan(0);
    expect(cut.every((resolution) => resolution === "heuristic")).toBe(true);
    // A spent budget never gives a verified answer: no call that was cut is verified, and the others were answered before the budget was spent.
    expect(response.edges.filter((edge) => edge.kind === "CALLS" && edge.resolution === "verified" && edge.ambiguity?.reason === BUDGET_REASON)).toHaveLength(0);
  }, 120_000);

  it("the PHP walks are cached and bounded by the file size: the largest request of the file limit stays within the budget (about 40 % at most)", async () => {
    const { steps } = await measureWork("php", phpTraitGraph(256, 32, 8000, { call: "$this->m()", deepMethod: true }));
    expect(steps).toBeLessThan(MAX_REQUEST_WORK / 2);
  }, 120_000);
});
