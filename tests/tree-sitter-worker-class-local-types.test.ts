/**
 * Local type identity and lookup (Java and Kotlin). A local type is visible only in its own block, after its
 * declaration (JLS 6.3, 14.3; Kotlin specification, Scopes and identifiers), so its identity must be unique and
 * must come from the body that declares it and its place in the source: two local types of one name (in overloaded
 * functions, in sibling blocks, in two initializers, in a property initializer or an accessor) never share a name,
 * and no lookup by name reaches a local type from outside its block. Every type name written inside a local type,
 * the supertype of one of its member types included, is read in the scope chain of that local type.
 */
import { afterAll, describe, expect, it } from "vitest";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";
import { KotlinSession, edgeLines as kotlinLines } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const java = (...sources: string[]): Promise<Awaited<ReturnType<typeof analyzeJava>>> =>
  analyzeJava(sources.map((content, at) => ({ path: `p/F${String(at)}.java`, content })));
const kt = (...sources: string[]): ReturnType<KotlinSession["analyze"]> =>
  kotlin.analyze(sources.map((content, at) => ({ path: `src/main/kotlin/p/F${String(at)}.kt`, content })));

/** The call mark of a local type's holder (`m()`, `a(F0.kt)`) and its ordinal (`$2`) are left out: what is compared is which declaration a call binds. */
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const callerOf = (line: string): string => line.split(" -> ")[0] as string;
/** The CALLS lines whose caller name contains `fragment`, with the identity markers of local types left out. */
const javaFrom = (response: Awaited<ReturnType<typeof analyzeJava>>, fragment: string): string[] =>
  javaLines(response, "CALLS").filter((line) => callerOf(line).includes(fragment)).map(plain).sort();
const ktFrom = (response: Awaited<ReturnType<KotlinSession["analyze"]>>, fragment: string): string[] =>
  kotlinLines(response, "CALLS").filter((line) => callerOf(line).includes(fragment)).map(plain).sort();
/** The same lines as written, to pin the names. */
const rawFrom = (lines: string[], fragment: string): string[] => lines.filter((line) => callerOf(line).includes(fragment));

describe("Java: two local classes of one name never share a name", () => {
  it("sibling blocks of one method: each call is resolved in its own class", async () => {
    const response = await java(`package p;
class A {
  void helper() {}
  void m() {
    { class L { void run() { helper(); } } }
    { class L { void run() { helper(); } void helper() {} } }
  }
}
`);
    expect(javaFrom(response, ".run")).toEqual(["p.A.m.L.run -> p.A.helper verified", "p.A.m.L.run -> p.A.m.L.helper verified"]);
  });

  it("a static and an instance initializer", async () => {
    const response = await java(`package p;
class A {
  static void helper() {}
  static { class L { void run() { helper(); } } }
  { class L { void run() { helper(); } void helper() {} } }
}
`);
    expect(javaFrom(response, ".run")).toEqual(["p.A.$init.L.run -> p.A.$init.L.helper verified", "p.A.$init.L.run -> p.A.helper verified"]);
  });

  it("two overloads of one method", async () => {
    const response = await java(`package p;
class A {
  void helper() {}
  void m(int x) { class L { void run() { helper(); } } }
  void m() { class L { void run() { helper(); } void helper() {} } }
}
`);
    expect(javaFrom(response, ".run")).toEqual(["p.A.m.L.run -> p.A.helper verified", "p.A.m.L.run -> p.A.m.L.helper verified"]);
  });

  it("a local class and a member class that has the name of its method do not merge", async () => {
    const response = await java(`package p;
class A {
  static class m { static class L { void run() { helper(); } } }
  static void helper() {}
  void m() { class L { void helper() {} } }
}
`);
    expect(javaFrom(response, ".run")).toEqual(["p.A.m.L.run -> p.A.helper verified"]);
  });

  it("control: one local class", async () => {
    const response = await java(`package p;
class A {
  void helper() {}
  void m() { class L { void run() { helper(); } } }
}
`);
    expect(javaFrom(response, ".run")).toEqual(["p.A.m.L.run -> p.A.helper verified"]);
  });
});

describe("Java: every type name inside a local class sees the local scope", () => {
  const KEY = `package p;
class K { void hi() {} }
`;

  it("a member type of a local class that extends a local class of the name of a package type", async () => {
    const response = await java(
      KEY,
      `package p;
class A {
  void m() {
    class K { void hi() {} }
    class L { class Inner extends K { void q() { hi(); } } }
  }
}
`,
    );
    expect(javaFrom(response, ".q")).toEqual(["p.A.m.L.Inner.q -> p.A.m.K.hi verified"]);
  });

  it("control: a local class that extends the local class", async () => {
    const response = await java(
      KEY,
      `package p;
class A {
  void m() {
    class K { void hi() {} }
    class L extends K { void q() { hi(); } }
  }
}
`,
    );
    expect(javaFrom(response, ".q")).toEqual(["p.A.m.L.q -> p.A.m.K.hi verified"]);
  });

  it("a local class declared after the member type is not in scope for it", async () => {
    const response = await java(
      KEY,
      `package p;
class A {
  void m() {
    class L { class Inner extends K { void q() { hi(); } } }
    class K { void hi() {} }
  }
}
`,
    );
    expect(javaFrom(response, ".q")).toEqual(["p.A.m.L.Inner.q -> p.K.hi verified"]);
  });

  it("a method of the member type reads the type of its parameter in the local scope", async () => {
    const response = await java(
      KEY,
      `package p;
class A {
  void m() {
    class K { void hi() {} }
    class L { class Inner { void q(K k) { k.hi(); } } }
  }
}
`,
    );
    expect(javaFrom(response, ".q")).toEqual(["p.A.m.L.Inner.q -> p.A.m.K.hi heuristic"]);
  });
});

describe("Kotlin: a local class never gets the name of a nested or top-level class", () => {
  const STAR = `package q
class L
`;

  it("a property initializer of an object", async () => {
    const response = await kt(
      `package p
import q.*
object O {
  val x: Any = run {
    class L
    L()
  }
  fun b(): Any = L()
}
`,
      STAR,
    );
    expect(ktFrom(response, "p.O.b")).toEqual(["Method:p.O.b -> Class:q.L [verified]"]);
  });

  it("a top-level property initializer", async () => {
    const response = await kt(
      `package p
import q.*
val x: Any = run {
  class L
  L()
}
fun b(): Any = L()
`,
      STAR,
    );
    expect(ktFrom(response, "p.b")).toEqual(["Function:p.b -> Class:q.L [verified]"]);
  });

  it("a top-level getter", async () => {
    const response = await kt(
      `package p
import q.*
val x: Any
  get() {
    class L
    return L()
  }
fun b(): Any = L()
`,
      STAR,
    );
    expect(ktFrom(response, "p.b")).toEqual(["Function:p.b -> Class:q.L [verified]"]);
  });

  it("a member getter of a class", async () => {
    const response = await kt(
      `package p
import q.*
class C {
  val x: Any
    get() {
      class L
      return L()
    }
  fun b(): Any = L()
}
`,
      STAR,
    );
    expect(ktFrom(response, "p.C.b")).toEqual(["Method:p.C.b -> Class:q.L [verified]"]);
  });

  it("a class with secondary constructors only, the initializer before them", async () => {
    const response = await kt(
      `package p
import q.*
class C {
  val v = run {
    class L
    L()
  }
  constructor(x: Int)
  fun b(): Any = L()
}
`,
      STAR,
    );
    expect(ktFrom(response, "p.C.b")).toEqual(["Method:p.C.b -> Class:q.L [verified]"]);
  });

  it("the members of such a local class do not merge with a real class of the name", async () => {
    const response = await kt(`package p
fun helper() {}
object O {
  class L {
    fun run() { helper() }
  }
  val x: Any = run {
    class L {
      fun helper() {}
    }
    L()
  }
}
`);
    expect(ktFrom(response, "p.O.L.run")).toEqual(["Method:p.O.L.run -> Function:p.helper [verified]"]);
  });

  it("the members of a class of a member getter do not merge with a real class of the name", async () => {
    const response = await kt(`package p
fun helper() {}
class C {
  class L {
    fun run() { helper() }
  }
  val x: Any
    get() {
      class L {
        fun helper() {}
      }
      return L()
    }
}
`);
    expect(ktFrom(response, "p.C.L.run")).toEqual(["Method:p.C.L.run -> Function:p.helper [verified]"]);
  });
});

describe("Kotlin: two local classes of one name never share a name", () => {
  it("overloaded functions", async () => {
    const response = await kt(`package p
fun log() {}
fun a(x: Int): Any {
  class L {
    fun run() { log() }
  }
  return L()
}
fun a(): Any {
  class L {
    fun log() {}
  }
  return L()
}
`);
    expect(ktFrom(response, ".run")).toEqual(["Method:p.a.L.run -> Function:p.log [verified]"]);
  });

  it("two blocks of one function", async () => {
    const response = await kt(`package p
fun log() {}
fun a(c: Boolean): Any {
  if (c) {
    class L {
      fun run() { log() }
    }
    return L()
  } else {
    class L {
      fun log() {}
    }
    return L()
  }
}
`);
    expect(ktFrom(response, ".run")).toEqual(["Method:p.a.L.run -> Function:p.log [verified]"]);
  });

  it("two lambdas of one function", async () => {
    const response = await kt(`package p
fun log() {}
fun a(): Any {
  val f = {
    class L {
      fun run() { log() }
    }
    L()
  }
  val g = {
    class L {
      fun log() {}
    }
    L()
  }
  return f
}
`);
    expect(ktFrom(response, ".run").length).toBe(1);
    expect(ktFrom(response, ".run").every((line) => line.includes("-> Function:p.log"))).toBe(true);
  });

  it("a factory function that has the name of a class", async () => {
    const response = await kt(`package p
fun helper() {}
class Foo {
  class Local {
    fun run() { helper() }
  }
}
fun Foo(): Any {
  class Local {
    fun helper() {}
  }
  return Local()
}
`);
    expect(ktFrom(response, "p.Foo.Local.run")).toEqual(["Method:p.Foo.Local.run -> Function:p.helper [verified]"]);
  });

  it("control: one local class", async () => {
    const response = await kt(`package p
fun log() {}
fun a(): Any {
  class L {
    fun run() { log() }
  }
  return L()
}
`);
    expect(ktFrom(response, ".run")).toEqual(["Method:p.a.L.run -> Function:p.log [verified]"]);
  });
});

describe("the names of local types: the declaring body, then the order of declaration", () => {
  it("Java: a method, an initializer and a duplicate in the same body", async () => {
    const response = await java(`package p;
class A {
  static void helper() {}
  void m() {
    { class L { void run() { helper(); } } }
    { class L { void run() { helper(); } void helper() {} } }
  }
  static { class L { void run() { helper(); } } }
  { class L { void run() { helper(); } } }
}
`);
    expect(rawFrom(javaLines(response, "CALLS"), ".run")).toEqual([
      "p.A.$init(p/F0.java).L$2.run -> p.A.helper verified",
      "p.A.$init(p/F0.java).L.run -> p.A.helper verified",
      "p.A.m(p/F0.java).L$2.run -> p.A.m(p/F0.java).L$2.helper verified",
      "p.A.m(p/F0.java).L.run -> p.A.helper verified",
    ]);
  });

  it("Kotlin: a function, a property initializer and a duplicate in the same body", async () => {
    const response = await kt(`package p
fun helper() {}
fun a(c: Boolean): Any {
  if (c) {
    class L {
      fun run() { helper() }
    }
    return L()
  }
  class L {
    fun helper() {}
    fun run() { helper() }
  }
  return L()
}
val x: Any = run {
  class L {
    fun run() { helper() }
  }
  L()
}
`);
    expect(rawFrom(kotlinLines(response, "CALLS"), ".run")).toEqual([
      "Method:p.$init(src/main/kotlin/p/F0.kt).L.run -> Function:p.helper [heuristic]",
      "Method:p.a(src/main/kotlin/p/F0.kt).L$2.run -> Method:p.a(src/main/kotlin/p/F0.kt).L$2.helper [verified]",
      "Method:p.a(src/main/kotlin/p/F0.kt).L.run -> Function:p.helper [verified]",
    ]);
  });
});
