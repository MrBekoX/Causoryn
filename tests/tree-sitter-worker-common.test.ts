/**
 * The language-neutral fact machinery of the tree-sitter worker, driven by hand-built outlines so
 * no grammar or language support is needed: call ladder, imports, heritage, tests, routes,
 * complexity counting, and the response builder with its budgets.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { boundOutline } from "../adapters/jvm-php/src/worker/analyze.js";
import { assembleFacts, settingsOf, type ResolverSettings } from "../adapters/jvm-php/src/worker/assemble.js";
import { CyclomaticCounter } from "../adapters/jvm-php/src/worker/common/complexity.js";
import { ResponseBuilder } from "../adapters/jvm-php/src/worker/facts.js";
import { MAX_CYCLOMATIC } from "../adapters/jvm-php/src/worker/limits.js";
import type {
  CallSite,
  HeritageDecl,
  ImportDecl,
  OutlineFile,
  RouteDecl,
  SymbolDecl,
  TestDecl,
} from "../adapters/jvm-php/src/worker/types.js";
import { parseOnlyLanguage } from "./helpers/parse-only-language.js";

const JAVA: ResolverSettings = { separator: ".", globalFunctionFallback: false };
const PHP: ResolverSettings = { separator: "\\", globalFunctionFallback: true };

function sha(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function simpleName(qualifiedName: string): string {
  const lastDot = qualifiedName.lastIndexOf(".");
  const lastSlash = qualifiedName.lastIndexOf("\\");
  return qualifiedName.slice(Math.max(lastDot, lastSlash) + 1);
}

function symbol(
  kind: SymbolDecl["kind"],
  qualifiedName: string,
  extra: Partial<SymbolDecl> = {},
): SymbolDecl {
  return { kind, qualifiedName, name: simpleName(qualifiedName), span: { startLine: 1, endLine: 5 }, ...extra };
}

function outline(path: string, namespace: string, parts: Partial<OutlineFile> = {}): OutlineFile {
  return {
    path,
    language: "java",
    hash: sha(path),
    namespace,
    symbols: [],
    imports: [],
    heritage: [],
    callSites: [],
    tests: [],
    routes: [],
    referencedNames: [],
    warnings: [],
    ...parts,
  };
}

function call(caller: string, name: string, extra: Partial<CallSite> = {}): CallSite {
  return {
    caller,
    form: "call",
    name,
    receiver: { kind: "none" },
    arity: 0,
    text: name,
    line: 3,
    endLine: 3,
    ...extra,
  };
}

function importOf(form: ImportDecl["form"], target: string, extra: Partial<ImportDecl> = {}): ImportDecl {
  return { form, target, line: 1, ...extra };
}

function heritage(owner: string, edge: HeritageDecl["edge"], target: string, extra: Partial<HeritageDecl> = {}): HeritageDecl {
  return { owner, edge, target, line: 2, ...extra };
}

interface Built {
  readonly response: ReturnType<ResponseBuilder["build"]>;
  readonly edges: readonly string[];
  readonly warnings: readonly string[];
}

function newBuilder(options: { maxResponseBytes?: number; language?: "java" | "php" } = {}): ResponseBuilder {
  return new ResponseBuilder({
    language: options.language ?? "java",
    analyzerId: "java-worker",
    analyzerVersion: "0.1.0",
    routeDetection: "test-routes",
    unsupportedConstructs: ["reflection"],
    ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
  });
}

function describeEdge(edge: {
  kind: string;
  from: { kind: string; qualifiedName: string };
  to: { kind: string; qualifiedName: string };
  resolution: string;
}): string {
  return `${edge.kind} ${edge.from.kind}:${edge.from.qualifiedName} -> ${edge.to.kind}:${edge.to.qualifiedName} [${edge.resolution}]`;
}

function run(outlines: readonly OutlineFile[], settings: ResolverSettings = JAVA, maxResponseBytes?: number): Built {
  const builder = newBuilder({
    ...(settings === PHP ? { language: "php" as const } : {}),
    ...(maxResponseBytes === undefined ? {} : { maxResponseBytes }),
  });
  assembleFacts(outlines, settings, builder);
  const response = builder.build("t", undefined);
  return { response, edges: response.edges.map(describeEdge), warnings: response.warnings };
}

// ---------------------------------------------------------------------------------------------
// Shared workspace of the call ladder tests
// ---------------------------------------------------------------------------------------------

function shopWorkspace(extraCalls: readonly CallSite[] = [], extraImports: readonly ImportDecl[] = []): OutlineFile[] {
  const order = outline("com/shop/Order.java", "com.shop", {
    symbols: [
      symbol("Class", "com.shop.Order"),
      symbol("Method", "com.shop.Order.Order", { parent: "com.shop.Order", isConstructor: true, arity: 0 }),
      symbol("Method", "com.shop.Order.total", { parent: "com.shop.Order", arity: 0, cyclomatic: 3 }),
      symbol("Method", "com.shop.Order.add", { parent: "com.shop.Order", arity: 1 }),
    ],
  });
  const base = outline("com/shop/BaseService.java", "com.shop", {
    symbols: [
      symbol("Class", "com.shop.BaseService"),
      symbol("Method", "com.shop.BaseService.audit", { parent: "com.shop.BaseService", arity: 0 }),
    ],
  });
  const auditable = outline("com/shop/Auditable.java", "com.shop", { symbols: [symbol("Interface", "com.shop.Auditable")] });
  const strings = outline("com/shop/util/Strings.java", "com.shop.util", {
    symbols: [
      symbol("Class", "com.shop.util.Strings"),
      symbol("Method", "com.shop.util.Strings.trim", { parent: "com.shop.util.Strings", arity: 1, isStatic: true }),
    ],
  });
  const service = outline("com/shop/OrderService.java", "com.shop", {
    symbols: [
      symbol("Class", "com.shop.OrderService"),
      symbol("Method", "com.shop.OrderService.place", { parent: "com.shop.OrderService", arity: 1 }),
      symbol("Method", "com.shop.OrderService.validate", { parent: "com.shop.OrderService", arity: 1 }),
    ],
    heritage: [
      heritage("com.shop.OrderService", "INHERITS", "BaseService"),
      heritage("com.shop.OrderService", "IMPLEMENTS", "Auditable"),
    ],
    imports: [
      importOf("type", "com.money.Money"),
      importOf("static", "com.util.Helpers", { member: "help" }),
      importOf("static", "com.shop.util.Strings", { member: "trim" }),
      ...extraImports,
    ],
    callSites: [...extraCalls],
  });
  return [order, base, auditable, strings, service];
}

const PLACE = "com.shop.OrderService.place";

describe("call resolution ladder", () => {
  it("resolves an unqualified call to a member of the enclosing class as verified", () => {
    const built = run(shopWorkspace([call(PLACE, "validate", { arity: 1 })]));
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.OrderService.validate [verified]");
  });

  it("resolves an unqualified call through an in-set superclass as verified", () => {
    const built = run(shopWorkspace([call(PLACE, "audit")]));
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.BaseService.audit [verified]");
  });

  it("resolves this.m() and super.m() through the class chain", () => {
    const built = run(
      shopWorkspace([
        call(PLACE, "validate", { arity: 1, receiver: { kind: "self" } }),
        call(PLACE, "audit", { receiver: { kind: "super" } }),
      ]),
    );
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.OrderService.validate [verified]");
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.BaseService.audit [verified]");
  });

  it("super.m() skips the class itself", () => {
    const built = run(shopWorkspace([call(PLACE, "validate", { arity: 1, receiver: { kind: "super" } })]));
    expect(built.edges.filter((edge) => edge.startsWith("CALLS"))).toEqual([
      "CALLS Method:com.shop.OrderService.place -> UnknownExternal:validate [unresolved]",
    ]);
  });

  it("resolves a typed receiver as heuristic with the candidate attached", () => {
    const built = run(
      shopWorkspace([call(PLACE, "total", { receiver: { kind: "typed", typeName: "Order" }, text: "order.total" })]),
    );
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.Order.total [heuristic]");
    const edge = built.response.edges.find((item) => item.kind === "CALLS" && item.to.qualifiedName === "com.shop.Order.total");
    expect(edge?.ambiguity?.candidates).toEqual(["com.shop.Order.total"]);
  });

  it("resolves TypeName.m() to a member of an in-set type as verified", () => {
    const built = run(
      shopWorkspace([call(PLACE, "trim", { arity: 1, receiver: { kind: "type", typeName: "com.shop.util.Strings" } })]),
    );
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.util.Strings.trim [verified]");
  });

  it("filters candidates by argument count and never invents a target on a mismatch", () => {
    const built = run(
      shopWorkspace([call(PLACE, "add", { arity: 2, receiver: { kind: "typed", typeName: "Order" }, text: "order.add" })]),
    );
    expect(built.edges.filter((edge) => edge.startsWith("CALLS"))).toEqual([
      "CALLS Method:com.shop.OrderService.place -> UnknownExternal:order.add [unresolved]",
    ]);
  });

  it("accepts a varargs method for more arguments and defaults for fewer", () => {
    const outlines = shopWorkspace([
      call(PLACE, "join", { arity: 5, receiver: { kind: "type", typeName: "com.shop.util.Strings" } }),
      call(PLACE, "pad", { arity: 1, receiver: { kind: "type", typeName: "com.shop.util.Strings" } }),
    ]);
    const strings = outlines[3];
    expect(strings).toBeDefined();
    const patched = [
      ...outlines.slice(0, 3),
      {
        ...(strings as OutlineFile),
        symbols: [
          ...(strings as OutlineFile).symbols,
          symbol("Method", "com.shop.util.Strings.join", { parent: "com.shop.util.Strings", arity: 2, variadic: true }),
          symbol("Method", "com.shop.util.Strings.pad", { parent: "com.shop.util.Strings", arity: 3, minArity: 1 }),
        ],
      },
      ...outlines.slice(4),
    ];
    const built = run(patched);
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.util.Strings.join [verified]");
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.util.Strings.pad [verified]");
  });

  it("resolves a static import to an in-set member as verified and to an external one as heuristic", () => {
    const built = run(shopWorkspace([call(PLACE, "trim", { arity: 1 }), call(PLACE, "help")]));
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.util.Strings.trim [verified]");
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> UnknownExternal:com.util.Helpers.help [heuristic]");
  });

  it("names an external imported type with its qualified name (heuristic) and an unknown receiver by its text", () => {
    const built = run(
      shopWorkspace([
        call(PLACE, "of", { receiver: { kind: "type", typeName: "Money" }, text: "Money.of" }),
        call(PLACE, "println", { receiver: { kind: "unknown" }, text: "System.out.println" }),
      ]),
    );
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> UnknownExternal:com.money.Money.of [heuristic]");
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> UnknownExternal:System.out.println [unresolved]");
    const unknown = built.response.nodes.find((node) => node.qualifiedName === "System.out.println");
    expect(unknown?.kind).toBe("UnknownExternal");
    expect(unknown?.relativePath).toBeUndefined();
    expect(unknown?.language).toBe("java");
  });

  it("resolves new T() to the constructor, and to the class when there is no constructor", () => {
    const built = run(
      shopWorkspace([
        call(PLACE, "Order", { form: "construct", text: "new Order" }),
        call(PLACE, "BaseService", { form: "construct", text: "new BaseService" }),
      ]),
    );
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Method:com.shop.Order.Order [verified]");
    expect(built.edges).toContain("CALLS Method:com.shop.OrderService.place -> Class:com.shop.BaseService [verified]");
  });

  it("makes an ambiguous unqualified call heuristic and lists every candidate", () => {
    const outlines = [
      outline("p/A.java", "p", {
        symbols: [symbol("Class", "p.A"), symbol("Method", "p.A.run", { parent: "p.A", arity: 0 })],
        heritage: [heritage("p.A", "IMPLEMENTS", "B"), heritage("p.A", "IMPLEMENTS", "I")],
        callSites: [call("p.A.run", "go")],
      }),
      outline("p/B.java", "p", { symbols: [symbol("Interface", "p.B"), symbol("Method", "p.B.go", { parent: "p.B", arity: 0 })] }),
      outline("p/I.java", "p", { symbols: [symbol("Interface", "p.I"), symbol("Method", "p.I.go", { parent: "p.I", arity: 0 })] }),
    ];
    const built = run(outlines);
    const edges = built.edges.filter((edge) => edge.startsWith("CALLS"));
    expect(edges).toEqual([
      "CALLS Method:p.A.run -> Method:p.B.go [heuristic]",
      "CALLS Method:p.A.run -> Method:p.I.go [heuristic]",
    ]);
    const first = built.response.edges.find((edge) => edge.kind === "CALLS");
    expect(first?.ambiguity?.candidates).toEqual(["p.B.go", "p.I.go"]);
  });

  it("looks in the outer class for a call made inside a nested class", () => {
    const outlines = [
      outline("p/Outer.java", "p", {
        symbols: [
          symbol("Class", "p.Outer"),
          symbol("Method", "p.Outer.helper", { parent: "p.Outer", arity: 0 }),
          symbol("Class", "p.Outer.Inner", { parent: "p.Outer" }),
          symbol("Method", "p.Outer.Inner.run", { parent: "p.Outer.Inner", arity: 0 }),
        ],
        callSites: [call("p.Outer.Inner.run", "helper")],
      }),
    ];
    expect(run(outlines).edges).toContain("CALLS Method:p.Outer.Inner.run -> Method:p.Outer.helper [verified]");
  });

  it("falls back to the global namespace for PHP functions", () => {
    const outlines = [
      outline("src/a.php", "App", {
        language: "php",
        symbols: [symbol("Function", "App\\run", { arity: 0 })],
        callSites: [call("App\\run", "helper"), call("App\\run", "strlen", { arity: 1 })],
      }),
      outline("src/helpers.php", "", { language: "php", symbols: [symbol("Function", "helper", { arity: 0 })] }),
    ];
    const built = run(outlines, PHP);
    expect(built.edges).toContain("CALLS Function:App\\run -> Function:helper [verified]");
    expect(built.edges).toContain("CALLS Function:App\\run -> UnknownExternal:strlen [unresolved]");
  });

  it("keeps one edge per caller, target and resolution and one evidence per call line", () => {
    const built = run(
      shopWorkspace([call(PLACE, "validate", { arity: 1, line: 3, endLine: 3 }), call(PLACE, "validate", { arity: 1, line: 7, endLine: 7 })]),
    );
    const edges = built.response.edges.filter((edge) => edge.kind === "CALLS" && edge.to.qualifiedName === "com.shop.OrderService.validate");
    expect(edges).toHaveLength(1);
    expect(edges[0]?.evidence.map((item) => item.span.startLine)).toEqual([3, 7]);
    expect(edges[0]?.evidence[0]).toMatchObject({
      kind: "ast-span",
      analyzerId: "java-worker",
      analyzerVersion: "0.1.0",
      span: { relativePath: "com/shop/OrderService.java", sourceHash: sha("com/shop/OrderService.java") },
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe("imports", () => {
  function importer(imports: ImportDecl[], referencedNames: string[] = [], extra: Partial<OutlineFile> = {}): OutlineFile[] {
    return [
      ...shopWorkspace(),
      outline("com/app/Main.java", "com.app", { imports, referencedNames, symbols: [symbol("Class", "com.app.Main")], ...extra }),
    ];
  }
  const importsOf = (built: Built): string[] => built.edges.filter((edge) => edge.startsWith("IMPORTS") && edge.includes("com/app/Main.java"));

  it("links an exact import to the declaring file as verified", () => {
    const built = run(importer([importOf("type", "com.shop.Order")]));
    expect(importsOf(built)).toEqual(["IMPORTS File:com/app/Main.java -> File:com/shop/Order.java [verified]"]);
  });

  it("links a static import to the file of its type", () => {
    const built = run(importer([importOf("static", "com.shop.util.Strings", { member: "trim" })]));
    expect(importsOf(built)).toEqual(["IMPORTS File:com/app/Main.java -> File:com/shop/util/Strings.java [verified]"]);
  });

  it("links a wildcard import only to files whose type is referenced by simple name (heuristic)", () => {
    const built = run(importer([importOf("wildcard", "com.shop")], ["OrderService", "Missing"]));
    expect(importsOf(built)).toEqual(["IMPORTS File:com/app/Main.java -> File:com/shop/OrderService.java [heuristic]"]);
    const edge = built.response.edges.find((item) => item.kind === "IMPORTS" && item.to.qualifiedName === "com/shop/OrderService.java");
    expect(edge?.ambiguity?.candidates).toEqual(["OrderService"]);
  });

  it("emits no edge for a wildcard import of an in-set package nothing refers to", () => {
    expect(importsOf(run(importer([importOf("wildcard", "com.shop")], ["unrelated"])))).toEqual([]);
  });

  it("names an import outside the request as heuristic UnknownExternal", () => {
    const built = run(importer([importOf("type", "java.util.List"), importOf("wildcard", "java.io")]));
    expect(importsOf(built)).toEqual([
      "IMPORTS File:com/app/Main.java -> UnknownExternal:java.io.* [heuristic]",
      "IMPORTS File:com/app/Main.java -> UnknownExternal:java.util.List [heuristic]",
    ]);
  });

  it("reports a missing type of an in-set package as unresolved with a warning", () => {
    const built = run(importer([importOf("type", "com.shop.Missing")]));
    expect(importsOf(built)).toEqual(["IMPORTS File:com/app/Main.java -> UnknownExternal:com.shop.Missing [unresolved]"]);
    expect(built.warnings.some((warning) => warning.includes("com.shop.Missing") && warning.includes("com/app/Main.java"))).toBe(true);
  });

  it("evaluates an identical import statement once", () => {
    const built = run(importer([importOf("type", "com.shop.Order", { line: 1 }), importOf("type", "com.shop.Order", { line: 9 })]));
    const edge = built.response.edges.find((item) => item.kind === "IMPORTS" && item.from.qualifiedName === "com/app/Main.java");
    expect(edge?.evidence.map((item) => item.span.startLine)).toEqual([1]);
  });

  it("never links a file to itself", () => {
    const built = run(importer([importOf("type", "com.app.Main")]));
    expect(importsOf(built)).toEqual([]);
  });

  it("resolves PHP use statements, aliases and file includes", () => {
    const outlines = [
      outline("src/Models/User.php", "App\\Models", { language: "php", symbols: [symbol("Class", "App\\Models\\User")] }),
      outline("src/bootstrap.php", "", { language: "php" }),
      outline("src/Http/Controller.php", "App\\Http", {
        language: "php",
        symbols: [symbol("Class", "App\\Http\\Controller")],
        imports: [
          importOf("type", "App\\Models\\User", { alias: "Account" }),
          importOf("file", "src/bootstrap.php"),
          importOf("file", "", { dynamic: true }),
        ],
      }),
    ];
    const built = run(outlines, PHP);
    const edges = built.edges.filter((edge) => edge.startsWith("IMPORTS"));
    expect(edges).toEqual([
      "IMPORTS File:src/Http/Controller.php -> File:src/Models/User.php [verified]",
      "IMPORTS File:src/Http/Controller.php -> File:src/bootstrap.php [verified]",
    ]);
    expect(built.warnings.some((warning) => warning.includes("src/Http/Controller.php") && warning.includes("not a string literal"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

describe("heritage", () => {
  it("links in-set supertypes as verified and external ones as heuristic UnknownExternal", () => {
    const built = run(
      shopWorkspace([], []).map((file) =>
        file.path === "com/shop/OrderService.java"
          ? {
              ...file,
              heritage: [
                ...file.heritage,
                heritage("com.shop.OrderService", "INHERITS", "Thread"),
                heritage("com.shop.OrderService", "IMPLEMENTS", "java.io.Serializable"),
              ],
              imports: [...file.imports, importOf("type", "java.util.Comparator")],
            }
          : file,
      ),
    );
    const edges = built.edges.filter((edge) => edge.startsWith("INHERITS") || edge.startsWith("IMPLEMENTS"));
    expect(edges).toEqual([
      "IMPLEMENTS Class:com.shop.OrderService -> Interface:com.shop.Auditable [verified]",
      "IMPLEMENTS Class:com.shop.OrderService -> UnknownExternal:java.io.Serializable [heuristic]",
      "INHERITS Class:com.shop.OrderService -> Class:com.shop.BaseService [verified]",
      "INHERITS Class:com.shop.OrderService -> UnknownExternal:Thread [heuristic]",
    ]);
  });

  it("lets AUTO heritage decide by the target kind", () => {
    const outlines = [
      outline("p/K.java", "p", {
        symbols: [symbol("Class", "p.K")],
        heritage: [
          heritage("p.K", "AUTO", "I"),
          heritage("p.K", "AUTO", "Base"),
          heritage("p.K", "IMPLEMENTS", "I2", { heuristic: true }),
        ],
      }),
      outline("p/I.java", "p", { symbols: [symbol("Interface", "p.I"), symbol("Interface", "p.I2")] }),
      outline("p/Base.java", "p", { symbols: [symbol("Class", "p.Base")] }),
    ];
    expect(run(outlines).edges.filter((edge) => /^(INHERITS|IMPLEMENTS)/u.test(edge))).toEqual([
      "IMPLEMENTS Class:p.K -> Interface:p.I [verified]",
      "IMPLEMENTS Class:p.K -> Interface:p.I2 [heuristic]",
      "INHERITS Class:p.K -> Class:p.Base [heuristic]",
    ]);
  });

  it("stops a supertype cycle instead of looping", () => {
    const outlines = [
      outline("p/A.java", "p", {
        symbols: [symbol("Class", "p.A"), symbol("Method", "p.A.run", { parent: "p.A", arity: 0 })],
        heritage: [heritage("p.A", "INHERITS", "B")],
        callSites: [call("p.A.run", "missing")],
      }),
      outline("p/B.java", "p", { symbols: [symbol("Class", "p.B")], heritage: [heritage("p.B", "INHERITS", "A")] }),
    ];
    const built = run(outlines);
    expect(built.edges).toContain("CALLS Method:p.A.run -> UnknownExternal:missing [unresolved]");
  });
});

// ---------------------------------------------------------------------------------------------

describe("tests and TESTS edges", () => {
  function testWorkspace(classification: "verified" | "heuristic", extraTests: TestDecl[] = []): OutlineFile[] {
    const testDecl: TestDecl = {
      qualifiedName: "com.shop.OrderServiceTest.placesOrder",
      name: "placesOrder",
      parent: "com.shop.OrderServiceTest",
      span: { startLine: 4, endLine: 9 },
      framework: "junit5",
      classification,
      replaces: true,
      cyclomatic: 2,
    };
    return [
      ...shopWorkspace(),
      outline("com/shop/OrderServiceTest.java", "com.shop", {
        symbols: [
          symbol("Class", "com.shop.OrderServiceTest"),
          symbol("Method", "com.shop.OrderServiceTest.placesOrder", { parent: "com.shop.OrderServiceTest", arity: 0, cyclomatic: 2 }),
          symbol("Method", "com.shop.OrderServiceTest.otherTest", { parent: "com.shop.OrderServiceTest", arity: 0 }),
        ],
        tests: [
          testDecl,
          { ...testDecl, qualifiedName: "com.shop.OrderServiceTest.otherTest", name: "otherTest" },
          ...extraTests,
        ],
        callSites: [
          call("com.shop.OrderServiceTest.placesOrder", "place", { receiver: { kind: "typed", typeName: "OrderService" }, arity: 1, text: "service.place" }),
          call("com.shop.OrderServiceTest.placesOrder", "validate", { receiver: { kind: "typed", typeName: "OrderService" }, arity: 1, text: "service.validate" }),
          call("com.shop.OrderServiceTest.placesOrder", "assertEquals", { arity: 2 }),
          call("com.shop.OrderServiceTest.placesOrder", "otherTest"),
        ],
      }),
    ];
  }

  it("replaces the method node by a Test node that keeps CONTAINS, span and cyclomatic", () => {
    const built = run(testWorkspace("verified"));
    const nodes = built.response.nodes.filter((node) => node.qualifiedName === "com.shop.OrderServiceTest.placesOrder");
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      kind: "Test",
      relativePath: "com/shop/OrderServiceTest.java",
      span: { startLine: 4, endLine: 9 },
      attributes: { framework: "junit5", cyclomatic: 2 },
    });
    expect(built.edges).toContain("CONTAINS Class:com.shop.OrderServiceTest -> Test:com.shop.OrderServiceTest.placesOrder [verified]");
  });

  it("derives TESTS from the calls of a test to in-set non-test symbols only", () => {
    const built = run(testWorkspace("verified"));
    const tests = built.edges.filter((edge) => edge.startsWith("TESTS"));
    expect(tests).toEqual([
      "TESTS Test:com.shop.OrderServiceTest.placesOrder -> Method:com.shop.OrderService.place [heuristic]",
      "TESTS Test:com.shop.OrderServiceTest.placesOrder -> Method:com.shop.OrderService.validate [heuristic]",
    ]);
    expect(built.edges).toContain("CALLS Test:com.shop.OrderServiceTest.placesOrder -> Test:com.shop.OrderServiceTest.otherTest [verified]");
    const evidence = built.response.edges.find((edge) => edge.kind === "TESTS")?.evidence[0];
    expect(evidence?.rationale.startsWith("TESTS:")).toBe(true);
  });

  it("weakens a verified call of a heuristic test to a heuristic TESTS edge", () => {
    const outlines = testWorkspace("heuristic").map((file) =>
      file.path === "com/shop/OrderServiceTest.java"
        ? { ...file, callSites: [call("com.shop.OrderServiceTest.placesOrder", "validate", { receiver: { kind: "type", typeName: "OrderService" }, arity: 1 })] }
        : file,
    );
    const built = run(outlines);
    expect(built.edges).toContain("TESTS Test:com.shop.OrderServiceTest.placesOrder -> Method:com.shop.OrderService.validate [heuristic]");
  });

  it("adds a new Test node for a test that does not replace a method (suite tests)", () => {
    const suite: TestDecl = {
      qualifiedName: "com.shop.SpecTest.ordering > places an order",
      name: "ordering > places an order",
      parent: "com.shop.SpecTest",
      span: { startLine: 3, endLine: 5 },
      framework: "kotest",
      classification: "verified",
      replaces: false,
      cyclomatic: 1,
    };
    const outlines = [
      ...shopWorkspace(),
      outline("com/shop/SpecTest.kt", "com.shop", {
        symbols: [symbol("Class", "com.shop.SpecTest")],
        tests: [suite],
        callSites: [call(suite.qualifiedName, "validate", { receiver: { kind: "typed", typeName: "OrderService" }, arity: 1 })],
      }),
    ];
    const built = run(outlines);
    expect(built.response.nodes).toContainEqual(
      expect.objectContaining({ kind: "Test", qualifiedName: suite.qualifiedName, attributes: { framework: "kotest", cyclomatic: 1 } }),
    );
    expect(built.edges).toContain(`CONTAINS Class:com.shop.SpecTest -> Test:${suite.qualifiedName} [verified]`);
    expect(built.edges).toContain(`TESTS Test:${suite.qualifiedName} -> Method:com.shop.OrderService.validate [heuristic]`);
  });

  it("accepts a test that requires a base only when the supertypes chain reaches it", () => {
    const required = (owner: string): NonNullable<TestDecl["requiresBase"]> => ({ owner, baseNames: ["PHPUnit\\Framework\\TestCase"] });
    const testOf = (owner: string, name: string): TestDecl => ({
      qualifiedName: `${owner}.${name}`,
      name,
      parent: owner,
      span: { startLine: 2, endLine: 3 },
      framework: "phpunit",
      classification: "verified",
      replaces: true,
      requiresBase: required(owner),
    });
    const outlines = [
      outline("tests/BaseTest.php", "Tests", {
        language: "php",
        symbols: [symbol("Class", "Tests\\BaseTest")],
        imports: [importOf("type", "PHPUnit\\Framework\\TestCase")],
        heritage: [heritage("Tests\\BaseTest", "INHERITS", "TestCase")],
      }),
      outline("tests/ShopTest.php", "Tests", {
        language: "php",
        symbols: [symbol("Class", "Tests\\ShopTest"), symbol("Method", "Tests\\ShopTest.testPlaces", { parent: "Tests\\ShopTest", arity: 0 })],
        heritage: [heritage("Tests\\ShopTest", "INHERITS", "BaseTest")],
        tests: [testOf("Tests\\ShopTest", "testPlaces")],
      }),
      outline("tests/PlainTest.php", "Tests", {
        language: "php",
        symbols: [symbol("Class", "Tests\\PlainTest"), symbol("Method", "Tests\\PlainTest.testNothing", { parent: "Tests\\PlainTest", arity: 0 })],
        tests: [testOf("Tests\\PlainTest", "testNothing")],
      }),
    ];
    const built = run(outlines, PHP);
    const kinds = Object.fromEntries(
      built.response.nodes.filter((node) => node.qualifiedName.includes(".test")).map((node) => [node.qualifiedName, node.kind]),
    );
    expect(kinds).toEqual({ "Tests\\ShopTest.testPlaces": "Test", "Tests\\PlainTest.testNothing": "Method" });
  });
});

// ---------------------------------------------------------------------------------------------

describe("routes", () => {
  const route = (extra: Partial<RouteDecl> = {}): RouteDecl => ({
    verb: "GET",
    path: "/orders/{id}",
    framework: "spring",
    classification: "verified",
    line: 6,
    endLine: 6,
    handler: { kind: "symbol", qualifiedName: "com.shop.OrderController.show" },
    ...extra,
  });
  function controller(routes: RouteDecl[], extra: Partial<OutlineFile> = {}): OutlineFile[] {
    return [
      outline("com/shop/OrderController.java", "com.shop", {
        symbols: [symbol("Class", "com.shop.OrderController"), symbol("Method", "com.shop.OrderController.show", { parent: "com.shop.OrderController", arity: 1 })],
        routes,
        ...extra,
      }),
    ];
  }

  it("creates an Endpoint node and a ROUTES_TO edge to the handler with route-attribute evidence", () => {
    const built = run(controller([route()]));
    expect(built.response.nodes).toContainEqual(
      expect.objectContaining({
        kind: "Endpoint",
        qualifiedName: "GET /orders/{id}",
        relativePath: "com/shop/OrderController.java",
        attributes: { method: "GET", path: "/orders/{id}" },
      }),
    );
    expect(built.edges).toContain("ROUTES_TO Endpoint:GET /orders/{id} -> Method:com.shop.OrderController.show [verified]");
    const edge = built.response.edges.find((item) => item.kind === "ROUTES_TO");
    expect(edge?.evidence[0]?.kind).toBe("route-attribute");
  });

  it("labels the edge by the framework evidence and adds a missing leading slash", () => {
    const built = run(controller([route({ classification: "heuristic", path: "orders" })]));
    expect(built.edges).toContain("ROUTES_TO Endpoint:GET /orders -> Method:com.shop.OrderController.show [heuristic]");
  });

  it("resolves a member handler through the imports of the routes file", () => {
    const outlines = [
      ...controller([]),
      outline("routes/web.php", "", {
        language: "php",
        imports: [importOf("type", "App\\Http\\OrderController")],
        routes: [route({ framework: "laravel", handler: { kind: "member", typeName: "OrderController", member: "show" } })],
      }),
      outline("app/Http/OrderController.php", "App\\Http", {
        language: "php",
        symbols: [symbol("Class", "App\\Http\\OrderController"), symbol("Method", "App\\Http\\OrderController.show", { parent: "App\\Http\\OrderController", arity: 1 })],
      }),
    ];
    const built = run(outlines, PHP);
    expect(built.edges).toContain("ROUTES_TO Endpoint:GET /orders/{id} -> Method:App\\Http\\OrderController.show [verified]");
  });

  it("keeps the Endpoint without ROUTES_TO and warns for inline handlers and unresolved members", () => {
    const outlines = [
      ...controller([
        route({ handler: undefined as never, path: "/closure" }),
        route({ path: "/missing", handler: { kind: "member", typeName: "Nope", member: "go" } }),
      ]),
    ];
    const built = run(outlines);
    expect(built.response.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName)).toEqual(["GET /closure", "GET /missing"]);
    expect(built.edges.filter((edge) => edge.startsWith("ROUTES_TO"))).toEqual([]);
    expect(built.warnings.some((warning) => warning.includes("/closure") && warning.includes("inline"))).toBe(true);
    expect(built.warnings.some((warning) => warning.includes("/missing") && warning.includes("Nope"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------

describe("declarations", () => {
  it("emits File, symbols, CONTAINS and the language on every node", () => {
    const built = run(shopWorkspace());
    const order = built.response.nodes.find((node) => node.qualifiedName === "com.shop.Order");
    expect(order).toMatchObject({ kind: "Class", language: "java", relativePath: "com/shop/Order.java", span: { startLine: 1, endLine: 5 } });
    expect(built.response.nodes.find((node) => node.kind === "File" && node.qualifiedName === "com/shop/Order.java")?.attributes).toEqual({
      sourceHash: sha("com/shop/Order.java"),
    });
    expect(built.edges).toContain("CONTAINS File:com/shop/Order.java -> Class:com.shop.Order [verified]");
    expect(built.edges).toContain("CONTAINS Class:com.shop.Order -> Method:com.shop.Order.total [verified]");
    const total = built.response.nodes.find((node) => node.qualifiedName === "com.shop.Order.total");
    expect(total?.attributes).toEqual({ cyclomatic: 3 });
    const noBody = built.response.nodes.find((node) => node.qualifiedName === "com.shop.Order.add");
    expect(noBody?.attributes).toEqual({});
  });

  it("merges declarations with the same qualified name: widest span, cyclomatic of all bodies", () => {
    const merged = outline("p/A.java", "p", {
      symbols: [
        symbol("Class", "p.A"),
        symbol("Method", "p.A.f", { parent: "p.A", arity: 1, span: { startLine: 3, endLine: 6 }, cyclomatic: 3 }),
        symbol("Method", "p.A.f", { parent: "p.A", arity: 2, span: { startLine: 8, endLine: 12 }, cyclomatic: 2 }),
      ],
    });
    const node = run([merged]).response.nodes.find((item) => item.qualifiedName === "p.A.f");
    expect(node).toMatchObject({ span: { startLine: 3, endLine: 12 }, attributes: { cyclomatic: 4 } });
  });

  it("caps a merged cyclomatic value at the limit", () => {
    const heavy = outline("p/A.java", "p", {
      symbols: [
        symbol("Class", "p.A"),
        symbol("Method", "p.A.f", { parent: "p.A", cyclomatic: MAX_CYCLOMATIC }),
        symbol("Method", "p.A.f", { parent: "p.A", cyclomatic: 50 }),
      ],
    });
    expect(run([heavy]).response.nodes.find((item) => item.qualifiedName === "p.A.f")?.attributes).toEqual({ cyclomatic: MAX_CYCLOMATIC });
  });

  it("prefixes language warnings with the file path", () => {
    const built = run([outline("p/A.java", "p", { warnings: ["the route path is not a literal"] })]);
    expect(built.warnings).toContain("p/A.java: the route path is not a literal");
  });
});

// ---------------------------------------------------------------------------------------------

describe("CyclomaticCounter", () => {
  const table = { if_statement: 1, catch_clause: 1, switch_case: (): number => 2 };

  it("counts 1 plus the decision points of the innermost active body", () => {
    const counter = new CyclomaticCounter(table);
    counter.enter("outer");
    counter.visit("if_statement");
    counter.enter("inner");
    counter.visit("catch_clause");
    counter.visit("switch_case");
    counter.exit();
    counter.visit("if_statement");
    counter.visit("expression_statement");
    counter.exit();
    expect(counter.valueOf("outer")).toBe(3);
    expect(counter.valueOf("inner")).toBe(4);
    expect(counter.valueOf("unknown")).toBeUndefined();
  });

  it("is not confused by node types that are named like Object.prototype members", () => {
    // The Kotlin grammar has an anonymous node with the type "constructor".
    const counter = new CyclomaticCounter(table);
    counter.enter("f");
    for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) counter.visit(type);
    counter.exit();
    expect(counter.valueOf("f")).toBe(1);
  });

  it("ignores decision nodes outside any body", () => {
    const counter = new CyclomaticCounter(table);
    counter.visit("if_statement");
    counter.enter("f");
    counter.exit();
    expect(counter.valueOf("f")).toBe(1);
  });

  it("caps the value at 100000", () => {
    const counter = new CyclomaticCounter(table);
    counter.enter("f");
    for (let index = 0; index < MAX_CYCLOMATIC + 10; index += 1) counter.visit("if_statement");
    counter.exit();
    expect(counter.valueOf("f")).toBe(MAX_CYCLOMATIC);
  });

  it("reports the cap when the work budget of a body is spent", () => {
    const counter = new CyclomaticCounter(table, { maxWorkPerBody: 10 });
    counter.enter("f");
    for (let index = 0; index < 11; index += 1) counter.visit("expression_statement");
    counter.exit();
    expect(counter.valueOf("f")).toBe(MAX_CYCLOMATIC);
  });

  it("adds the values of a body that is entered twice (a node declared twice)", () => {
    const counter = new CyclomaticCounter(table);
    counter.enter("f");
    counter.visit("if_statement");
    counter.exit();
    counter.enter("f");
    counter.visit("if_statement");
    counter.exit();
    expect(counter.valueOf("f")).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------

describe("response builder and budgets", () => {
  it("is independent of the order of the outlines", () => {
    const workspace = shopWorkspace([call(PLACE, "validate", { arity: 1 }), call(PLACE, "audit")]);
    const forward = JSON.stringify(run(workspace).response);
    const backward = JSON.stringify(run([...workspace].reverse()).response);
    expect(backward).toBe(forward);
  });

  it("marks every edge endpoint as an emitted node (no dangling edges)", () => {
    const built = run(shopWorkspace([call(PLACE, "validate", { arity: 1 }), call(PLACE, "println", { receiver: { kind: "unknown" }, text: "System.out.println" })]));
    const keys = new Set(built.response.nodes.map((node) => `${node.kind}|${node.qualifiedName}|${node.relativePath ?? ""}`));
    for (const edge of built.response.edges) {
      expect(keys.has(`${edge.from.kind}|${edge.from.qualifiedName}|${edge.from.relativePath ?? ""}`)).toBe(true);
      expect(keys.has(`${edge.to.kind}|${edge.to.qualifiedName}|${edge.to.relativePath ?? ""}`)).toBe(true);
    }
  });

  it("computes coverageRatio as verified edges over all edges, and 1 when there are none", () => {
    expect(run([outline("p/A.java", "p")]).response.coverageRatio).toBe(1);
    const built = run(shopWorkspace([call(PLACE, "validate", { arity: 1 })]));
    const verified = built.response.edges.filter((edge) => edge.resolution === "verified").length;
    expect(built.response.coverageRatio).toBe(Math.round((verified / built.response.edges.length) * 10_000) / 10_000);
  });

  it("cuts IMPORTS before declarations and CALLS when the byte budget is spent, and says so last", () => {
    const workspace = shopWorkspace([call(PLACE, "validate", { arity: 1 })], [importOf("type", "org.apache.Util")]);
    const full = newBuilder();
    assembleFacts(workspace, JAVA, full);
    const fullResponse = full.build("t", undefined);
    expect(fullResponse.status).toBe("ready");
    const importCount = fullResponse.edges.filter((edge) => edge.kind === "IMPORTS").length;
    expect(importCount).toBeGreaterThan(0);

    // A budget that fits every declaration and call, but not the later import and heritage facts.
    const wanted = fullResponse.edges.filter((edge) => edge.kind === "CONTAINS" || edge.kind === "CALLS").length;
    let budget = 1_000;
    let cut = fullResponse;
    for (; budget < 200_000; budget += 250) {
      const builder = newBuilder({ maxResponseBytes: budget });
      assembleFacts(workspace, JAVA, builder);
      cut = builder.build("t", undefined);
      if (cut.edges.filter((edge) => edge.kind === "CONTAINS" || edge.kind === "CALLS").length === wanted) break;
    }
    expect(cut.status).toBe("partial");
    expect(cut.edges.filter((edge) => edge.kind === "CONTAINS" || edge.kind === "CALLS")).toHaveLength(wanted);
    expect(cut.edges.filter((edge) => edge.kind === "IMPORTS" || edge.kind === "INHERITS" || edge.kind === "IMPLEMENTS").length).toBeLessThan(
      fullResponse.edges.filter((edge) => edge.kind === "IMPORTS" || edge.kind === "INHERITS" || edge.kind === "IMPLEMENTS").length,
    );
    expect(cut.diagnostics.at(-1)).toMatchObject({ relativePath: "", code: "RESPONSE_TRUNCATED", line: 0 });
    const keys = new Set(cut.nodes.map((node) => `${node.kind}|${node.qualifiedName}|${node.relativePath ?? ""}`));
    for (const edge of cut.edges) {
      expect(keys.has(`${edge.from.kind}|${edge.from.qualifiedName}|${edge.from.relativePath ?? ""}`)).toBe(true);
      expect(keys.has(`${edge.to.kind}|${edge.to.qualifiedName}|${edge.to.relativePath ?? ""}`)).toBe(true);
    }
  });

  it("keeps one File node per file even when the byte budget is spent", () => {
    const builder = newBuilder({ maxResponseBytes: 1 });
    assembleFacts(shopWorkspace(), JAVA, builder);
    const response = builder.build("t", undefined);
    expect(response.nodes.filter((node) => node.kind === "File")).toHaveLength(5);
    expect(response.edges).toEqual([]);
    expect(response.status).toBe("partial");
  });

  it("cuts to maxNodes in canonical order, drops edges of removed nodes and reports RESPONSE_TRUNCATED", () => {
    const builder = newBuilder();
    assembleFacts(shopWorkspace([call(PLACE, "validate", { arity: 1 })]), JAVA, builder);
    const response = builder.build("t", 6);
    expect(response.nodes).toHaveLength(6);
    expect(response.status).toBe("partial");
    expect(response.diagnostics.at(-1)?.code).toBe("RESPONSE_TRUNCATED");
    const keys = new Set(response.nodes.map((node) => `${node.kind}|${node.qualifiedName}|${node.relativePath ?? ""}`));
    for (const edge of response.edges) {
      expect(keys.has(`${edge.from.kind}|${edge.from.qualifiedName}|${edge.from.relativePath ?? ""}`)).toBe(true);
      expect(keys.has(`${edge.to.kind}|${edge.to.qualifiedName}|${edge.to.relativePath ?? ""}`)).toBe(true);
    }
  });

  it("carries the worker info, capabilities and unsupported constructs of the language", () => {
    const response = run([outline("p/A.java", "p")]).response;
    expect(response).toMatchObject({
      protocolVersion: "1",
      worker: { analyzerId: "java-worker", analyzerVersion: "0.1.0" },
      capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "test-routes", frameworkLinkers: false },
      unsupportedConstructs: ["reflection"],
    });
    // PHP: a bare call is a function call only, `__construct` is inherited, a call matches by name and names ignore case.
    expect(settingsOf(parseOnlyLanguage("php"))).toEqual({
      language: "php",
      separator: "\\",
      globalFunctionFallback: false,
      bareCallsReachMembers: false,
      inheritedConstructors: true,
      traitsOverrideInherited: true,
      matchByName: true,
      foldNames: true,
    });
    expect(settingsOf(parseOnlyLanguage("java"))).toEqual({
      language: "java",
      separator: ".",
      globalFunctionFallback: false,
      bareCallsReachMembers: true,
      inheritedConstructors: false,
      traitsOverrideInherited: false,
      matchByName: false,
      foldNames: false,
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe("outline bounds", () => {
  const crowded = (calls: number): OutlineFile =>
    outline("p/A.java", "p", {
      symbols: [symbol("Class", "p.A"), symbol("Method", "p.A.run", { parent: "p.A", arity: 0 })],
      imports: [importOf("type", "q.B")],
      callSites: Array.from({ length: calls }, (_, index) => call("p.A.run", `m${index}`)),
      referencedNames: ["B"],
    });

  it("keeps everything when the allowance is large enough and reports the items it used", () => {
    const result = boundOutline(crowded(5), 1_000);
    expect(result.cut).toBe(false);
    expect(result.used).toBe(2 + 1 + 5 + 1);
    expect(result.outline.callSites).toHaveLength(5);
  });

  it("keeps declarations before calls and cuts the calls that do not fit", () => {
    const result = boundOutline(crowded(50), 10);
    expect(result.cut).toBe(true);
    expect(result.outline.symbols).toHaveLength(2);
    expect(result.outline.imports).toHaveLength(1);
    expect(result.outline.callSites.length).toBe(10 - 2 - 1);
    expect(result.outline.callSites[0]?.name).toBe("m0");
    expect(result.used).toBe(10);
  });

  it("bounds the free text of an outline: framework, verb and warnings", () => {
    const hostile = "x".repeat(5_000);
    const result = boundOutline(
      outline("p/A.java", "p", {
        symbols: [symbol("Class", "p.A")],
        tests: [{ qualifiedName: "p.A", name: "A", span: { startLine: 1, endLine: 1 }, framework: hostile, classification: "verified", replaces: true }],
        routes: [{ verb: hostile, path: "/x", framework: hostile, classification: "verified", line: 1, endLine: 1 }],
        warnings: [hostile, "bad‮text"],
      }),
      1_000,
    ).outline;
    expect(result.tests[0]?.framework.length).toBeLessThan(300);
    expect(result.routes[0]?.verb.length).toBeLessThan(300);
    expect(result.routes[0]?.framework.length).toBeLessThan(300);
    expect(result.warnings[0]?.length).toBeLessThan(1_300);
    expect(result.warnings[1]).not.toContain("‮");
  });

  it("bounds names consistently across fields, so lookups still match", () => {
    const long = `p.${"A".repeat(2_000)}`;
    const result = boundOutline(
      outline("p/A.java", "p", { symbols: [symbol("Class", long), symbol("Method", `${long}.run`, { parent: long })], callSites: [call(`${long}.run`, "go")] }),
      1_000,
    ).outline;
    expect(result.symbols[1]?.parent).toBe(result.symbols[0]?.qualifiedName);
    expect(result.callSites[0]?.caller.length).toBeLessThan(600);
    expect(result.symbols[0]?.qualifiedName.length).toBeLessThan(600);
  });
});

// ---------------------------------------------------------------------------------------------

describe("same-name overloads", () => {
  /** One class whose `count` overloads of `go` all call `go` (every call reaches every overload). */
  function overloadFile(count: number): OutlineFile {
    const symbols: SymbolDecl[] = [symbol("Class", "p.A")];
    const callSites: CallSite[] = [];
    for (let index = 0; index < count; index += 1) {
      const qualifiedName = `p.A.go(${String(index).padStart(6, "0")})`;
      symbols.push(symbol("Method", qualifiedName, { parent: "p.A", name: "go", arity: 0 }));
      callSites.push(call(qualifiedName, "go"));
    }
    return outline("p/A.java", "p", { symbols, callSites });
  }

  function timedRun(count: number): { readonly ms: number; readonly built: Built } {
    const outlines = [overloadFile(count)];
    const started = performance.now();
    // No byte budget: the response must not be cut short, or the run would stop early and hide the cost.
    const built = run(outlines, JAVA, 4_000_000_000);
    return { ms: performance.now() - started, built };
  }

  it("lists the first candidates in canonical order and caps the edges of one call", () => {
    const { built } = timedRun(30);
    const calls = built.response.edges.filter((edge) => edge.kind === "CALLS" && edge.from.qualifiedName === "p.A.go(000007)");
    expect(calls.map((edge) => edge.to.qualifiedName)).toEqual(
      Array.from({ length: 8 }, (_, index) => `p.A.go(${String(index).padStart(6, "0")})`),
    );
    expect(calls[0]?.resolution).toBe("heuristic");
    expect(calls[0]?.ambiguity?.candidates).toEqual(calls.map((edge) => edge.to.qualifiedName));
  });

  it("resolves 20,000 self-calling overloads in time that grows linearly with their number", () => {
    timedRun(500); // warm the JIT so the small run is not dominated by compilation
    const small = timedRun(2_000);
    const large = timedRun(20_000);
    // Measured on the development machine: about 0.7 s for 2,000 overloads and 6.5 s for 20,000
    // (ratio 9.5, 180,000 edges). Before the fix the same
    // input took over 160 s. The absolute bound is nine times the measurement, for a slow CI
    // machine, and still fails for any resolver that is quadratic in the overloads.
    expect(large.ms).toBeLessThan(60_000);
    // Ten times the overloads may cost at most thirty times the time (linear is ten, quadratic a hundred).
    expect(large.ms / Math.max(small.ms, 50)).toBeLessThan(30);
    expect(large.built.response.edges.length).toBeGreaterThan(20_000);
  }, 240_000);
});
