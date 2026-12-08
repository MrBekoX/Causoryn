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
