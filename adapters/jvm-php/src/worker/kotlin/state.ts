/**
 * What the Kotlin walk collects. The walk is one pass over the syntax tree; everything that needs
 * the whole file (property types declared after their use, companion members, constructor versus
 * function calls) is settled when the walk is over, from the records kept here.
 *
 * Every frame stores the context it inherits (who owns the calls, the enclosing type, the suite path,
 * the route prefix) when it is opened, so reading the context costs the same at any nesting depth and
 * a call site keeps one frame reference instead of a copy of the scope chain.
 */
import { CyclomaticCounter } from "../common/complexity.js";
import type {
  AccessLevel,
  CallReceiver,
  CallSite,
  HeritageDecl,
  ImportDecl,
  ExtensionPropertyDecl,
  PropertyDecl,
  RouteCall,
  RouteDecl,
  SourceFile,
  SymbolDecl,
  TestDecl,
  TypeVariableDecl,
} from "../types.js";
import { KOTLIN_DECISIONS } from "./complexity.js";

/** Variables of one scope by name; `undefined` is a variable without a class type (or with two types). */
export type Vars = Map<string, string | undefined>;

/** A symbol under construction: its cyclomatic value is read from the counter when the walk ends. */
export interface SymbolDraft {
  readonly decl: SymbolDecl;
  /** Counter body of the symbol; absent for a member without a body. */
  readonly body: string | undefined;
}

/** A class-like declaration being walked. */
export interface TypeScope {
  readonly qualified: string;
  readonly name: string;
  readonly keyword: "class" | "interface" | "object" | "companion";
  readonly span: { readonly startLine: number; readonly endLine: number };
  /** Fields and constructor parameters by name. */
  readonly fields: Vars;
  /** Primary-constructor parameters without `val` or `var`: names visible in the initializers of the class only. */
  readonly plainParameters: ReadonlySet<string>;
  /** The type this one is declared in. */
  readonly outer: TypeScope | undefined;
  /** True for a type declared at the top level of its file (not nested in a type and not inside a function). */
  readonly topLevel: boolean;
  /** Supertypes as written (generic arguments removed). */
  readonly superNames: readonly string[];
  /** True for an `abstract` or `sealed` class. */
  readonly abstract: boolean;
  /** Whether JUnit 5 can discover test classes in this type and the types around it: `no` for a private nested class or an `inner` class without `@Nested`, `maybe` when that is not proven. */
  readonly junitShape: "yes" | "maybe" | "no";
  /** Whether an engine other than JUnit 5 (TestNG, JUnit 4) may run the tests of this class when `junitShape` is `no`: `no` for a private nested class, and for an `inner` class that one holds. */
  readonly otherEngines: "maybe" | "no";
  /**
   * True when TestNG does not reach this class, which JUnit 5 and JUnit 4 do: TestNG starts from the top-level classes that are not abstract, sealed or an interface, and reaches a member class only
   * through a class it runs, which lists the member classes that are public in the bytecode (`Class.getClasses`). So a member class that is `private` or `protected`, or that has such a class around it, or an
   * abstract class, a sealed class or an interface at the top level, is not reached. A private class at the top level is not a member class.
   */
  readonly outsideTestng: boolean;
  /** True when the type or a type around it is an `inner` class that only `@Nested` lets JUnit 5 discover: no other engine runs it (`kotlin.test.Test` may be on one). */
  readonly junitNested: boolean;
  /** True when the class has secondary constructors but no primary one. */
  readonly secondaryOnly: boolean;
  /** The names of the type parameters of the type: in scope in its body, where they shadow a classifier of the same name. */
  readonly typeParameters: ReadonlySet<string>;
  /** Qualified name of the constructor symbol (types with the `class` keyword). */
  readonly ctorName: string;
  ctor: SymbolDraft | undefined;
}

/** Route registration context of a Ktor block. */
export interface RouteScope {
  readonly prefix: string;
  /** HTTP verb set by an enclosing `method(HttpMethod.X)` or `route(path, HttpMethod.X)` selector. */
  readonly method?: string;
  /** True inside a `route` block that was skipped: nothing below it can be given a path. */
  readonly blocked: boolean;
  readonly classification: "verified" | "heuristic";
  /** The name of the `Route` extension function the block is in: its routes and calls are relative to the place the function is called from. */
  readonly via?: string;
  /** Visibility of the `Route` extension function (`via`), when not public. */
  readonly viaAccess?: AccessLevel;
}

export type FrameKind = "type" | "member" | "scope" | "anonymous" | "suppressed" | "suite" | "test";

/** Who owns the calls made in a frame. */
type Owner =
  | { readonly kind: "none" }
  | { readonly kind: "symbol"; readonly name: string }
  /** Class-level code: the (possibly implicit) constructor of the type. */
  | { readonly kind: "type"; readonly type: TypeScope };

const NO_OWNER: Owner = { kind: "none" };
/** Most warnings kept for one file (the response keeps fewer). */
const MAX_WARNINGS = 256;

/** One level of the lexical context: a type, a body, a lambda, a test builder. */
export interface Frame {
  readonly parent: Frame | undefined;
  /** Walk depth of the node that opened the frame. */
  readonly depth: number;
  readonly kind: FrameKind;
  /** Variables declared in this frame (created on the first declaration); a type frame holds its fields. */
  vars: Vars | undefined;
  /** Names of the local functions declared in this frame (created on the first declaration). */
  locals: Set<string> | undefined;
  /** Names of the local extension functions declared in this frame: a call with an explicit receiver may reach one (created on the first declaration). */
  extensionLocals: Set<string> | undefined;
  /** The type of a `type` frame. */
  readonly type: TypeScope | undefined;
  readonly owner: Owner;
  /** The nearest enclosing type, this frame's own type included. */
  readonly enclosingType: TypeScope | undefined;
  /** Suite path of the nearest Kotest suite or test; `undefined` outside a spec body. */
  readonly suite: readonly string[] | undefined;
  readonly route: RouteScope | undefined;
  /** True when the frame entered a body of the complexity counter. */
  readonly bodyOwned: boolean;
  /** True when the frame is the body of an extension function: its receiver is an implicit receiver of the code declared inside. */
  readonly extension: boolean;
  /** True for the body of a local extension function: its receiver binds names before the enclosing type, and it is not a graph node. */
  readonly hidden: boolean;
  /** The type parameters of the function whose body this frame is (a member or a local function); they are in scope in the local classes the body declares. */
  readonly typeVariables: readonly TypeVariableDecl[] | undefined;
}

/** What `push` needs to open a frame. */
export interface FrameSpec {
  readonly depth: number;
  readonly kind: FrameKind;
  readonly vars?: Vars;
  readonly type?: TypeScope;
  /** Qualified name of the symbol that owns the calls of this frame (`member` and `test`). */
  readonly caller?: string;
  readonly suite?: readonly string[];
  /** True for the body of a disabled container: it registers no builders. */
  readonly closed?: boolean;
  readonly route?: RouteScope;
  /** Complexity counter body this frame enters. */
  readonly body?: string;
  /** True for the frame of an extension function. */
  readonly extension?: boolean;
  /** True for the frame of a local extension function. */
  readonly hidden?: boolean;
  /** The type parameters of the function of the frame. */
  readonly typeVariables?: readonly TypeVariableDecl[];
}

/** What stands in front of a call, before variables and fields are looked up. */
export type RawReceiver =
  | { readonly kind: "ready"; readonly receiver: CallReceiver }
  /** A plain name: a variable, a field, or a type. */
  | { readonly kind: "variable"; readonly name: string }
  /** `this.name`. */
  | { readonly kind: "thisField"; readonly name: string }
  /** `root.a.b`: a qualified type name, unless `root` is a variable. */
  | { readonly kind: "qualified"; readonly root: string; readonly text: string };

/** A call whose receiver is settled when the whole file is known. */
export interface PendingCall {
  readonly site: Omit<CallSite, "receiver">;
  readonly raw: RawReceiver;
  /** The innermost frame at the call; variables are looked up along its parents. */
  readonly frame: Frame | undefined;
  /** The innermost enclosing type at the call. */
  readonly type: TypeScope | undefined;
}

/** A lambda that becomes a frame when the walk reaches it. */
export interface PendingLambda {
  readonly kind: "suite" | "test" | "route";
  readonly caller?: string;
  readonly suite?: readonly string[];
  /** True for the body of a disabled container: it registers no builders. */
  readonly closed?: boolean;
  readonly route?: RouteScope;
  /** Complexity counter body of a test lambda. */
  readonly body?: string;
}

/** Records a variable; two different types for one name make the name untyped. */
export function declareVar(vars: Vars, name: string, typeName: string | undefined): void {
  if (vars.has(name) && vars.get(name) !== typeName) vars.set(name, undefined);
  else vars.set(name, typeName);
}

/** The state of one file's walk. */
export class KotlinState {
  namespace = "";
  readonly symbols: SymbolDraft[] = [];
  /** The classes that hold a `kotlin.test` method which JUnit 4 rejects (`capClassesJunit4Rejects`). */
  readonly junit4Rejects = new Set<string>();
  readonly imports: ImportDecl[] = [];
  readonly heritage: HeritageDecl[] = [];
  readonly calls: PendingCall[] = [];
  /** The properties of the types of the file (a call may reach one through `invoke`). */
  readonly properties: PropertyDecl[] = [];
  /** The extension properties of the file (a call may reach one through `invoke` on its receiver). */
  readonly extensionProperties: ExtensionPropertyDecl[] = [];
  readonly tests: TestDecl[] = [];
  readonly routes: RouteDecl[] = [];
  /** The calls in routing blocks that may call a `Route` extension function. */
  readonly routeCalls: RouteCall[] = [];
  readonly warnings: string[] = [];
  /** True when a bound dropped data a proof may rest on (see `OutlineFile.cut`). */
  cut = false;
  /** The names of declarations that were not read completely (see `OutlineFile.unreadNames`). */
  readonly unreadNames = new Set<string>();
  /** Simple names of the declarations whose header the parser could not read (see `common/damaged-headers.ts`). */
  readonly damagedNames = new Set<string>();
  /** The qualified names of the types whose own declaration was not read completely, so their members may be more than the ones read (`membersCut`). */
  readonly openTypes = new Set<string>();
  /** True when an import or the package header of the file could not be read: a name the file writes may be bound by it (see `OutlineFile.unreadableImport`). */
  unreadableImport = false;
  readonly references = new Set<string>();
  /** Names declared at the top level that have no symbol of their own (properties, constants, type aliases). */
  readonly topLevelNames = new Set<string>();
  readonly topLevelProperties = new Set<string>();
  /** Names of the top-level type aliases: classifiers of the package that have no symbol of their own. */
  readonly typeAliases = new Set<string>();
  /** Names of the type aliases declared inside a type or a body: classifiers of that scope that have no symbol of their own. */
  readonly nestedTypeAliases = new Set<string>();
  /** Targets of `typealias Name = Target` declarations whose RHS is a class/interface type. */
  readonly typeAliasTargets: { readonly name: string; readonly target: string; readonly owner?: string }[] = [];
  readonly counter = new CyclomaticCounter(KOTLIN_DECISIONS);
  /** Local types seen per holder and name (see `localTypeName`). */
  readonly localCounts = new Map<string, number>();
  readonly frames: Frame[] = [];
  /** Walk depths of the `ERROR` nodes the walk is inside: what the parser could not read (declarations there may be missing or misplaced). */
  readonly damaged: number[] = [];
  /** Walk depths of the declarations that a `context(...)` call expression precedes: their context receivers are not read. */
  readonly contextual: number[] = [];
  /** Walk depths of the extension properties the walk is inside: their accessors have the extension receiver as an implicit receiver. */
  readonly receiverProperties: number[] = [];
  /** The type parameters of the generic property declarations the walk is inside, by walk depth: they are in scope in its accessors (Kotlin specification, Declarations, Property declaration). */
  readonly propertyVariables = new Map<number, readonly TypeVariableDecl[]>();
  /** The depth of a `context(...)` call expression whose next sibling may be the declaration it belongs to. */
  contextDepth: number | undefined;
  /** Node type at each depth of the walk (the parent of a node is `kinds[depth - 1]`). */
  readonly kinds: string[] = [];
  /** End offset of the node at each depth of the walk: where the block that holds a local declaration ends. */
  readonly ends: number[] = [];
  /** Lambdas that open a frame, by the start offset of the `lambda_literal`. */
  readonly pendingLambdas = new Map<number, PendingLambda>();
  /** Inner `call_expression`s that a trailing lambda belongs to, by `start:end`, with the lambda count. */
  readonly trailing = new Map<string, number>();
  /** Inner calls that are the head of a recognized builder (test or route): no call site for them. */
  readonly consumed = new Set<string>();
  /** Companion name by the qualified name of its outer type. */
  readonly companions = new Map<string, string>();
  /** Supertypes of the top-level types of this file by simple name, read before the walk; `null` when two of them share the name. */
  readonly typeSupers = new Map<string, readonly string[] | null>();
  /** Whether a top-level type of this file reaches a Kotest spec style, by simple name: the answers `maySpec` has settled. */
  readonly specReach = new Map<string, "yes" | "maybe" | "no">();
  /** For every type whose answer is `no`: a bound of the number of types of the file its supertypes reach (itself included). */
  readonly specSize = new Map<string, number>();

  constructor(readonly file: SourceFile) {}

  get top(): Frame | undefined {
    return this.frames[this.frames.length - 1];
  }

  /** Adds a warning unless the file already produced a very large number of them. */
  warn(text: string): void {
    if (this.warnings.length < MAX_WARNINGS && !this.warnings.includes(text)) this.warnings.push(text);
  }

  /** The innermost type scope. */
  get currentType(): TypeScope | undefined {
    return this.top?.enclosingType;
  }

  /** The suite path of the spec body the walk is in, or `undefined` outside one. */
  get suite(): readonly string[] | undefined {
    return this.top?.suite;
  }

  /** The Ktor route scope in force. */
  routeScope(): RouteScope | undefined {
    return this.top?.route;
  }

  /**
   * The symbol that owns calls made here: the innermost function, constructor or test; the
   * constructor of the enclosing class for class-level code; nothing inside accessors.
   */
  caller(): string | undefined {
    const owner = this.top?.owner ?? NO_OWNER;
    if (owner.kind === "symbol") return owner.name;
    return owner.kind === "type" ? this.ensureConstructor(owner.type) : undefined;
  }

  /** Creates the implicit constructor of a class when class-level code needs an owner for its calls. */
  private ensureConstructor(type: TypeScope): string | undefined {
    if (type.ctor !== undefined) return type.ctorName;
    if (type.keyword !== "class" || type.secondaryOnly) return undefined;
    type.ctor = {
      decl: {
        kind: "Method",
        qualifiedName: type.ctorName,
        name: type.name,
        parent: type.qualified,
        span: type.span,
        isConstructor: true,
      },
      body: type.ctorName,
    };
    this.symbols.push(type.ctor);
    return type.ctorName;
  }

  /** Opens a frame; a frame with a complexity body enters it. */
  push(spec: FrameSpec): void {
    const parent = this.top;
    const stops = spec.kind === "member" || spec.kind === "type" || spec.kind === "suppressed";
    let owner: Owner = parent?.owner ?? NO_OWNER;
    if (spec.kind === "suppressed") owner = NO_OWNER;
    else if ((spec.kind === "member" || spec.kind === "test") && spec.caller !== undefined) owner = { kind: "symbol", name: spec.caller };
    else if (spec.kind === "type" && spec.type !== undefined) owner = { kind: "type", type: spec.type };
    const suite = spec.closed === true ? undefined : spec.kind === "suite" || spec.kind === "test" ? (spec.suite ?? []) : stops ? undefined : parent?.suite;
    if (spec.body !== undefined) this.counter.enter(spec.body);
    this.frames.push({
      parent,
      depth: spec.depth,
      kind: spec.kind,
      vars: spec.vars,
      locals: undefined,
      extensionLocals: undefined,
      type: spec.type,
      owner,
      enclosingType: spec.kind === "type" ? spec.type : parent?.enclosingType,
      suite,
      route: spec.route ?? (stops ? undefined : parent?.route),
      bodyOwned: spec.body !== undefined,
      extension: spec.extension === true || (parent?.extension === true && spec.kind !== "type"),
      hidden: spec.hidden === true,
      typeVariables: spec.typeVariables,
    });
  }

  /** Closes the frames that were opened at `depth`. */
  popAt(depth: number): void {
    for (;;) {
      const frame = this.frames[this.frames.length - 1];
      if (frame === undefined || frame.depth !== depth) return;
      this.frames.pop();
      if (frame.bodyOwned) this.counter.exit();
    }
  }

  /** Closes every open frame (a walk cut by a budget leaves some open), keeping the counted bodies. */
  closeAll(): void {
    for (let frame = this.frames.pop(); frame !== undefined; frame = this.frames.pop()) {
      if (frame.bodyOwned) this.counter.exit();
    }
  }

  /** Remembers a local function in the innermost frame. */
  declareLocal(name: string, extension = false): void {
    const frame = this.top;
    if (frame === undefined) return;
    frame.locals ??= new Set();
    frame.locals.add(name);
    if (!extension) return;
    frame.extensionLocals ??= new Set();
    frame.extensionLocals.add(name);
  }

  /** Declares a variable in the innermost frame. */
  declare(name: string, typeName: string | undefined): void {
    const frame = this.top;
    if (frame === undefined) return;
    frame.vars ??= new Map();
    declareVar(frame.vars, name, typeName);
  }
}
