/**
 * Generated inputs that make a walk of the call resolver as long as the input lets it be (a name read from the inside of deeply nested classes, thousands of owners of
 * one member type, a long local name, a large trait graph). Each one is a source the resolver must answer, in a few seconds and with the production command line, by
 * finishing the walk or by stopping on the work budget (the request is then `partial` with one diagnostic and the later calls are `heuristic`). It never fails the request.
 */

/** One source file of a request. */
export interface ShapeFile {
  readonly path: string;
  readonly content: string;
}

const LF = String.fromCharCode(10);

function repeatAt(count: number, piece: (at: number) => string): string {
  return Array.from({ length: count }, (_unused, at) => piece(at)).join("");
}

/** Java: `owners` classes each declare a member type `K`, and `readers` local classes of one method read the local class `K`. */
export function javaManyOwners(owners: number, readers: number): ShapeFile[] {
  const declared = Array.from({ length: owners }, (_unused, at) => `class T${String(at)} { interface K {} }`).join(LF);
  const reading = Array.from({ length: readers }, (_unused, at) => `class L${String(at)} { void g() { new K(); } }`).join(" ");
  return [
    { path: "p/T.java", content: `package p;${LF}${declared}${LF}` },
    { path: "p/A.java", content: `package p; class A { void m() { class K { K() {} } ${reading} } }${LF}` },
  ];
}

/** Java: `reads` classes (declared at the top level or in the method) are created from the innermost of `depth` nested local classes; `pad` lengthens each name. */
export function javaDeepReads(depth: number, reads: number, options: { readonly pad?: number; readonly local?: boolean } = {}): ShapeFile[] {
  const name = (at: number): string => `K${"x".repeat(options.pad ?? 0)}${String(at)}`;
  const declared = Array.from({ length: reads }, (_unused, at) => `class ${name(at)} { ${name(at)}() {} }`).join(" ");
  const open = repeatAt(depth, (at) => `class L${String(at)} { void g() { `);
  const close = "} } ".repeat(depth);
  const creating = Array.from({ length: reads }, (_unused, at) => `new ${name(at)}();`).join(" ");
  const body = `${open}${creating} ${close}`;
  const content = options.local === true ? `package p; class A { void m() { ${declared} ${body}} }${LF}` : `package p; ${declared} class A { void m() { ${body}} }${LF}`;
  return [{ path: "p/A.java", content }];
}

/** Java: `depth` local classes nest, each extends a class, and the innermost creates a class declared before them. */
export function javaNestedLocalExtends(depth: number): ShapeFile[] {
  const open = repeatAt(depth, (at) => `class L${String(at)} extends E { void g() { `);
  return [{ path: "p/A.java", content: `package p; class E {} class A { void m() { class K { K() {} } ${open}new K(); ${"} } ".repeat(depth)}} }${LF}` }];
}

/** Java: `depth` member classes nest, each extends a class. */
export function javaNestedMemberExtends(depth: number): ShapeFile[] {
  const open = repeatAt(depth, (at) => `static class M${String(at)} extends E { `);
  return [{ path: "p/A.java", content: `package p; class E {} class A { ${open} void g() { new E(); } ${"}".repeat(depth)} }${LF}` }];
}

/** Kotlin: `count` functions each declare a class `A`, and one function calls `A.b()` `count` times (the type receiver reads the local classes of the file). */
export function kotlinLocalClassReceivers(count: number, form: "split" | "inline"): ShapeFile[] {
  const lines = ["package p", "class Q {", "    companion object {", "        fun b() {}", "    }", "}"];
  if (form === "split") {
    for (let at = 0; at < count; at += 1) lines.push(`fun f${String(at)}() {`, "    class A", "}");
    lines.push("fun g() {", ...Array.from({ length: count }, () => "    A.b()"), "}");
  } else {
    for (let at = 0; at < count; at += 1) lines.push(`fun f${String(at)}() {`, "    class A", "    A.b()", "}");
  }
  return [{ path: "src/main/kotlin/p/A.kt", content: `${lines.join(LF)}${LF}` }];
}

/** Kotlin: a nested object of the given name is called from its class (the name is cut at 200 characters in the outline). */
export function kotlinNamedObject(name: string): ShapeFile[] {
  const lines = ["package p", "class C {", `    object ${name} {`, "        fun make() {}", "    }", "    fun f() {", `        ${name}.make()`, "    }", "}"];
  return [{ path: "src/main/kotlin/p/A.kt", content: `${lines.join(LF)}${LF}` }];
}

/** Kotlin: `depth` classes nest, each extends a class, and the innermost creates a local class declared before them. */
export function kotlinNestedExtends(depth: number): ShapeFile[] {
  const open = repeatAt(depth, (at) => `    class L${String(at)} : E() {${LF}`);
  return [{ path: "src/main/kotlin/p/A.kt", content: `package p${LF}open class E${LF}class A {${LF}    fun m() {${LF}    class K { constructor() }${LF}${open}    val x = K()${LF}${`}${LF}`.repeat(depth)}    }${LF}}${LF}` }];
}

/** Kotlin: `depth` member classes nest, each extends a class that has the member the innermost one calls. */
export function kotlinNestedMembers(depth: number): ShapeFile[] {
  const open = repeatAt(depth, (at) => `    class M${String(at)} : E() {${LF}`);
  return [{ path: "src/main/kotlin/p/A.kt", content: `package p${LF}open class E { fun f() {} }${LF}class A {${LF}${open}    fun g() { f() }${LF}${`}${LF}`.repeat(depth)}}${LF}` }];
}

/** Kotlin: a class nests `depth` classes and `reads` classes of the file are called from the innermost method (the classes around the call are all asked). */
export function kotlinDeepReads(depth: number, reads: number): ShapeFile[] {
  const declared = Array.from({ length: reads }, (_unused, at) => `class K${String(at)}`).join(LF);
  const open = repeatAt(depth, (at) => `    class L${String(at)} {${LF}`);
  const calling = Array.from({ length: reads }, (_unused, at) => `        K${String(at)}()`).join(LF);
  return [{ path: "src/main/kotlin/p/A.kt", content: `package p${LF}open class E${LF}${declared}${LF}class A {${LF}${open}    fun g() {${LF}${calling}${LF}    }${LF}${`}${LF}`.repeat(depth)}}${LF}` }];
}

/** The options of a PHP class that has a large trait graph and many subclasses. */
export interface PhpGraphShape {
  /** The call each subclass makes. */
  readonly call: string;
  /** A trait the subclass uses (one that no trait of the graph declares), written into the class body. */
  readonly extra?: string;
  /** The parent class declares the method `m`. */
  readonly parentMethod?: boolean;
  /** The method `m` is declared by the last trait of the graph. */
  readonly deepMethod?: boolean;
  /** Each caller extends a subclass of the class with the graph, not the class itself. */
  readonly twoLevels?: boolean;
}

/** PHP: a class uses `wide` traits that each use `deep` traits, and `subclasses` classes extend it and call a method. */
export function phpTraitGraph(wide: number, deep: number, subclasses: number, shape: PhpGraphShape): ShapeFile[] {
  const lines = ["<?php"];
  for (let at = 0; at < wide; at += 1) {
    lines.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; }`);
    for (let inner = 0; inner < deep; inner += 1) {
      const method = shape.deepMethod === true && at === wide - 1 && inner === deep - 1 ? "public function m() {}" : "";
      lines.push(`trait U${String(at)}_${String(inner)} { ${method} }`);
    }
  }
  lines.push(`class B { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; ${shape.parentMethod === true ? "public function m() {}" : ""} }`);
  lines.push("trait X {}");
  for (let at = 0; at < subclasses; at += 1) {
    if (shape.twoLevels === true) {
      lines.push(`class C${String(at)} extends B { }`);
      lines.push(`class D${String(at)} extends C${String(at)} { public function g() { ${shape.call}; } }`);
    } else {
      lines.push(`class C${String(at)} extends B { ${shape.extra ?? ""}public function g() { ${shape.call}; } }`);
    }
  }
  return [{ path: "src/a.php", content: `${lines.join(LF)}${LF}` }];
}

/** Java: `count` classes that each declare a nested `Builder` and read it (the shape of generated messages). */
export function javaBuilders(count: number): ShapeFile[] {
  return Array.from({ length: count }, (_unused, at) => ({
    path: `p/C${String(at)}.java`,
    content: `package p;${LF}public class C${String(at)} {${LF}  private C${String(at)}(Builder b) {}${LF}  public static Builder builder() { return new Builder(); }${LF}  public static class Builder {${LF}    public C${String(at)} build() { return new C${String(at)}(this); }${LF}  }${LF}}${LF}`,
  }));
}

/** Java: `count` adapters that each declare a `ViewHolder` and read it. */
export function javaViewHolders(count: number): ShapeFile[] {
  return Array.from({ length: count }, (_unused, at) => ({
    path: `p/Ad${String(at)}.java`,
    content: `package p;${LF}class Ad${String(at)} {${LF}  static class ViewHolder { ViewHolder(Object v) {} void bind() {} }${LF}  ViewHolder create(Object v) { return new ViewHolder(v); }${LF}  void onBind(ViewHolder h) { h.bind(); }${LF}}${LF}`,
  }));
}

/** Kotlin: `count` classes that each declare a nested `Builder` and read it. */
export function kotlinBuilders(count: number): ShapeFile[] {
  return Array.from({ length: count }, (_unused, at) => ({
    path: `src/main/kotlin/p/C${String(at)}.kt`,
    content: `package p${LF}class C${String(at)} private constructor(b: Builder) {${LF}    class Builder {${LF}        fun build(): C${String(at)} = C${String(at)}(this)${LF}    }${LF}    companion object {${LF}        fun builder(): Builder = Builder()${LF}    }${LF}}${LF}`,
  }));
}

/** PHP: `wide` traits that each use `deep` traits, every trait and the class declare `m`, and `subclasses` classes extend the class and call it. */
export function phpEveryTraitDeclares(wide: number, deep: number, subclasses: number): ShapeFile[] {
  const lines = ["<?php"];
  for (let at = 0; at < wide; at += 1) {
    lines.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; public function m() {} }`);
    for (let inner = 0; inner < deep; inner += 1) lines.push(`trait U${String(at)}_${String(inner)} { public function m() {} }`);
  }
  lines.push(`class B { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; public function m() {} }`);
  for (let at = 0; at < subclasses; at += 1) lines.push(`class C${String(at)} extends B { public function g() { $this->m(); } }`);
  return [{ path: "src/a.php", content: `${lines.join(LF)}${LF}` }];
}

/** PHP: a chain of `length` classes that each extend the one before, and a class at the end that calls a method of the first. */
export function phpClassChain(length: number): ShapeFile[] {
  const classes = Array.from({ length }, (_unused, at) => `class C${String(at)}${at === 0 ? "" : ` extends C${String(at - 1)}`} { public function f${String(at)}() {} }`).join(LF);
  return [{ path: "src/a.php", content: `<?php${LF}${classes}${LF}class Z extends C${String(length - 1)} { public function g() { $this->f0(); } }${LF}` }];
}

/** PHP: a chain of `length` traits that each use the one before. */
export function phpTraitChain(length: number): ShapeFile[] {
  const traits = Array.from({ length }, (_unused, at) => `trait T${String(at)} { ${at === 0 ? "" : `use T${String(at - 1)}; `}public function f${String(at)}() {} }`).join(LF);
  return [{ path: "src/a.php", content: `<?php${LF}${traits}${LF}class Z { use T${String(length - 1)}; public function g() { $this->f0(); self::f1(); } }${LF}` }];
}

/** PHP: `depth` anonymous classes nest, each extends a class. */
export function phpNestedAnonymous(depth: number): ShapeFile[] {
  const open = repeatAt(depth, () => "new class extends B { public function h() { ");
  return [{ path: "src/a.php", content: `<?php${LF}class B { public function f() {} }${LF}class A { public function m() { ${open} $this->f(); ${"} }; ".repeat(depth)} } }${LF}` }];
}

/** PHP: the `wide` traits of a graph, each using `deep` empty traits (`wide` x `deep` + `wide` traits). */
function phpEmptyTraitGraph(wide: number, deep: number): string[] {
  const rows: string[] = [];
  for (let at = 0; at < wide; at += 1) {
    rows.push(`trait T${String(at)} { use ${Array.from({ length: deep }, (_unused, inner) => `U${String(at)}_${String(inner)}`).join(", ")}; }`);
    for (let inner = 0; inner < deep; inner += 1) rows.push(`trait U${String(at)}_${String(inner)} {}`);
  }
  return rows;
}

/**
 * PHP: a class `S` that uses `wide` traits of `deep` empty traits each (a graph of `wide` x `deep` types), a class `B` that has only `__callStatic`, and `calls` calls `B::x()`
 * that `S` makes from `perMethod` calls per method. `B` is not in the graph of `S`, so every call goes to the magic method (the shape of a 1.6 MB file that held the worker for two minutes).
 */
export function phpMagicCalls(wide: number, deep: number, calls: number, perMethod = 100): ShapeFile[] {
  const rows = ["<?php", ...phpEmptyTraitGraph(wide, deep), "class B { public static function __callStatic($n, $a) {} }"];
  const methods = Array.from({ length: Math.ceil(calls / perMethod) }, (_unused, at) => `  public function g${String(at)}() { ${"B::x(); ".repeat(Math.min(perMethod, calls - at * perMethod))}}`);
  rows.push(`class S { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")};`, ...methods, "}");
  return [{ path: "src/a.php", content: `${rows.join(LF)}${LF}` }];
}

/** PHP: the same graph, a class `P` with a protected constructor, and `subclasses` classes that extend `S` and create a `P`. */
export function phpProtectedConstructors(wide: number, deep: number, subclasses: number): ShapeFile[] {
  const rows = ["<?php", ...phpEmptyTraitGraph(wide, deep), "class P { protected function __construct() {} }"];
  rows.push(`class S { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")}; }`);
  for (let at = 0; at < subclasses; at += 1) rows.push(`class C${String(at)} extends S { public function g() { new P(); } }`);
  return [{ path: "src/a.php", content: `${rows.join(LF)}${LF}` }];
}

/**
 * Java: a class `S` that implements `wide` interfaces which each extend `deep` interfaces (a graph of `wide` x `deep` types), a class `K` with a static method `f`, a field
 * named `K` declared somewhere else in the request (it obscures the type, JLS 6.4.2), and `calls` calls `K.f()` in `S`.
 */
export function javaFieldReceiverCalls(wide: number, deep: number, calls: number): ShapeFile[] {
  const rows = ["package p;"];
  for (let at = 0; at < wide; at += 1) {
    rows.push(`interface I${String(at)} extends ${Array.from({ length: deep }, (_unused, inner) => `J${String(at)}_${String(inner)}`).join(", ")} {}`);
    for (let inner = 0; inner < deep; inner += 1) rows.push(`interface J${String(at)}_${String(inner)} {}`);
  }
  rows.push("class K { static void f() {} }", "class Holder { int K; }");
  rows.push(`abstract class S implements ${Array.from({ length: wide }, (_unused, at) => `I${String(at)}`).join(", ")} {`);
  const perMethod = 100;
  for (let at = 0; at < Math.ceil(calls / perMethod); at += 1) rows.push(`  void g${String(at)}() { ${"K.f(); ".repeat(Math.min(perMethod, calls - at * perMethod))}}`);
  rows.push("}");
  return [{ path: "p/S.java", content: `${rows.join(LF)}${LF}` }];
}

/** Java: `imports` single static imports of a method `f` (of `imports` classes), and a class that calls `f()` `calls` times. */
export function javaStaticImportCalls(imports: number, calls: number): ShapeFile[] {
  const classes = Array.from({ length: imports }, (_unused, at) => ({ path: `q/C${String(at)}.java`, content: `package q;${LF}public class C${String(at)} { public static void f() {} }${LF}` }));
  const head = Array.from({ length: imports }, (_unused, at) => `import static q.C${String(at)}.f;`).join(LF);
  const methods = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `  void g${String(at)}() { ${"f(); ".repeat(Math.min(100, calls - at * 100))}}`).join(LF);
  return [...classes, { path: "p/A.java", content: `package p;${LF}${head}${LF}class A {${LF}${methods}${LF}}${LF}` }];
}

/** Java: `imports` imports on demand of packages the request does not declare, and `reads` creations of a class of the request. */
export function javaWildcardReads(imports: number, reads: number): ShapeFile[] {
  const head = Array.from({ length: imports }, (_unused, at) => `import w${String(at)}.*;`).join(LF);
  const methods = Array.from({ length: Math.ceil(reads / 100) }, (_unused, at) => `  void g${String(at)}() { ${"new T(); ".repeat(Math.min(100, reads - at * 100))}}`).join(LF);
  return [{ path: "p/T.java", content: `package p;${LF}class T {}${LF}` }, { path: "p/A.java", content: `package p;${LF}${head}${LF}class A {${LF}${methods}${LF}}${LF}` }];
}

/** Kotlin: `imports` star imports of packages the request does not declare, and `calls` calls of a function that no import supplies (and `calls` reads of a class of the package). */
export function kotlinStarImportCalls(imports: number, calls: number): ShapeFile[] {
  const head = Array.from({ length: imports }, (_unused, at) => `import w${String(at)}.*`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `fun g${String(at)}() {${LF}${"    missing()\n    T()\n".repeat(Math.min(100, calls - at * 100))}}`).join(LF);
  return [{ path: "src/main/kotlin/p/T.kt", content: `package p${LF}class T${LF}` }, { path: "src/main/kotlin/p/A.kt", content: `package p${LF}${head}${LF}${body}${LF}` }];
}

/** Kotlin: `count` extension functions `fun C<i>.f()` of one name, `count` properties named `f`, and `calls` calls of `f()` from a class. */
export function kotlinSameNameDeclarations(count: number, calls: number): ShapeFile[] {
  const decls = Array.from({ length: count }, (_unused, at) => `class C${String(at)} {${LF}    val f: Int = 1${LF}}${LF}fun C${String(at)}.f() {}`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `    fun g${String(at)}() {${LF}${"        f()\n".repeat(Math.min(100, calls - at * 100))}    }`).join(LF);
  return [{ path: "src/main/kotlin/p/D.kt", content: `package p${LF}${decls}${LF}` }, { path: "src/main/kotlin/p/A.kt", content: `package p${LF}class A {${LF}${body}${LF}}${LF}` }];
}

/**
 * Kotlin: `count` extension functions `fun C<i>.f(a: Int)` of one name (none is a property), an object `Obj` with a member `f(a: Int)`, and `calls` calls `Obj.f(1)` written inside a lambda
 * (`run { ... }`): the receiver of a lambda is not read, so each call asks whether an extension property named `f` could be one of its members.
 */
export function kotlinLambdaExplicitCalls(count: number, calls: number): ShapeFile[] {
  const decls = Array.from({ length: count }, (_unused, at) => `class C${String(at)}${LF}fun C${String(at)}.f(a: Int) {}`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `    fun g${String(at)}() {${LF}        run {${LF}${"            Obj.f(1)\n".repeat(Math.min(100, calls - at * 100))}        }${LF}    }`).join(LF);
  return [{ path: "src/main/kotlin/p/D.kt", content: `package p${LF}${decls}${LF}` }, { path: "src/main/kotlin/p/A.kt", content: `package p${LF}object Obj {${LF}    fun f(a: Int) {}${LF}}${LF}class A {${LF}${body}${LF}}${LF}` }];
}

/**
 * Java: a class `P` with `count` methods named `T` (overloads, no member type), a class `A` that extends it, and `calls` creations `new T()` of a top-level class `T` in `A`: each one
 * binds the name `T` in the scope of `A`, which asks the members of `P` named `T` whether one is a member type (JLS 6.4.1: a member type of a supertype shadows the top-level class).
 */
export function javaMemberTypeProbes(count: number, calls: number): ShapeFile[] {
  const overloads = Array.from({ length: count }, (_unused, at) => `    void T(${Array.from({ length: at + 1 }, (_inner, index) => `int a${String(index)}`).join(", ")}) {}`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `    void g${String(at)}() {${LF}${"        new T();\n".repeat(Math.min(100, calls - at * 100))}    }`).join(LF);
  return [
    { path: "src/main/java/p/T.java", content: `package p;${LF}public class T {}${LF}` },
    { path: "src/main/java/p/P.java", content: `package p;${LF}public class P {${LF}${overloads}${LF}}${LF}` },
    { path: "src/main/java/p/A.java", content: `package p;${LF}public class A extends P {${LF}${body}${LF}}${LF}` },
  ];
}

/**
 * Java: a class `K` with `count` overloads `f(int a0 ... int a<i>)` of one name (one for each argument count) and `calls` calls `f(1)` from a method of `K` itself: the members of the owner
 * of the caller with that name, and all of its members, are `count` declarations that a call must not walk again.
 */
export function javaOverloadedOwnerCalls(count: number, calls: number): ShapeFile[] {
  const overloads = Array.from({ length: count }, (_unused, at) => `    void f(${Array.from({ length: at + 1 }, (_inner, index) => `int a${String(index)}`).join(", ")}) {}`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `    void g${String(at)}() {${LF}${"        f(1);\n".repeat(Math.min(100, calls - at * 100))}    }`).join(LF);
  return [{ path: "src/main/java/p/K.java", content: `package p;${LF}public class K {${LF}${overloads}${LF}${body}${LF}}${LF}` }];
}

/**
 * Kotlin: `count` top-level functions `f(a0 ... a<i>)` of one name and package (one for each argument count) and `calls` calls `f(1)` from another function of the package: the functions
 * of that qualified name are `count` declarations that a call must not walk again.
 */
export function kotlinSameNameTopLevelCalls(count: number, calls: number): ShapeFile[] {
  const functions = Array.from({ length: count }, (_unused, at) => `fun f(${Array.from({ length: at + 1 }, (_inner, index) => `a${String(index)}: Int`).join(", ")}) {}`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `fun g${String(at)}() {${LF}${"    f(1)\n".repeat(Math.min(100, calls - at * 100))}}`).join(LF);
  return [{ path: "src/main/kotlin/p/F.kt", content: `package p${LF}${functions}${LF}` }, { path: "src/main/kotlin/p/A.kt", content: `package p${LF}${body}${LF}` }];
}

/**
 * Kotlin: an `internal` function `f()` whose module the layout of the paths does not tell, `others` methods named `f` that take two arguments (no other declaration can bind the call),
 * and `calls` calls `f()` (each one asks whether another declaration of the name could bind it).
 */
export function kotlinInternalAlternatives(others: number, calls: number): ShapeFile[] {
  const classes = Array.from({ length: others }, (_unused, at) => `class C${String(at)} {${LF}    fun f(a: Int, b: Int) {}${LF}}`).join(LF);
  const body = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `fun g${String(at)}() {${LF}${"    f()\n".repeat(Math.min(100, calls - at * 100))}}`).join(LF);
  return [
    { path: "lib/Lib.kt", content: `package p${LF}internal fun f() {}${LF}` },
    { path: "lib/Many.kt", content: `package p${LF}${classes}${LF}` },
    { path: "app/Use.kt", content: `package p${LF}${body}${LF}` },
  ];
}

/** PHP: a class with `tests` test methods that extends `TestCase` (a class outside the request) through a chain of `depth` classes of the request. */
export function phpTestMethods(depth: number, tests: number): ShapeFile[] {
  const chain = Array.from({ length: depth }, (_unused, at) => `class B${String(at)} extends ${at === 0 ? "\\PHPUnit\\Framework\\TestCase" : `B${String(at - 1)}`} {${at === 0 ? " public function helper() {}" : ""} }`).join(LF);
  const methods = Array.from({ length: tests }, (_unused, at) => `  public function testCase${String(at)}() { $this->helper(); }`).join(LF);
  return [{ path: "tests/ChainTest.php", content: `<?php${LF}${chain}${LF}class ChainTest extends B${String(depth - 1)} {${LF}${methods}${LF}}${LF}` }];
}

/**
 * Java: `imports` imports on demand of static members (`import static q.C<i>.*;`) of classes that declare a static method, a class `K` with a static method `f`, a field named `K` declared
 * somewhere else in the request (it obscures the type, JLS 6.4.2), and `calls` calls `K.f()`: each call asks whether a static import on demand brings in a field `K`.
 */
export function javaStaticWildcardFieldCalls(imports: number, calls: number): ShapeFile[] {
  const classes = Array.from({ length: imports }, (_unused, at) => ({ path: `q/C${String(at)}.java`, content: `package q;${LF}public class C${String(at)} { public static void m() {} }${LF}` }));
  const head = Array.from({ length: imports }, (_unused, at) => `import static q.C${String(at)}.*;`).join(LF);
  const methods = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `  void g${String(at)}() { ${"K.f(); ".repeat(Math.min(100, calls - at * 100))}}`).join(LF);
  return [
    ...classes,
    { path: "p/K.java", content: `package p;${LF}class K { static void f() {} }${LF}class Holder { int K; }${LF}` },
    { path: "p/A.java", content: `package p;${LF}${head}${LF}class A {${LF}${methods}${LF}}${LF}` },
  ];
}

/**
 * PHP: `types` interfaces that each extend up to 100 of the next ones (a graph that is large and has no cycle), a class `A` with a non-static method `inst`, a class `S` that implements the
 * first interface, and `calls` calls `A::inst()` from the methods of `S` (each asks whether the `$this` of the code is an instance of `A`).
 */
export function phpStaticInstanceCalls(types: number, calls: number): ShapeFile[] {
  const rows = ["<?php"];
  for (let at = 0; at < types; at += 1) {
    const bases = Array.from({ length: Math.min(100, types - at - 1) }, (_unused, inner) => `I${String(at + inner + 1)}`);
    rows.push(`interface I${String(at)}${bases.length === 0 ? "" : ` extends ${bases.join(", ")}`} {}`);
  }
  rows.push("class A { public function inst() {} }", "class S implements I0 {");
  const perMethod = 50;
  for (let at = 0; at < Math.ceil(calls / perMethod); at += 1) rows.push(`  public function g${String(at)}() { ${"A::inst(); ".repeat(Math.min(perMethod, calls - at * perMethod))}}`);
  rows.push("}");
  return [{ path: "src/a.php", content: `${rows.join(LF)}${LF}` }];
}

/**
 * PHP: a class `S` that uses `wide` traits of `deep` empty traits each (a graph of `wide` x `deep` types), the last of them uses a trait `Last` that declares a method `target`, and `calls` calls
 * `$this->target()` from `S`: each call finds its method at the last level of the graph, so a walk of the levels from `S` to the declaring one reads the whole graph.
 */
export function phpDeepMemberCalls(wide: number, deep: number, calls: number, perMethod = 100): ShapeFile[] {
  const last = `U${String(wide - 1)}_${String(deep - 1)}`;
  const rows = ["<?php", ...phpEmptyTraitGraph(wide, deep).map((row) => (row === `trait ${last} {}` ? `trait ${last} { use Last; }` : row))];
  rows.push("trait Last { public function target() {} }");
  const methods = Array.from({ length: Math.ceil(calls / perMethod) }, (_unused, at) => `  public function g${String(at)}() { ${"$this->target(); ".repeat(Math.min(perMethod, calls - at * perMethod))}}`);
  rows.push(`class S { use ${Array.from({ length: wide }, (_unused, at) => `T${String(at)}`).join(", ")};`, ...methods, "}");
  return [{ path: "src/a.php", content: `${rows.join(LF)}${LF}` }];
}

/** Java: `imports` imports on demand of the static members of classes that declare a static method `m`, and `calls` unqualified calls `f()` of a method that is declared in the last one. */
export function javaStaticOnDemandCalls(imports: number, calls: number): ShapeFile[] {
  const classes = Array.from({ length: imports }, (_unused, at) => ({ path: `q/C${String(at)}.java`, content: `package q;${LF}public class C${String(at)} { public static void m() {}${at === imports - 1 ? " public static void f() {}" : ""} }${LF}` }));
  const head = Array.from({ length: imports }, (_unused, at) => `import static q.C${String(at)}.*;`).join(LF);
  const methods = Array.from({ length: Math.ceil(calls / 100) }, (_unused, at) => `  void g${String(at)}() { ${"f(); ".repeat(Math.min(100, calls - at * 100))}}`).join(LF);
  return [...classes, { path: "p/A.java", content: `package p;${LF}${head}${LF}class A {${LF}${methods}${LF}}${LF}` }];
}
