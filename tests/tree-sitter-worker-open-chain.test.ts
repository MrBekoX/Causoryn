/**
 * Call resolution below a supertype the request does not prove. A resolution is `verified` only when
 * no declaration the worker cannot see could come first under the rules of the language: a supertype
 * outside the request (in every mode), or, in an incomplete request, a supertype bound through a
 * wildcard import or a file the worker did not receive. A member that a type itself declares keeps
 * its level; any other member needs every supertype graph of the search to be closed (no unknown link
 * anywhere in it, above the declaring type as well), because the worker does not model overriding.
 * Each case feeds the failure scenario to the real worker code, in Java and in Kotlin.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinEdgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaEdgeLines } from "./fixtures/java/harness.js";
import { analyzePhp, edgeLines as phpEdgeLines } from "./fixtures/php/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const INCOMPLETE_REASON = "the request is incomplete; a closer declaration may be in a file that was not analyzed";
const OPEN_CHAIN_REASON =
  "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";

function reasons(response: { edges: readonly { kind: string; ambiguity?: { reason: string } }[] }, kind = "CALLS"): string[] {
  return response.edges.filter((edge) => edge.kind === kind && edge.ambiguity !== undefined).map((edge) => edge.ambiguity?.reason ?? "");
}

const kt = (files: { path: string; content: string }[], extra: Record<string, unknown> = {}): Promise<KotlinResponse> =>
  kotlin.analyze(
    files.map((file) => ({ ...file, path: `src/main/kotlin/${file.path}` })),
    extra,
  );

describe("a supertype bound through a wildcard import (incomplete request)", () => {
  const javaFiles = [
    { path: "q/Base.java", content: "package q;\npublic class Base { public void g() {} }\n" },
    { path: "p/A.java", content: "package p;\nimport q.*;\nclass A extends Base { void f() { g(); this.g(); } }\n" },
  ];
  const kotlinFiles = [
    { path: "q/Base.kt", content: "package q\nopen class Base { fun g() {} }\n" },
    { path: "p/A.kt", content: "package p\nimport q.*\nclass A : Base() { fun f() { g(); this.g() } }\n" },
  ];

  it("caps a Java member reached through it, next to the capped INHERITS edge", async () => {
    const complete = await analyzeJava(javaFiles);
    expect(javaEdgeLines(complete, "CALLS")).toEqual(["p.A.f -> q.Base.g verified"]);
    const incomplete = await analyzeJava(javaFiles, { incomplete: true });
    expect(javaEdgeLines(incomplete, "INHERITS")).toEqual(["p.A -> q.Base heuristic"]);
    expect(javaEdgeLines(incomplete, "CALLS")).toEqual(["p.A.f -> q.Base.g heuristic"]);
    expect(reasons(incomplete)).toEqual([OPEN_CHAIN_REASON]);
  });

  it("caps a Kotlin member reached through it", async () => {
    expect(kotlinEdgeLines(await kt(kotlinFiles), "CALLS")).toEqual(["Method:p.A.f -> Method:q.Base.g [verified]"]);
    const incomplete = await kt(kotlinFiles, { incomplete: true });
    expect(kotlinEdgeLines(incomplete, "CALLS")).toEqual(["Method:p.A.f -> Method:q.Base.g [heuristic]"]);
  });
});

describe("the rungs after 'no member found' below an open supertype chain", () => {
  const JAVA_UTIL = { path: "p/Util.java", content: "package p;\npublic class Util { public static void cancel() {} public static void stop() {} }\n" };

  it("caps a Kotlin function of the same package when a class extends a type outside the request (complete request)", async () => {
    const files = [{ path: "p/Svc.kt", content: "package p\nfun save(o: Int) {}\nclass Svc : Base() { fun run(o: Int) { save(o) } }\n" }];
    for (const extra of [{}, { incomplete: true }]) {
      const response = await kt(files, extra);
      expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.Svc.run -> Function:p.save [heuristic]"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("keeps the Kotlin function verified when every supertype is in the request", async () => {
    const files = [
      { path: "p/Svc.kt", content: "package p\nfun save(o: Int) {}\nclass Svc : Base() { fun run(o: Int) { save(o) } }\n" },
      { path: "p/Base.kt", content: "package p\nopen class Base { fun other() {} }\n" },
    ];
    expect(kotlinEdgeLines(await kt(files), "CALLS")).toEqual(["Method:p.Svc.run -> Function:p.save [verified]"]);
    // An extension on the class, declared in a file that was not analyzed, would come before the function.
    const incomplete = await kt(files, { incomplete: true });
    expect(kotlinEdgeLines(incomplete, "CALLS")).toEqual(["Method:p.Svc.run -> Function:p.save [heuristic]"]);
    expect(reasons(incomplete)).toEqual([INCOMPLETE_REASON]);
  });

  it("caps a Kotlin function of an explicit and of a wildcard import below a type outside the request", async () => {
    const files = [
      { path: "util/Util.kt", content: "package util\nfun one(a: Int) {}\nfun two(a: Int) {}\n" },
      {
        path: "p/Svc.kt",
        content: "package p\nimport util.one\nimport util.*\nclass Svc : Lib() { fun run() { one(1); two(2) } }\n",
      },
    ];
    const response = await kt(files);
    expect(kotlinEdgeLines(response, "CALLS")).toEqual([
      "Method:p.Svc.run -> Function:util.one [heuristic]",
      "Method:p.Svc.run -> Function:util.two [heuristic]",
    ]);
    expect(reasons(response)).toEqual([OPEN_CHAIN_REASON, OPEN_CHAIN_REASON]);
  });

  it("caps a Java single static import below a library supertype, without an incomplete request", async () => {
    const files = [
      JAVA_UTIL,
      {
        path: "p/Job.java",
        content: "package p;\nimport static p.Util.cancel;\nimport java.util.TimerTask;\nclass Job extends TimerTask { public void run() { cancel(); } }\n",
      },
    ];
    const response = await analyzeJava(files);
    expect(javaEdgeLines(response, "CALLS")).toEqual(["p.Job.run -> p.Util.cancel heuristic"]);
    expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
  });

  it("caps a Java static wildcard import below a library supertype", async () => {
    const files = [
      JAVA_UTIL,
      { path: "p/Job.java", content: "package p;\nimport static p.Util.*;\nclass Job extends Base { void run() { stop(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.Job.run -> p.Util.stop heuristic"]);
  });

  it("keeps a Java static import verified when the supertype is in the request and declares no such member", async () => {
    const files = [
      JAVA_UTIL,
      { path: "p/Base.java", content: "package p;\nclass Base { void other() {} }\n" },
      { path: "p/Job.java", content: "package p;\nimport static p.Util.cancel;\nclass Job extends Base { void run() { cancel(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.Job.run -> p.Util.cancel verified"]);
    expect(javaEdgeLines(await analyzeJava(files, { incomplete: true }), "CALLS")).toEqual(["p.Job.run -> p.Util.cancel verified"]);
  });

  it("keeps a PHP global function verified below a parent outside the request, because a bare PHP call never reaches a member", async () => {
    const files = [
      { path: "src/global.php", content: '<?php\nfunction format($x) { return "g"; }\n' },
      { path: "src/Checkout.php", content: "<?php\nclass Checkout extends \\Lib\\Base { function run() { return format(1); } }\n" },
    ];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["Checkout.run -> format verified"]);
  });

  it("caps a Kotlin call whose member sits in an outer type below a nearer type outside the request (complete request)", async () => {
    const files = [
      {
        path: "p/Outer.kt",
        content: ["package p", "class Outer {", "  fun go() {}", "  inner class Inner : Lib() {", "    fun run() { go() }", "  }", "}", ""].join("\n"),
      },
    ];
    const response = await kt(files);
    expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.Outer.Inner.run -> Method:p.Outer.go [heuristic]"]);
  });

  it("leaves a Kotlin call unresolved when a nested class names a member that only the outer instance has, whatever its supertypes", async () => {
    const files = [
      {
        path: "p/Outer.kt",
        content: ["package p", "class Outer {", "  fun go() {}", "  class Inner : Lib() {", "    fun run() { go() }", "  }", "}", ""].join("\n"),
      },
    ];
    const response = await kt(files);
    expect(kotlinEdgeLines(response, "CALLS")).toEqual(["Method:p.Outer.Inner.run -> UnknownExternal:go [unresolved]"]);
  });
});

describe("an unknown link anywhere in the supertype graph caps an inherited member", () => {
  it("caps a member of a direct in-request supertype that extends a library type", async () => {
    const files = [
      { path: "p/Base.java", content: "package p;\nimport org.lib.Thing;\nclass Base extends Thing { void foo() {} }\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Base { void run() { foo(); this.foo(); } }\n" },
    ];
    for (const extra of [{}, { incomplete: true }]) {
      const response = await analyzeJava(files, extra);
      expect(javaEdgeLines(response, "CALLS")).toEqual(["p.C.run -> p.Base.foo heuristic"]);
      expect(reasons(response)).toEqual([OPEN_CHAIN_REASON]);
    }
  });

  it("caps the same member in Kotlin", async () => {
    const files = [
      { path: "p/Base.kt", content: "package p\nimport org.lib.Thing\nopen class Base : Thing() { fun foo() {} }\n" },
      { path: "p/C.kt", content: "package p\nclass C : Base() { fun run() { foo() } }\n" },
    ];
    for (const extra of [{}, { incomplete: true }]) {
      expect(kotlinEdgeLines(await kt(files, extra), "CALLS")).toEqual(["Method:p.C.run -> Method:p.Base.foo [heuristic]"]);
    }
  });

  it("caps a class member next to an interface outside the request at the same distance", async () => {
    const files = [
      { path: "p/Top.java", content: "package p;\nclass Top { void foo() {} }\n" },
      { path: "p/Mid.java", content: "package p;\nimport org.lib.Iface;\nclass Mid extends Top implements Iface {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid { void run() { foo(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
  });

  it("caps a default method of an interface next to a supertype outside the request at the same distance", async () => {
    const files = [
      { path: "p/Top.java", content: "package p;\ninterface Top { default void foo() {} }\n" },
      { path: "p/Mid.java", content: "package p;\nimport org.lib.Base;\nclass Mid extends Base implements Top {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid { void run() { foo(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
  });

  it("caps an inherited PHP method next to a trait outside the request, because a trait beats the parent class", async () => {
    const parent = { path: "src/P.php", content: "<?php\nclass P { function foo() {} }\n" };
    const files = [parent, { path: "src/C.php", content: "<?php\nclass C extends P { use \\Lib\\T; function run() { $this->foo(); } }\n" }];
    expect(phpEdgeLines(await analyzePhp(files), "CALLS")).toEqual(["C.run -> P.foo heuristic"]);
    const closed = [parent, { path: "src/C.php", content: "<?php\nclass C extends P { function run() { $this->foo(); } }\n" }];
    expect(phpEdgeLines(await analyzePhp(closed), "CALLS")).toEqual(["C.run -> P.foo verified"]);
  });

  it("caps a class method when the way to it passes an interface outside the request", async () => {
    const files = [
      { path: "p/Top.java", content: "package p;\nclass Top { void foo() {} }\n" },
      { path: "p/Mid2.java", content: "package p;\nclass Mid2 extends Top {}\n" },
      { path: "p/Mid.java", content: "package p;\nimport org.lib.Iface;\nclass Mid extends Mid2 implements Iface {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid { void run() { foo(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
  });

  it("caps a default method when a class on the way to it has a superclass outside the request", async () => {
    const files = [
      { path: "p/Top.java", content: "package p;\ninterface Top { default void foo() {} }\n" },
      { path: "p/Mid.java", content: "package p;\nimport org.lib.Base;\nclass Mid extends Base {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid implements Top { void run() { foo(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
  });

  it("caps the call when the unknown supertype is only above the declaring class of the chain", async () => {
    const files = [
      { path: "p/Top.java", content: "package p;\nimport org.lib.Thing;\nclass Top extends Thing { void foo() {} }\n" },
      { path: "p/Mid.java", content: "package p;\nclass Mid extends Top {}\n" },
      { path: "p/C.java", content: "package p;\nclass C extends Mid { void run() { foo(); } }\n" },
    ];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> p.Top.foo heuristic"]);
  });

  it("keeps a member of the calling type itself verified below a library supertype", async () => {
    const files = [{ path: "p/C.java", content: "package p;\nimport org.lib.Thing;\nclass C extends Thing { void foo() {} void run() { foo(); this.foo(); } }\n" }];
    expect(javaEdgeLines(await analyzeJava(files), "CALLS")).toEqual(["p.C.run -> p.C.foo verified"]);
  });
});
