/**
 * Which class may be a Kotest spec, and why that decision does not depend on the order of the
 * declarations of a file. An unqualified supertype of a top-level class names a top-level type; a
 * nested type or a type inside a function is not visible at the class and never stands in for a
 * top-level one, and a qualified supertype names a type of this file only when it is qualified by
 * this file's package. Each case feeds the failure scenario to the real worker code, with the base
 * class declared before and after the class.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { KotlinSession, edgeLines, names, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { KotlinState } from "../adapters/jvm-php/src/worker/kotlin/state.js";
import type { TypeScope } from "../adapters/jvm-php/src/worker/kotlin/state.js";
import { maySpec } from "../adapters/jvm-php/src/worker/kotlin/tests.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

function kt(files: readonly { path: string; content: string }[]): Promise<KotlinResponse> {
  return kotlin.analyze(files.map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })));
}

const FUN_SPEC_BASE = {
  path: "Base.kt",
  content: "package p\nimport io.kotest.core.spec.style.FunSpec\nabstract class Base : FunSpec()\n",
};
const SPEC = ['class S : Base() {', '  init { test("works") { } }', "}"];
const BOOT = [
  "class Boot : Base() {",
  "  fun expect(n: String, b: () -> Unit) {}",
  "  fun warm() {}",
  '  init { expect("warm") { warm() } }',
  "}",
];
const BOOT_CALL = "Method:p.Boot.Boot -> Method:p.Boot.expect [verified]";

/** The file with `declaration` before and after `klass`, in package p. */
const bothOrders = (declaration: string[], klass: string[]): string[] => [
  ["package p", ...declaration, ...klass, ""].join("\n"),
  ["package p", ...klass, ...declaration, ""].join("\n"),
];

describe("a type that is not visible at the class does not stand in for its supertype", () => {
  it("reads the spec of a class whose base is in another file although a function declares a local class of that name", async () => {
    for (const source of bothOrders(["fun fixture() { open class Base }"], SPEC)) {
      const response = await kt([{ path: "Spec.kt", content: source }, FUN_SPEC_BASE]);
      expect(names(response, "Test")).toEqual(["p.S.works"]);
    }
  });

  it("reads the spec of a class whose base is in another file although another class nests a class of that name", async () => {
    for (const source of bothOrders(["class Other { open class Base }"], SPEC)) {
      const response = await kt([{ path: "Spec.kt", content: source }, FUN_SPEC_BASE]);
      expect(names(response, "Test")).toEqual(["p.S.works"]);
    }
  });

  it("reads the spec of a class whose qualified base is in another package although a local class has the simple name", async () => {
    const base = { path: "other/Base.kt", content: "package other.pkg\nimport io.kotest.core.spec.style.FunSpec\nabstract class Base : FunSpec()\n" };
    const klass = ["class S : other.pkg.Base() {", '  init { test("works") { } }', "}"];
    for (const source of bothOrders(["fun fixture() { open class Base }"], klass)) {
      const response = await kt([{ path: "Spec.kt", content: source }, base]);
      expect(names(response, "Test")).toEqual(["p.S.works"]);
    }
  });

  it("keeps a builder-shaped call ordinary when the base class is top-level and plain, whatever a function declares", async () => {
    const results: string[][] = [];
    for (const source of [
      ["package p", "open class Base", "fun helper() { class Base }", ...BOOT, ""].join("\n"),
      ["package p", "open class Base", ...BOOT, "fun helper() { class Base }", ""].join("\n"),
      ["package p", "fun helper() { class Base }", "open class Base", ...BOOT, ""].join("\n"),
    ]) {
      const response = await kt([{ path: "Sample.kt", content: source }]);
      expect(names(response, "Test")).toEqual([]);
      expect(edgeLines(response, "CALLS")).toContain(BOOT_CALL);
      results.push(edgeLines(response, "CALLS"));
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  });

  it("keeps a builder-shaped call ordinary when a nested class of the same name extends a spec style", async () => {
    const nested = ["class Other { open class Base : io.kotest.core.spec.style.FunSpec() }"];
    for (const source of bothOrders(["open class Base", ...nested], BOOT)) {
      const response = await kt([{ path: "Sample.kt", content: source }]);
      expect(edgeLines(response, "CALLS")).toContain(BOOT_CALL);
    }
  });

  it("treats a base qualified by another package as unknown, whatever a top-level class of this file is called", async () => {
    const klass = BOOT.map((line) => line.replace(": Base()", ": other.pkg.Base()"));
    for (const source of bothOrders(["open class Base"], klass)) {
      const response = await kt([{ path: "Sample.kt", content: source }]);
      expect(edgeLines(response, "CALLS")).not.toContain(BOOT_CALL);
    }
  });

  it("follows a base qualified by this file's package to the top-level class", async () => {
    const klass = BOOT.map((line) => line.replace(": Base()", ": p.Base()"));
    for (const source of bothOrders(["open class Base"], klass)) {
      const response = await kt([{ path: "Sample.kt", content: source }]);
      expect(edgeLines(response, "CALLS")).toContain(BOOT_CALL);
    }
  });

  it("keeps a nested class with a supertype a candidate, because the names visible inside a type are not modelled", async () => {
    const call = "Method:p.Outer.Boot.Boot -> Method:p.Outer.Boot.expect [verified]";
    const withBase = ["package p", "open class Base", "class Outer {", ...BOOT, "}", ""].join("\n");
    const plain = ["package p", "class Outer {", ...BOOT.map((line) => line.replace(" : Base()", "")), "}", ""].join("\n");
    expect(edgeLines(await kt([{ path: "Sample.kt", content: plain }]), "CALLS")).toContain(call);
    expect(edgeLines(await kt([{ path: "Sample.kt", content: withBase }]), "CALLS")).not.toContain(call);
  });
});

describe("the bound of the spec walk", () => {
  const chain = (length: number): string[] => {
    const lines = ["package p"];
    for (let index = 0; index < length; index += 1) lines.push(index + 1 < length ? `interface I${index} : I${index + 1}` : `interface I${index}`);
    return lines;
  };

  it("answers a chain of 500 interfaces that leads to no style, so the builder stays an ordinary call", async () => {
    const response = await kt([{ path: "Sample.kt", content: [...chain(500), ...BOOT.map((line) => line.replace(": Base()", ": I0")), ""].join("\n") }]);
    // The call stays an ordinary call. Its level is capped: the hop cap cuts the supertype graph, so it is open, and a call with
    // an argument to a method of the type itself may be selected against an overload that the cut part declares.
    expect(edgeLines(response, "CALLS")).toContain(BOOT_CALL.replace("[verified]", "[heuristic]"));
    expect(edgeLines(response, "CALLS")).not.toContain(BOOT_CALL);
  });

  it("counts a graph of more than 512 types of the file as a candidate, as it counts any supertype it cannot settle", async () => {
    const response = await kt([{ path: "Sample.kt", content: [...chain(600), ...BOOT.map((line) => line.replace(": Base()", ": I0")), ""].join("\n") }]);
    expect(edgeLines(response, "CALLS")).not.toContain(BOOT_CALL);
  });
});

describe("the reuse of the spec walk", () => {
  /** A state whose top-level types are `I0 : I1 ... : I<n-1>` and a class of the given name for each supertype list. */
  function stateWith(count: number): KotlinState {
    const state = new KotlinState({ path: "A.kt", content: "", hash: "0".repeat(64) });
    for (let index = 0; index < count; index += 1) state.typeSupers.set(`I${index}`, index + 1 < count ? [`I${index + 1}`] : []);
    return state;
  }
  const classOf = (name: string, superNames: string[]): TypeScope => ({ keyword: "class", name, superNames, topLevel: true }) as unknown as TypeScope;

  it("looks the types of a walk up once for every class that reaches them", () => {
    const state = stateWith(300);
    state.typeSupers.set("C0", ["I0"]);
    state.typeSupers.set("C1", ["I0"]);
    const lookups = vi.spyOn(state.typeSupers, "get");
    expect(maySpec(state, classOf("C0", ["I0"]))).toBe(false);
    const first = lookups.mock.calls.length;
    expect(first).toBeGreaterThan(300);
    lookups.mockClear();
    expect(maySpec(state, classOf("C1", ["I0"]))).toBe(false);
    expect(lookups.mock.calls.length).toBeLessThan(10);
  });

  it("answers the next init block of the same class from the answer it has", () => {
    const state = stateWith(300);
    state.typeSupers.set("C0", ["I0"]);
    expect(maySpec(state, classOf("C0", ["I0"]))).toBe(false);
    const lookups = vi.spyOn(state.typeSupers, "get");
    expect(maySpec(state, classOf("C0", ["I0"]))).toBe(false);
    expect(lookups.mock.calls.length).toBeLessThan(5);
  });
});

describe("the bound of the spec walk does not depend on the order in which the classes are decided", () => {
  /** `I0 : I1 ... : I510` (511 interfaces, 512 types of the file with a class on top of them), a base on top of the chain and a class on top of that. */
  const source = (baseFirst: boolean): string => {
    const lines = ["package p"];
    for (let index = 0; index < 511; index += 1) lines.push(index + 1 < 511 ? `interface I${index} : I${index + 1}` : `interface I${index}`);
    const base = ["abstract class X : I0"];
    const boot = BOOT.map((line) => line.replace(": Base()", ": X()"));
    return [...lines, ...(baseFirst ? [...base, ...boot] : [...boot, ...base]), ""].join("\n");
  };

  it("answers the class on top of a 512-type graph the same in both orders of its declaration", async () => {
    for (const baseFirst of [true, false]) {
      const response = await kt([{ path: "Sample.kt", content: source(baseFirst) }]);
      expect(edgeLines(response, "CALLS")).not.toContain(BOOT_CALL);
    }
  });

  it("answers the base and the class above it the same whichever is decided first", () => {
    const decide = (order: readonly string[]): Record<string, boolean> => {
      const state = new KotlinState({ path: "A.kt", content: "", hash: "0".repeat(64) });
      for (let index = 0; index < 511; index += 1) state.typeSupers.set(`I${index}`, index + 1 < 511 ? [`I${index + 1}`] : []);
      state.typeSupers.set("X", ["I0"]);
      state.typeSupers.set("Boot", ["X"]);
      const supers: Record<string, string[]> = { X: ["I0"], Boot: ["X"] };
      const answers: Record<string, boolean> = {};
      for (const name of order) answers[name] = maySpec(state, classOf(name, supers[name] ?? []));
      return answers;
    };
    const classOf = (name: string, superNames: string[]): TypeScope => ({ keyword: "class", name, superNames, topLevel: true }) as unknown as TypeScope;
    expect(decide(["X", "Boot"])).toEqual({ X: false, Boot: true });
    expect(decide(["Boot", "X"])).toEqual({ X: false, Boot: true });
  });
});
