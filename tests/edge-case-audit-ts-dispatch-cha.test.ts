/**
 * Spec-grounded edge-case audit tests for TypeScript / JavaScript:
 * polymorphic & interface method dispatch on non-this receivers, CHA heritage,
 * overrides, reassignment, decorators, structural typing non-goal, and
 * cyclomatic complexity (XL-01).
 *
 * Matrix cases covered: TS-01, TS-06, XL-01 (TS) (+ extra TS-10).
 */
import { describe, expect, it } from "vitest";
import { indexTsWorkspace } from "./fixtures/edge-case-audit/ts/harness.js";

describe("TS/JS Edge-Case Audit — Polymorphic Dispatch, CHA & Decorators", { timeout: 30_000 }, () => {
  // Spec: ECMA-262 §13.3.2 (runtime [[Get]] along prototype chain);
  //   TypeScript Type Compatibility (interfaces are erased at runtime):
  //   https://www.typescriptlang.org/docs/handbook/type-compatibility.html
  //   Dean, Grove & Chambers CHA (ECOOP 1995); Livshits et al. Soundiness (CACM 2015).
  it("GAP: TS-01a — interface method dispatch on non-this receiver (repo.save()) must be heuristic with concrete implementer candidates, not verified", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "cha-iface", type: "module" }),
        "src/repo.ts": [
          "export interface OrderRepo { save(id: string): void; }",
          "export class PgOrderRepo implements OrderRepo { save(_id: string): void {} }",
          "export class MemOrderRepo implements OrderRepo { save(_id: string): void {} }",
          "",
        ].join("\n"),
        "src/service.ts": [
          'import type { OrderRepo } from "./repo.js";',
          'export function handle(repo: OrderRepo): void { repo.save("1"); }',
          "",
        ].join("\n"),
      },
      "audit-ts-01a",
    );

    const calls = ws.findEdges("CALLS", "handle");
    const saveCall = calls.find((e) => ws.targetOf(e)?.qualifiedName.endsWith(".save"));
    expect(saveCall, "Expected a CALLS edge from handle for repo.save()").toBeDefined();
    expect(
      saveCall?.resolution,
      "Interface method call repo.save() has no concrete runtime body on OrderRepo; must be heuristic, NEVER verified",
    ).toBe("heuristic");
    expect(saveCall?.ambiguity?.candidates).toEqual(
      expect.arrayContaining(["PgOrderRepo.save", "MemOrderRepo.save"]),
    );
  });

  // Spec: ECMA-262 §13.3.2 & Dean, Grove & Chambers CHA (ECOOP 1995):
  //   A call `svc.run()` on a base-class parameter dispatches dynamically when a subclass overrides `run`.
  it("GAP: TS-01b — polymorphic method call on non-this base-class receiver (svc.run()) must be heuristic with override candidates, not verified", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "cha-poly", type: "module" }),
        "src/svc.ts": [
          "export class BaseSvc { run(): void {} }",
          "export class SubSvc extends BaseSvc { override run(): void {} }",
          "",
        ].join("\n"),
        "src/caller.ts": [
          'import type { BaseSvc } from "./svc.js";',
          "export function execute(svc: BaseSvc): void { svc.run(); }",
          "",
        ].join("\n"),
      },
      "audit-ts-01b",
    );

    const runCall = ws.findEdge("CALLS", "execute", "BaseSvc.run");
    expect(runCall, "Expected CALLS edge from execute -> BaseSvc.run").toBeDefined();
    expect(
      runCall?.resolution,
      "Polymorphic non-this call svc.run() where SubSvc overrides BaseSvc.run must be heuristic, NEVER verified",
    ).toBe("heuristic");
    expect(runCall?.ambiguity?.candidates).toEqual(
      expect.arrayContaining(["BaseSvc.run", "SubSvc.run"]),
    );
  });

  // Spec: ECMA-262 §13.3.2 (`this.m()` dynamic dispatch, `#private` lexical binding) & §13.3.7 (`super.m()` static dispatch)
  it("TS-01c — regression: this.m() override is heuristic, super.m() and this.#private() stay verified, reassigned let callee is heuristic", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "dispatch-reg", type: "module" }),
        "src/classes.ts": [
          "export class Base {",
          "  #secret(): number { return 1; }",
          "  work(): number { return this.#secret() + this.hook(); }",
          "  hook(): number { return 2; }",
          "}",
          "export class Child extends Base {",
          "  override hook(): number { return super.hook() + 3; }",
          "}",
          "function fnA(): number { return 1; }",
          "function fnB(): number { return 2; }",
          "export function dynamicCall(flag: boolean): number {",
          "  let f = fnA;",
          "  if (flag) f = fnB;",
          "  return f();",
          "}",
          "",
        ].join("\n"),
      },
      "audit-ts-01c",
    );

    // this.hook() is overridden by Child.hook -> heuristic with both candidates
    const thisHook = ws.findEdge("CALLS", "Base.work", "Base.hook");
    expect(thisHook?.resolution).toBe("heuristic");
    expect(thisHook?.ambiguity?.candidates).toEqual(
      expect.arrayContaining(["Base.hook", "Child.hook"]),
    );

    // this.#secret() is private (cannot be overridden) -> verified
    expect(ws.findEdge("CALLS", "Base.work", "Base.#secret")?.resolution).toBe("verified");

    // super.hook() is static dispatch -> verified
    expect(ws.findEdge("CALLS", "Child.hook", "Base.hook")?.resolution).toBe("verified");

    // reassigned `let f` -> heuristic
    const rebound = ws.findEdge("CALLS", "dynamicCall", "fnA");
    expect(rebound?.resolution).toBe("heuristic");
    expect(rebound?.ambiguity?.candidates).toEqual(expect.arrayContaining(["fnA", "fnB"]));
  });

  // Spec: Documented intentional non-goal — docs/en/language-analyzers.md:213-214,
  //   adapters/typescript/README.md:37, 44 (structural subtype without extends/implements & const enum elision).
  it("NON-GOAL: TS-06 — structural subtype without extends/implements and merged class+interface CHA behave per documented limits", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "structural-ng", type: "module" }),
        "src/structural.ts": [
          "export class Base { run(): number { return 1; } }",
          "export class StructuralCopy { run(): number { return 2; } }",
          "export function make(flag: boolean): Base {",
          "  return flag ? new StructuralCopy() : new Base();",
          "}",
          "export function entry(flag: boolean): number { return make(flag).run(); }",
          "",
        ].join("\n"),
      },
      "audit-ts-06",
    );

    // Documented limitation: StructuralCopy has no extends/implements clause, so no INHERITS/IMPLEMENTS
    // edge is fabricated, and the factory call resolves cleanly without crashing.
    expect(ws.findEdge("INHERITS", "StructuralCopy", "Base")).toBeUndefined();
    expect(ws.findEdge("IMPLEMENTS", "StructuralCopy", "Base")).toBeUndefined();
    expect(ws.findEdge("CALLS", "entry", "make")?.resolution).toBe("verified");
    expect(ws.findEdge("CALLS", "entry", "Base.run")).toBeDefined();
  });

  // Spec: TypeScript 5 decorators / experimentalDecorators & Declaration Merging
  //   https://www.typescriptlang.org/docs/handbook/declaration-merging.html
  it("TS-10 — decorators are not falsely attributed to decorated methods, unsupportedConstructs lists decorators, and class+interface merging preserves INHERITS", async () => {
    const ws = await indexTsWorkspace(
      {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            experimentalDecorators: true,
            module: "nodenext",
            moduleResolution: "nodenext",
          },
        }),
        "package.json": JSON.stringify({ name: "dec-merge", type: "module" }),
        "src/app.ts": [
          "export function Trace(): MethodDecorator { return () => {}; }",
          "export class Box { value(): number { return 1; } }",
          "export interface Box { extra?: string; }",
          "export class SubBox extends Box {",
          "  @Trace()",
          "  compute(): number { return this.value(); }",
          "}",
          "",
        ].join("\n"),
      },
      "audit-ts-10",
    );

    expect(ws.unsupportedConstructs).toContain("decorators");
    // @Trace() runs at class definition time, NOT when SubBox.compute runs
    expect(ws.findEdge("CALLS", "SubBox.compute", "Trace")).toBeUndefined();
    expect(ws.findEdge("CALLS", "SubBox.compute", "Box.value")?.resolution).toBe("verified");
    // Merged class + interface base still yields verified INHERITS to Box
    expect(ws.findEdge("INHERITS", "SubBox", "Box")?.resolution).toBe("verified");
  });

  // Spec: McCabe (IEEE TSE 1976) & Causoryn documented cyclomatic profile
  //   docs/en/language-analyzers.md:60, 438-444 (XL-01: excludes ?. / ??, omits Handler arrow functions).
  it("NON-GOAL: XL-01-TS — cyclomatic complexity matches documented profile on Function/Method and documents Handler omission", async () => {
    const ws = await indexTsWorkspace(
      {
        "package.json": JSON.stringify({ name: "cx-ts", type: "module" }),
        "src/calc.ts": [
          "export function score(x: { a?: number; b?: number; items: number[] } | null): number {",
          "  let sum = 0;",
          "  if ((x?.a ?? x?.b ?? 0) > 0 && x !== null) {",
          "    for (const k of x.items) {",
          "      if (k > 0) sum += k;",
          "    }",
          "  }",
          "  return sum;",
          "}",
          "export const processOrder = (x: { a?: number; items: number[] } | null): number => {",
          "  if (x?.a) { for (const k of x.items) { if (k > 0) return k; } }",
          "  return 0;",
          "};",
          "",
        ].join("\n"),
      },
      "audit-ts-xl01",
    );

    const scoreNode = ws.findNode("Function", "score");
    // 1 base + if (+1) + && (+1) + for-of (+1) + inner if (+1) = 5 (excludes ?. and ??)
    expect(scoreNode?.attributes?.["cyclomatic"]).toBe(5);

    // Documented limitation (docs/en/language-analyzers.md §7): Handler arrow functions do not carry cyclomatic
    const handlerNode = ws.findNode("Handler", "processOrder");
    expect(handlerNode).toBeDefined();
    expect(handlerNode?.attributes?.["cyclomatic"]).toBeUndefined();
  });
});
