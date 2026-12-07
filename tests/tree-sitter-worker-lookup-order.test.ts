/**
 * Member lookup in the order of each language, which chooses the target of a call.
 * Java and Kotlin: the type itself, the superclass chain class by class, then the interfaces, so a
 * class method at any depth is the target before an interface default method. PHP: for each class of
 * the parent chain its own members, then the members of the traits it uses (a trait used by a trait
 * included), then its parent. In Kotlin the companion object of a class is an implicit receiver.
 * Whether the target is proven is a matter of uniqueness (see the uniqueness test file): where more
 * than one declaration of the name is visible, or a library type may declare it, the call keeps the
 * target the order chose but is `heuristic`. Each case feeds a failure scenario to the real worker code.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinEdgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpEdgeLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const OPEN_CHAIN_REASON =
  "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";
const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";
const SEVERAL_REASON = "several declarations of this name are visible; overriding is not modelled";

function reasons(response: { edges: readonly { kind: string; ambiguity?: { reason: string } }[] }): string[] {
  return response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => edge.ambiguity?.reason ?? "");
}

const kt = (files: { path: string; content: string }[], extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze(
    files.map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })),
    extra,
  );

const MODES: readonly Record<string, unknown>[] = [{}, { incomplete: true }];

describe("Java: a class method at any depth of the superclass chain beats an interface method", () => {
  const iface = { path: "p/I.java", content: "package p;\ninterface I { default void foo() {} }\n" };
  const mid = { path: "p/B.java", content: "package p;\nclass B extends Lib {}\n" };
  const user = { path: "p/C.java", content: "package p;\nclass C extends B implements I { void run() { foo(); } }\n" };

  it("caps the default method when a library class sits on the chain above the interface level", async () => {
    const files = [iface, { path: "p/B.java", content: "package p;\nimport org.lib.Lib;\nclass B extends Lib {}\n" }, user];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.I.foo heuristic"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("aims the call at the class of the request that declares the method, not at the default method, without proving it", async () => {
    const lib = { path: "p/Lib.java", content: "package p;\npublic class Lib { public void foo() {} }\n" };
    for (const extra of MODES) {
      const response = await analyzeJava([iface, lib, mid, user], extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.Lib.foo heuristic"]);
      expect(reasons(response)).toEqual([SEVERAL_REASON]);
    }
  });

  it("caps a method of the class chain when an interface outside the request lies nearer than the declaring class", async () => {
    const files = [
      { path: "p/Top.java", content: "package p;\nclass Top { void foo() {} }\n" },
      { path: "p/Mid2.java", content: "package p;\nclass Mid2 extends Top {}\n" },
      { path: "p/Mid.java", content: "package p;\nimport org.lib.Iface;\nclass Mid extends Mid2 implements Iface {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid { void run() { foo(); } }\n" },
    ];
    for (const extra of MODES) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("aims the call at the method of a deeper class, not at a default method of a nearer interface, without proving it", async () => {
    const files = [
      { path: "p/I.java", content: "package p;\ninterface I { default void foo() {} }\n" },
      { path: "p/Top.java", content: "package p;\nclass Top { public void foo() {} }\n" },
      { path: "p/Mid.java", content: "package p;\nclass Mid extends Top {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid implements I { void run() { foo(); this.foo(); } }\n" },
    ];
    const response = await analyzeJava(files);
    expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
    expect(reasons(response)).toEqual([SEVERAL_REASON]);
  });

  it("reaches the interface when no class of the chain declares the name and every link is in the request", async () => {
    const closed = [iface, { path: "p/B.java", content: "package p;\nclass B {}\n" }, user.content === "" ? user : { path: "p/C.java", content: "package p;\nclass C extends B implements I { void run() { foo(); } }\n" }];
    for (const extra of MODES) {
      expect(javaEdgeLines(await analyzeJava(closed, extra), "CALLS")).toEqual(["p.C.run -> p.I.foo verified"]);
    }
  });
});

describe("PHP: a trait, also one a trait uses, beats the inherited parent member", () => {
  const parent = { path: "src/P.php", content: "<?php\nclass P { function foo() {} }\n" };
  const user = { path: "src/C.php", content: "<?php\nclass C extends P { use T; function run() { $this->foo(); } }\n" };

  it("caps the inherited method when a trait the class uses has a trait outside the request", async () => {
    const files = [parent, { path: "src/T.php", content: "<?php\ntrait T { use \\Lib\\T2; }\n" }, user];
    for (const extra of MODES) {
      const response = await analyzePhp(files, extra);
      expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> P.foo heuristic"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("aims the call at the trait of the request that declares the method, not at the parent's, without proving it", async () => {
    const files = [
      parent,
      { path: "src/T.php", content: "<?php\ntrait T { use T2; }\n" },
      { path: "src/T2.php", content: "<?php\ntrait T2 { function foo() {} }\n" },
      user,
    ];
    for (const extra of MODES) {
      const response = await analyzePhp(files, extra);
      expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> T2.foo heuristic"]);
      expect(reasons(response)).toEqual([SEVERAL_REASON]);
    }
  });

  it("aims the call at the method of a trait before the one of the trait it uses, and an own method before both", async () => {
    const traits = [
      { path: "src/T.php", content: "<?php\ntrait T { use T2; function foo() {} }\n" },
      { path: "src/T2.php", content: "<?php\ntrait T2 { function foo() {} }\n" },
    ];
    const viaTrait = { path: "src/C.php", content: "<?php\nclass C extends P { use T; function run() { $this->foo(); } }\n" };
    expect(phpEdgeLines(await analyzePhp([parent, ...traits, viaTrait]), "CALLS")).toEqual(["C.run -> T.foo heuristic"]);
    const own = { path: "src/C.php", content: "<?php\nclass C extends P { use T; function foo() {} function run() { $this->foo(); } }\n" };
    expect(phpEdgeLines(await analyzePhp([parent, ...traits, own]), "CALLS")).toEqual(["C.run -> C.foo verified"]);
  });

  it("aims the call at the method the class inherits, not at the one of an interface, without proving it", async () => {
    const files = [
      parent,
      { path: "src/I.php", content: "<?php\ninterface I { function foo(); }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P implements I { function run() { $this->foo(); } }\n" },
    ];
    const response = await analyzePhp(files);
    expect(phpEdgeLines(response, "CALLS")).toEqual(["C.run -> P.foo heuristic"]);
    expect(reasons(response)).toEqual([SEVERAL_REASON]);
  });

  it("looks a parent:: call up in the parent chain only, not in the traits of the calling class", async () => {
    const files = [
      parent,
      { path: "src/T.php", content: "<?php\ntrait T { function foo() {} }\n" },
      { path: "src/C.php", content: "<?php\nclass C extends P { use T; function foo() { parent::foo(); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.foo -> P.foo verified"]);
  });

  it("aims the call at the constructor of a trait before the one of the parent, and caps it below a trait outside the request", async () => {
    const base = { path: "src/P.php", content: "<?php\nclass P { function __construct() {} }\n" };
    const trait = { path: "src/T.php", content: "<?php\ntrait T { function __construct() {} }\n" };
    const maker = { path: "src/M.php", content: "<?php\nclass M { function make() { return new C(); } }\n" };
    const files = [base, trait, maker, { path: "src/C.php", content: "<?php\nclass C extends P { use T; }\n" }];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["M.make -> T.__construct heuristic"]);
    const open = [base, maker, { path: "src/C.php", content: "<?php\nclass C extends P { use \\Lib\\T; }\n" }];
    expect(phpEdgeLines(await analyzePhp(open), "CALLS")).toEqual(["M.make -> P.__construct heuristic"]);
  });
});

describe("a superclass chain longer than the hop cap counts as open", () => {
  const classes = (count: number, last: string): { path: string; content: string }[] =>
    Array.from({ length: count }, (_, index) => {
      const own = index === 0 ? "import static p.Util.cancel; " : "";
      const body = index === 0 ? "void run() { cancel(); }" : index === count - 1 ? last : "";
      const base = index === count - 1 ? "" : ` extends C${index + 1}`;
      return { path: `p/C${index}.java`, content: `package p;\n${own}class C${index}${base} { ${body} }\n` };
    });
  const util = { path: "p/Util.java", content: "package p;\npublic class Util { public static void cancel() {} }\n" };

  it("caps a static import below a chain of 18 classes whose last class declares the name", async () => {
    for (const extra of MODES) {
      const response = await analyzeJava([util, ...classes(18, "void cancel() {}")], extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C0.run -> p.Util.cancel heuristic"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("binds the class that declares the name when the chain ends within the cap, because a member of the class beats the static import", async () => {
    for (const extra of MODES) {
      const response = await analyzeJava([util, ...classes(17, "void cancel() {}")], extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C0.run -> p.C16.cancel verified"]);
      expect(reasons(response)).toEqual([]);
    }
  });

  it("proves the class that declares the name when the chain ends within the cap and nothing else of the name is visible", async () => {
    const lone = classes(17, "void cancel() {}").map((file, index) => (index === 0 ? { ...file, content: file.content.replace("import static p.Util.cancel; ", "") } : file));
    for (const extra of MODES) {
      expect(javaEdgeLines(await analyzeJava(lone, extra), "CALLS")).toEqual(["p.C0.run -> p.C16.cancel verified"]);
    }
  });

  it("keeps the static import verified below a chain of 17 classes that declares nothing", async () => {
    for (const extra of MODES) {
      expect(javaEdgeLines(await analyzeJava([util, ...classes(17, "")], extra), "CALLS")).toEqual(["p.C0.run -> p.Util.cancel verified"]);
    }
  });
});

describe("Kotlin: the companion object of a class is an implicit receiver", () => {
  const top = "package p\nfun make(): Int = 0\n";

  it("binds an unqualified call to the member of the companion before a function of the package", async () => {
    const source = `${top}class C {\n  companion object { fun make(): Int = 1 }\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.C.Companion.make [verified]"]);
    // An extension on the class, declared in a file that was not analyzed, would come before the companion.
    const incomplete = await kt([{ path: "p/C.kt", content: source }], { incomplete: true });
    expect(kotlinEdgeLines(incomplete, "CALLS")).toEqual(["Method:p.C.run -> Method:p.C.Companion.make [heuristic]"]);
    expect(reasons(incomplete)).toEqual([INCOMPLETE_REASON]);
  });

  it("does the same for a named companion", async () => {
    const source = `${top}class C {\n  companion object Factory { fun make(): Int = 1 }\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.C.Factory.make [verified]"]);
  });

  it("does not count a nested object that is not the companion", async () => {
    const source = `${top}class C {\n  object Helper { fun make(): Int = 1 }\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).toEqual(["Method:p.C.run -> Function:p.make [verified]"]);
  });

  it("caps the function of the package when the companion has a supertype outside the request", async () => {
    const source = `${top}class C {\n  companion object : org.lib.Factory()\n  fun run() { make() }\n}\n`;
    for (const extra of MODES) {
      const response = await kt([{ path: "p/C.kt", content: source }], extra);
      expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Function:p.make [heuristic]"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("binds a member the companion inherits from a supertype of the request, because the companion is an implicit receiver that comes before the functions of the package", async () => {
    const source = `${top}open class F { fun make(): Int = 2 }\nclass C {\n  companion object : F()\n  fun run() { make() }\n}\n`;
    const response = await kt([{ path: "p/C.kt", content: source }]);
    expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.C.run -> Method:p.F.make [verified]"]);
    expect(reasons(response)).toEqual([]);
  });

  it("proves a member the companion inherits from a supertype of the request when nothing else of the name is visible", async () => {
    const source = "package p\nopen class F { fun make(): Int = 2 }\nclass C {\n  companion object : F()\n  fun run() { make() }\n}\n";
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.F.make [verified]"]);
  });

  it("prefers the member of the class itself to the one of its companion, and caps the companion's below a class supertype outside the request", async () => {
    const own = `${top}class C {\n  companion object { fun make(): Int = 1 }\n  fun make(): Int = 3\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: own }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.C.make [verified]"]);
    const open = `${top}class C : org.lib.Base() {\n  companion object { fun make(): Int = 1 }\n  fun run() { make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: open }]), "CALLS")).toEqual(["Method:p.C.run -> Method:p.C.Companion.make [heuristic]"]);
  });

  it("does not reach the companion through an explicit this", async () => {
    const source = `package p\nclass C {\n  companion object { fun make(): Int = 1 }\n  fun run() { this.make() }\n}\n`;
    expect(kotlinEdgeLines(await kt([{ path: "p/C.kt", content: source }]), "CALLS")).not.toContain("Method:p.C.run -> Method:p.C.Companion.make [verified]");
  });
});
