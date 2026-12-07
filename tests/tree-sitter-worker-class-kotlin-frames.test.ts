/**
 * Kotlin frames that change the receivers or the locals of the code they hold (Kotlin specification, Scopes and
 * identifiers; Overload resolution, Receivers, Call without an explicit receiver): the primary-constructor parameters that
 * a local class of an init block captures, an anonymous function with a receiver, the accessor of an extension property,
 * a call written in the form of a constructor call that a function, a member or a local callable binds first, and a context
 * receiver on a nested declaration. Each construct is tested where it stands in a class, a secondary constructor, an
 * object, a companion and a lambda with a receiver.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const kt = (...sources: string[]): Promise<KotlinResponse> =>
  kotlin.analyze(sources.map((content, at) => ({ path: `src/main/kotlin/p/A${String(at)}.kt`, content })));

const LAMBDA = "the call is inside a lambda, and a lambda receiver may bind the name instead of the enclosing type";
const LOCAL = "a local function, parameter or variable of this name is in scope and binds the call first; local declarations are not graph nodes";
const SEVERAL = "several declarations of this name are visible; overriding is not modelled";
const PROPERTY = "a property of this name may bind the call through invoke; properties are not graph nodes";
const HIDDEN =
  "the call is inside a declaration whose receiver the worker does not read (a context receiver, a local or anonymous extension function, or a class declared in an extension function or in the accessor of an extension property), and that receiver may bind the name before the enclosing type";

/** The call mark of a local type's holder (`m()`, `a(A0.kt)`) and its ordinal are left out: these tests are about which declaration binds. */
const plain = (line: string): string => line.replace(/\([^)]*\)/gu, "").replace(/\$\d+/gu, "");
const callerOf = (line: string): string => line.split(" -> ")[0] as string;

/** The CALLS lines whose caller contains `fragment`, without the calls that no declaration of the request answers. */
function from(response: KotlinResponse, fragment: string): string[] {
  return edgeLines(response, "CALLS")
    .filter((line) => callerOf(line).includes(fragment) && !line.endsWith("[unresolved]"))
    .map(plain)
    .sort();
}

/** The reasons of the CALLS edges whose caller contains `fragment`, sorted. */
function reasonsFrom(response: KotlinResponse, fragment: string): string[] {
  return response.edges
    .filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName.includes(fragment) && edge.ambiguity !== undefined)
    .map((edge) => (edge.ambiguity as { reason: string }).reason)
    .sort();
}

describe("a local class of an init block captures the plain primary-constructor parameters", () => {
  it("a function-typed parameter binds before the member of the class", async () => {
    const response = await kt(`package p
class C(foo: () -> Unit) {
  fun foo() {}
  init {
    class L {
      fun r() {
        foo()
      }
    }
    L().r()
  }
}
`);
    expect(from(response, "L.r")).toEqual(["Method:p.C.C.L.r -> Method:p.C.foo [heuristic]"]);
    expect(reasonsFrom(response, "L.r")).toEqual([LOCAL]);
  });

  it("a class declared inside a method does not see the parameter: the member binds", async () => {
    const response = await kt(`package p
class C(foo: () -> Unit) {
  fun foo() {}
  fun m() {
    class L {
      fun r() {
        foo()
      }
    }
  }
}
`);
    expect(from(response, "L.r")).toEqual(["Method:p.C.m.L.r -> Method:p.C.foo [verified]"]);
  });

  it("a local class inside a local class of the init block sees it too", async () => {
    const response = await kt(`package p
class C(foo: () -> Unit) {
  fun foo() {}
  init {
    class L {
      fun r() {
        class M {
          fun s() {
            foo()
          }
        }
      }
    }
  }
}
`);
    expect(from(response, "M.s")).toEqual(["Method:p.C.C.L.r.M.s -> Method:p.C.foo [heuristic]"]);
  });

  it("a parameter of a secondary constructor is a local of its body", async () => {
    const response = await kt(`package p
class C {
  fun foo() {}
  constructor(foo: () -> Unit) {
    class L {
      fun r() {
        foo()
      }
    }
  }
}
`);
    expect(from(response, "L.r")).toEqual(["Method:p.C.C.L.r -> Method:p.C.foo [heuristic]"]);
  });

  it("a property parameter (val) is a field, not a local: it is a property that no declaration answers", async () => {
    const response = await kt(`package p
class C(val foo: () -> Unit) {
  init {
    class L {
      fun r() {
        foo()
      }
    }
  }
}
`);
    expect(from(response, "L.r")).toEqual([]);
  });

  it("an object has no constructor parameters: the member binds", async () => {
    const response = await kt(`package p
object O {
  fun foo() {}
  init {
    class L {
      fun r() {
        foo()
      }
    }
  }
}
`);
    expect(from(response, "L.r")).toEqual(["Method:p.O.$init.L.r -> Method:p.O.foo [verified]"]);
  });
});

describe("an anonymous function with a receiver is a lambda with a receiver", () => {
  const HELPER = `class Helper {
  fun foo() {}
}
`;

  it("inside a member function, the member of the outer type is capped", async () => {
    const response = await kt(`package p
${HELPER}class Outer {
  fun foo() {}
  fun go(h: Helper) {
    val f = fun Helper.() {
      foo()
    }
    h.f()
  }
}
`);
    expect(from(response, "p.Outer.go")).toEqual(["Method:p.Outer.go -> Method:p.Outer.foo [heuristic]"]);
    expect(reasonsFrom(response, "p.Outer.go")).toEqual([HIDDEN]);
  });

  it("inside a top-level function, the top-level function is capped", async () => {
    const response = await kt(`package p
${HELPER}fun foo() {}
fun go(h: Helper) {
  val f = fun Helper.() {
    foo()
  }
  h.f()
}
`);
    expect(from(response, "Function:p.go")).toEqual(["Function:p.go -> Function:p.foo [heuristic]"]);
    expect(reasonsFrom(response, "p.go")).toEqual([HIDDEN]);
  });

  it("this inside it is not the outer type", async () => {
    const response = await kt(`package p
${HELPER}class Outer {
  fun foo() {}
  fun go(h: Helper) {
    val f = fun Helper.() {
      this.foo()
    }
    h.f()
  }
}
`);
    expect(from(response, "p.Outer.go").every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });

  it("a local class declared in it is capped behind it", async () => {
    const response = await kt(`package p
${HELPER}class Outer {
  fun foo() {}
  fun go(h: Helper) {
    val f = fun Helper.() {
      class L {
        fun r() {
          foo()
        }
      }
    }
    h.f()
  }
}
`);
    expect(from(response, "L.r")).toEqual(["Method:p.Outer.go.L.r -> Method:p.Outer.foo [heuristic]"]);
  });

  it("an object member and a companion member are capped the same way", async () => {
    const response = await kt(`package p
${HELPER}object O {
  fun foo() {}
  fun go(h: Helper) {
    val f = fun Helper.() {
      foo()
    }
    h.f()
  }
}
class K {
  companion object {
    fun foo() {}
    fun go(h: Helper) {
      val f = fun Helper.() {
        foo()
      }
      h.f()
    }
  }
}
`);
    expect(from(response, "O.go")).toEqual(["Method:p.O.go -> Method:p.O.foo [heuristic]"]);
    expect(from(response, "Companion.go")).toEqual(["Method:p.K.Companion.go -> Method:p.K.Companion.foo [heuristic]"]);
  });

  it("inside a secondary constructor and inside a lambda with a receiver", async () => {
    const response = await kt(`package p
${HELPER}class Outer {
  fun foo() {}
  constructor(h: Helper) {
    val f = fun Helper.() {
      foo()
    }
    h.f()
  }
  fun other(h: Helper) {
    with(h) {
      val g = fun Helper.() {
        foo()
      }
    }
  }
}
`);
    expect(from(response, "Outer.Outer")).toEqual(["Method:p.Outer.Outer -> Method:p.Outer.foo [heuristic]"]);
    expect(from(response, "Outer.other").every((line) => line.endsWith("[heuristic]"))).toBe(true);
  });

  it("control: an anonymous function without a receiver keeps the member verified", async () => {
    const response = await kt(`package p
class Outer {
  fun foo() {}
  fun go() {
    val f = fun(x: Int) {
      foo()
    }
    f(1)
  }
}
`);
    expect(from(response, "p.Outer.go").filter((line) => line.includes("Outer.foo"))).toEqual(["Method:p.Outer.go -> Method:p.Outer.foo [verified]"]);
  });

  it("a parameter of an anonymous function is a local of its body", async () => {
    const response = await kt(`package p
class Outer {
  fun foo() {}
  fun go() {
    val f = fun(foo: () -> Unit) {
      foo()
    }
  }
}
`);
    expect(from(response, "p.Outer.go")).toEqual(["Method:p.Outer.go -> Method:p.Outer.foo [heuristic]"]);
    expect(reasonsFrom(response, "p.Outer.go")).toEqual([LOCAL]);
  });
});

describe("the accessor of an extension property has the extension receiver", () => {
  const HEAD = `package p
class Helper {
  fun foo() {}
}
fun foo() {}
`;

  it("a local class in the getter of a top-level extension property is capped", async () => {
    const response = await kt(`${HEAD}val Helper.x: Any
  get() {
    class L {
      fun r() {
        foo()
      }
    }
    return L()
  }
`);
    expect(from(response, "L.r")).toEqual(["Method:p.$init.L.r -> Function:p.foo [heuristic]"]);
    expect(reasonsFrom(response, "L.r")).toEqual([HIDDEN]);
  });

  it("a local class in the setter of an extension property is capped", async () => {
    const response = await kt(`${HEAD}var Helper.x: Any
  get() = 1
  set(value) {
    class L {
      fun r() {
        foo()
      }
    }
  }
`);
    expect(from(response, "L.r")).toEqual(["Method:p.$init.L.r -> Function:p.foo [heuristic]"]);
  });

  it("a member extension property of a class is capped too", async () => {
    const response = await kt(`${HEAD}class C {
  fun bar() {}
  val Helper.x: Any
    get() {
      class L {
        fun r() {
          bar()
        }
      }
      return L()
    }
}
`);
    expect(from(response, "L.r")).toEqual(["Method:p.C.$init.L.r -> Method:p.C.bar [heuristic]"]);
  });

  it("control: the getter of a plain property has no receiver, so its local class binds the top-level function", async () => {
    const response = await kt(`${HEAD}val x: Any
  get() {
    class L {
      fun r() {
        foo()
      }
    }
    return L()
  }
`);
    expect(from(response, "L.r")).toEqual(["Method:p.$init.L.r -> Function:p.foo [verified]"]);
  });
});

describe("a call written as a constructor call binds a function, a member or a local callable first", () => {
  it("a member function that has the name of a class", async () => {
    const response = await kt(`package p
class Item
class Outer {
  fun Item(): Int = 1
  fun run() {
    Item()
  }
}
`);
    expect(from(response, "Outer.run")).toEqual(["Method:p.Outer.run -> Method:p.Outer.Item [verified]"]);
  });

  it("a local function that has the name of a class", async () => {
    const response = await kt(`package p
class Item
fun run() {
  fun Item(): Int = 1
  Item()
}
`);
    expect(from(response, "p.run")).toEqual(["Function:p.run -> Class:p.Item [heuristic]"]);
    expect(reasonsFrom(response, "p.run")).toEqual([LOCAL]);
  });

  it("a local variable of function type that has the name of a class", async () => {
    const response = await kt(`package p
class Item
fun run() {
  val Item: () -> Int = { 1 }
  Item()
}
`);
    expect(from(response, "p.run")).toEqual(["Function:p.run -> Class:p.Item [heuristic]"]);
  });

  it("a member of an object and of a companion", async () => {
    const response = await kt(`package p
class Item
object O {
  fun Item(): Int = 1
  fun run() {
    Item()
  }
}
class K {
  companion object {
    fun Item(): Int = 1
    fun run() {
      Item()
    }
  }
}
`);
    expect(from(response, "O.run")).toEqual(["Method:p.O.run -> Method:p.O.Item [verified]"]);
    expect(from(response, "Companion.run")).toEqual(["Method:p.K.Companion.run -> Method:p.K.Companion.Item [verified]"]);
  });

  it("a member of the enclosing type reached from a lambda with a receiver is capped", async () => {
    const response = await kt(`package p
class Item
class Outer {
  fun Item(): Int = 1
  fun run(h: Any) {
    with(h) {
      Item()
    }
  }
}
`);
    expect(from(response, "Outer.run")).toEqual(["Method:p.Outer.run -> Method:p.Outer.Item [heuristic]"]);
    expect(reasonsFrom(response, "Outer.run")).toEqual([LAMBDA]);
  });

  it("a property of function type that has the name of a class may bind it through invoke", async () => {
    const response = await kt(`package p
class Item
class Outer {
  val Item: () -> Int = { 1 }
  fun run() {
    Item()
  }
}
`);
    expect(from(response, "Outer.run")).toEqual(["Method:p.Outer.run -> Class:p.Item [heuristic]"]);
    expect(reasonsFrom(response, "Outer.run")).toEqual([PROPERTY]);
  });

  it("an extension function of an implicit receiver that has the name of a class", async () => {
    const response = await kt(`package p
class Item
class Outer
fun Outer.Item(): Int = 1
class Other {
  fun run(o: Outer) {
    with(o) { Item() }
  }
}
class Tail {
  fun Outer.go() {
    Item()
  }
}
`);
    expect(from(response, "Tail.Outer.go").every((line) => line.endsWith("[heuristic]"))).toBe(true);
    expect(from(response, "Tail.Outer.go")).not.toEqual([]);
  });

  it("a class constructed in a lambda is capped: the receiver of the lambda may have a function of the name", async () => {
    const response = await kt(`package p
class Item
fun run(h: Any) {
  with(h) {
    Item()
  }
}
`);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.Item [heuristic]"]);
    expect(reasonsFrom(response, "p.run")).toEqual([LAMBDA]);
  });

  it("a class declared in the same lambda is a local classifier: its constructor binds before every receiver", async () => {
    const response = await kt(`package p
fun run(h: Any) {
  with(h) {
    class Item
    Item()
  }
}
`);
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.run.Item [verified]"]);
  });

  it("a top-level function of the same name competes with the constructor, in the package and through an explicit import", async () => {
    const response = await kt(
      `package p
class Item
fun Item(x: Int): Int = x
fun run() {
  Item(1)
}
`,
      `package q
import p.Item
class Other
fun go() {
  Item(2)
}
`,
    );
    expect(from(response, "Function:p.run")).toEqual(["Function:p.run -> Class:p.Item [heuristic]"]);
    expect(from(response, "Function:q.go")).toEqual(["Function:q.go -> Class:p.Item [heuristic]"]);
    expect(reasonsFrom(response, "p.run")).toEqual([SEVERAL]);
    expect(reasonsFrom(response, "q.go")).toEqual([SEVERAL]);
  });

  it("a member class is not a callable member: Item() inside its outer class constructs it", async () => {
    const response = await kt(`package p
class Outer {
  class Item
  fun run() {
    Item()
  }
}
`);
    expect(from(response, "Outer.run")).toEqual(["Method:p.Outer.run -> Class:p.Outer.Item [verified]"]);
  });

  it("control: a class that no function, member or local shares its name with is constructed (verified)", async () => {
    const response = await kt(`package p
class Item
class Outer {
  fun run() {
    Item()
  }
}
`);
    expect(from(response, "Outer.run")).toEqual(["Method:p.Outer.run -> Class:p.Item [verified]"]);
  });
});

describe("a context receiver on a nested declaration caps the calls of that declaration", () => {
  const HEAD = `package p
class Ctx {
  fun bar() {}
}
fun bar() {}
`;

  it("a nested class", async () => {
    const response = await kt(`${HEAD}class Outer {
  context(Ctx)
  class K {
    fun run() {
      bar()
    }
  }
}
`);
    expect(from(response, "K.run")).toEqual(["Method:p.Outer.K.run -> Function:p.bar [heuristic]"]);
    expect(reasonsFrom(response, "K.run")).toEqual([HIDDEN]);
  });

  it("a nested class of an object: the grammar loses the whole body, so nothing of it is verified and the file says so", async () => {
    const response = await kt(`${HEAD}object O {
  context(Ctx)
  class K {
    fun run() {
      bar()
    }
  }
}
`);
    expect(from(response, "K.run").filter((line) => line.endsWith("[verified]"))).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("syntax errors"))).toBe(true);
  });

  it("a nested class of a companion: the same", async () => {
    const response = await kt(`${HEAD}class Q {
  companion object {
    context(Ctx)
    class K {
      fun run() {
        bar()
      }
    }
  }
}
`);
    expect(from(response, "K.run").filter((line) => line.endsWith("[verified]"))).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("syntax errors"))).toBe(true);
  });

  it("a nested object", async () => {
    const response = await kt(`${HEAD}class Outer {
  context(Ctx)
  object N {
    fun run() {
      bar()
    }
  }
}
`);
    expect(from(response, "N.run")).toEqual(["Method:p.Outer.N.run -> Function:p.bar [heuristic]"]);
  });

  it("control: a nested class without a context receiver binds the top-level function", async () => {
    const response = await kt(`${HEAD}class Outer {
  class K {
    fun run() {
      bar()
    }
  }
}
`);
    expect(from(response, "K.run")).toEqual(["Method:p.Outer.K.run -> Function:p.bar [verified]"]);
  });

  it("control: a class after the contextual one is not capped", async () => {
    const response = await kt(`${HEAD}class Outer {
  context(Ctx)
  class K {
    fun run() {
      bar()
    }
  }
  class M {
    fun run() {
      bar()
    }
  }
}
`);
    expect(from(response, "M.run")).toEqual(["Method:p.Outer.M.run -> Function:p.bar [verified]"]);
  });
});
