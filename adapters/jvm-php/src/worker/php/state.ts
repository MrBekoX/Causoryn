/**
 * The mutable state of one PHP file while its outline is extracted. The walk in `outline.ts` fills
 * it; the other modules of this directory (declarations, calls, imports, heritage, tests, routes)
 * read and extend it. Nothing here refers to the parse tree after the walk ends.
 */
import { CyclomaticCounter } from "../common/complexity.js";
import type { CallSite, HeritageDecl, ImportDecl, RouteDecl, SourceFile, SymbolDecl, TestDecl, TreeNodeLike } from "../types.js";
import { PHP_DECISIONS } from "./complexity.js";
import type { ProviderClassFacts, Registration } from "./route-facts.js";
import type { LoadSite, RouteExtras } from "./route-loads.js";
import type { ConstantDefinition, IncludeSite } from "./route-facts.js";

/** Most call sites of one function that call the same target in the same form; more of them add no information. */
export const MAX_REPEATED_CALLS = 64;

/** Most warnings one file adds; the last one announces the cut. */
export const MAX_FILE_WARNINGS = 100;

/** Work done when the walk leaves the node that registered it. */
export interface LeaveEntry {
  readonly depth: number;
  readonly run: () => void;
}

/** The class-like declaration (or anonymous class) the walk is currently inside. */
export interface ClassFrame {
  readonly qualifiedName: string;
  readonly kind: "class" | "interface" | "trait" | "enum" | "anonymous";
  /** True for a concrete class with an `extends` clause: only such a class can reach a test base. */
  readonly hasBase: boolean;
  /** True for a class with an `extends` clause (abstract or not): its constructor may pass its arguments to the constructor of the parent (see `SymbolDecl.forward`). */
  readonly extendsParent: boolean;
  readonly candidates: TestDecl[];
  /** True for a concrete class with an `extends` clause that may not be declared when the file runs: it is inside a condition, or after a `return`, `throw` or `exit` that may be taken (`tests.ts`). */
  readonly undeclared?: true;
  /** The index in `PhpState.symbols` of a trait, or of a class with an `extends` clause, that is declared after a `return`, `throw` or `exit` of the file that may be taken (`finishClass` marks it when it holds a test). */
  readonly afterExitAt?: number;
  /** True once a method of the type was read that may be a test (`SymbolDecl.testMarker`). */
  testMarked?: true;
  /** For an anonymous class: the supertypes it names (`extends`, `implements`), as written. */
  readonly bases?: readonly string[];
  /** The parent class as written (`extends X`), for the facts of a service provider (`provider-facts.ts`). */
  readonly parentWritten?: string;
}

/** A closure that runs where a routes file runs (`then:` or `using:` of `withRouting`, the closure of `$this->routes(...)`), and where it runs from. */
export interface ClosureRoot {
  readonly container: string;
  /** The rank of the closure among the statements of its container; the line of a statement is added to it. */
  readonly base: readonly number[];
  /** Present for the closure of `$this->routes(...)`: the class and the method that call it. */
  readonly provider?: { readonly class: string; readonly method: string; /** The line of the `routes()` call when it is not a plain statement of its method, or follows code that may leave: the closure may not be set. */ readonly doubtLine?: number };
}


/** What `$this` is in a function-like body the walk is inside (see `CallSite.thisKind`); `object` is the body of the declaration itself. */
export interface ThisFrame {
  readonly kind: "none" | "bindable" | "anonymous" | "object";
  readonly bases?: readonly string[];
}

/** Declared types of the variables of a body; `null` marks a variable that has no usable declared type. */
export interface TypeScope {
  readonly vars: Map<string, string | null>;
  /** True when parameters of the scope were not recorded in `vars` (more than the cap): a variable that is not there may be one of them, so it is not looked for in the scopes around. */
  readonly overflow: boolean;
  /** A function or method body starts a new scope that does not see the variables around it. */
  readonly barrier: boolean;
}

/** How sure the reader is that a route statement runs where it is written: a statement of the file or of a route group closure (`stmt`), one under a condition or in a loop (`conditional`), or one in a function or closure that no group runs (`unknown`). */
export type RouteContext = "stmt" | "conditional" | "unknown";

/** One `Route::...->group(...)` level. */
export interface RouteGroup {
  /** Path segments joined with `/`, without leading or trailing slash. */
  readonly prefix: string;
  /** True when a prefix of the group is not a string literal: the routes inside cannot be placed. */
  readonly unknownPrefix: boolean;
  /** Controller class (no leading backslash) named by `Route::controller(X::class)` or the `controller` key of the group array. */
  readonly controller?: string;
  /** Namespace of the group (`Route::namespace('A')`, the `namespace` key): the class of a string handler is looked up in it. */
  readonly namespace?: string;
  /** True when a namespace of the group stack was written with a leading backslash: it does not go behind the namespace of a loader. */
  readonly namespaceAbsolute: boolean;
  /** True when the `controller` or `namespace` of the group is not a literal: a string handler inside cannot be placed. */
  readonly handlerUnknown: boolean;
  /** Start of the closure argument that holds the routes of the group: the statements directly in its body are the routes of the group. */
  readonly closureAt?: number;
  /** Where the group call itself stands (a group inside a condition holds routes that exist under that condition). */
  readonly context: RouteContext;
  /** How the router of the group was identified (the facade, or the parameter of the enclosing group closure). */
  readonly classification: "verified" | "heuristic";
  /** The name of the first parameter of the group closure (`$router`): the router that Laravel passes to it. */
  readonly routerVar?: string;
  /** True when a group of the stack sets a domain: a route of it may be registered twice under another domain. */
  readonly domain: boolean;
}

/** What the registrar calls below the verb or the group of a chain set (`Route::prefix('a')->controller(X::class)->get(...)`). */
export interface Registrar {
  /** The last `prefix` (a registrar attribute set twice keeps the last value). */
  prefix: string | undefined;
  controller: string | undefined;
  namespace: string | undefined;
  /** True when a call below the terminal may change the path or the verb and is not read (a macro, a name that is not an attribute, a prefix that is not a literal). */
  unknown: boolean;
  /** True when `controller` or `namespace` was written with a value that is not read. */
  handlerUnknown: boolean;
  domain: boolean;
}

/** The read of one call chain that ends in a route verb, a group or a resource call. */
export interface ChainPlan {
  /** The call that registers the route or opens the group (`get`, `group`, `resource`, ...). */
  readonly terminal: TreeNodeLike;
  /** Its method name, lower-cased. */
  readonly name: string;
  readonly classification: "verified" | "heuristic";
  readonly registrar: Registrar;
  /** Member calls above the terminal, closest first (`->name('x')`, `->prefix('p')`, `->only([...])`). */
  readonly above: readonly TreeNodeLike[];
  readonly context: RouteContext;
  /** The walk depth of the top call of the chain: the statement that holds it ends one level above. */
  readonly depth: number;
  /** True when the receiver of the chain is not the router (a group closure with an unknown prefix). */
  readonly foreign: boolean;
  /** True when the terminal is the first call of the chain (`Route::group([...], fn)`, `Route::get(...)`): no registrar call comes before it. */
  readonly bare: boolean;
}

/** A `describe` closure of a Pest file the walk is inside: its description is in front of the description of the tests in it. */
export interface PestScope {
  readonly closureAt: number;
  readonly label: string | undefined;
  readonly sure: boolean;
}

/** A `$this->property->method()` call whose receiver type is looked up after the class is complete. */
export interface PropertyFix {
  readonly index: number;
  readonly classQualifiedName: string;
  readonly property: string;
}

export interface PhpState {
  readonly file: SourceFile;
  readonly counter: CyclomaticCounter;
  readonly symbols: SymbolDecl[];
  readonly imports: ImportDecl[];
  readonly heritage: HeritageDecl[];
  /** Heritage entries per owner, to cap them without scanning the list. */
  readonly heritageCounts: Map<string, number>;
  readonly callSites: CallSite[];
  /** Recorded call sites per caller and callee form, to cap the repeats of one call. */
  readonly callCounts: Map<string, number>;
  readonly tests: TestDecl[];
  readonly routes: RouteDecl[];
  /** What a loader needs of each Laravel route of the file to place it under another prefix and namespace (`route-loads.ts`). */
  readonly extras: RouteExtras[];
  /** The files this file loads (`->group(<path>)`, `require`, `withRouting`) and the position of each. */
  readonly loads: LoadSite[];
  /** Starts of the closures that run where a routes file runs (`then:` and `using:` of `withRouting`, the closure of `$this->routes(...)`): a statement directly in them is a statement of a routes file. */
  readonly rootClosures: Map<number, ClosureRoot>;
  /** The classes of the file that may be service providers, by qualified name (see `provider-facts.ts`). */
  readonly providerClasses: Map<string, ProviderClassFacts>;
  /** The lists of the file that register service providers. */
  readonly registrations: Registration[];
  /** True when the file holds code that loads routes files: `withRouting(...)`, `$this->routes(...)` or a load. */
  loader: boolean;
  /** The Laravel routes that were registered under a domain: a later route with the same verb and path may then be another route. */
  readonly domainRoutes: Set<RouteDecl>;
  readonly warnings: string[];
  /** The names that the file checks for existence (`class_exists('X')`, `function_exists('x')`): `c:` or `f:` and the lower-cased name (`existence.ts`). */
  readonly checked: Set<string>;
  /** True once a check past the cap was dropped (`existence.ts`): any class-like or function of the request may be the name that it asked about. */
  checkedCut: boolean;
  /** The `require` and `include` statements of the file with the place of each (`includes.ts`): the map of which file loads which is built from them after every file is read. */
  readonly includes: IncludeSite[];
  /** True while the include map reads a path: it also reads `plugin_dir_path(__FILE__)` (the directory of the file, with a trailing slash), which the IMPORTS edge does not (`includes.ts`). */
  wordpressPaths: boolean;
  /** True once an include past the cap was dropped (`includes.ts`): any file of the request may be loaded by it. */
  includesCut: boolean;
  /** The constants the file defines with `define()` or a top-level `const`, with the place of each (`includes.ts`). */
  readonly constants: ConstantDefinition[];
  /** True once a constant past the cap was dropped (`includes.ts`): no constant of the request is resolved. */
  constantsCut: boolean;
  /** The namespace of the first `namespace` declaration; absent when the file has none. */
  fileNamespace: string | undefined;
  /** The namespace the walk is currently in. */
  namespace: string;
  /** The number of `namespace` declarations seen so far: the ordinal of the block the walk is in (0 before the first one). */
  block: number;
  /** Local name (lower-cased: class names and aliases are not case-sensitive) -> imported class-like name (functions and constants are not in this map). */
  readonly uses: Map<string, string>;
  readonly classes: ClassFrame[];
  /** Qualified names of the enclosing function and method symbols; the last one owns calls. */
  readonly callers: string[];
  readonly scopes: TypeScope[];
  readonly groups: RouteGroup[];
  /** The `describe` closures of a Pest file that the walk is inside, innermost last. */
  readonly pestScopes: PestScope[];
  /** The read of a route call chain, by the range of its terminal call: the chain is read once, from its top (the outer call is entered first). */
  readonly plans: Map<string, ChainPlan>;
  /** Starts of the closures the walk is inside, innermost last (a route group closure is found among them). */
  readonly closureStarts: number[];
  readonly leaves: LeaveEntry[];
  /** Class qualified name -> property name -> declared class type. */
  readonly propertyTypes: Map<string, Map<string, string>>;
  readonly propertyFixes: PropertyFix[];
  /** Number of anonymous classes the walk is inside. */
  anonymous: number;
  /** Walk depths of the `ERROR` nodes the walk is inside: what the parser could not read. */
  readonly damaged: number[];
  /** Simple names of the declarations whose header the parser could not read (see `common/damaged-headers.ts`). */
  readonly damagedNames: Set<string>;
  /** The qualified names of the types that hold a declaration whose header the parser could not read, or whose own header it could not read (`membersCut`). */
  readonly openTypes: Set<string>;
  /** Number of closures and arrow functions the walk is inside: their `$this` and class scope may be rebound. */
  closures: number;
  /** The function-like bodies the walk is inside, innermost last. */
  readonly thisFrames: ThisFrame[];
  /** For the file and each function-like body the walk is inside (innermost last): true once a `return`, `throw`, `exit`, `die` or `goto` was read in it, so a later statement of it may not run. */
  readonly exits: boolean[];
  /** Parallel to `exits`: true once a `return`, `throw` or `goto` was read in the body (not an `exit` or `die`): the includer of the file goes on, so a declaration after it may not be made. */
  readonly returns: boolean[];
  /** The last doc comment and the depth of the comment node; it belongs to the next sibling. */
  pendingDoc: { readonly depth: number; readonly text: string } | undefined;
  /** The node type at each depth of the walk (the parent of a node is `kinds[depth - 1]`). */
  readonly kinds: string[];
  /** At each depth where the walk last entered an `augmented_assignment_expression`: true for `??=`, whose right operand runs only when the left one is null (`includes.ts`). */
  readonly coalesceAt: boolean[];
  bodyCount: number;
  /** True once a file-level `__halt_compiler()` was read: the rest of the file is data (PHP manual, `__halt_compiler`), and the walk skips every later node. */
  halted: boolean;
  /** True once a class that may be a test class (concrete, with an `extends` clause) was read that may not be declared when the file runs (`ClassFrame.undeclared`). */
  testClassUndeclared: boolean;
  /** True once a class declaration was entered: the first class of a file is the one the Symfony file loader reads. */
  classSeen: boolean;
  warningsCut: boolean;
  /** True when a `use` declaration of the file could not be read: a name the file writes may be bound by it (see `OutlineFile.unreadableImport`). */
  unreadableImport: boolean;
}

export function createState(file: SourceFile): PhpState {
  return {
    file,
    counter: new CyclomaticCounter(PHP_DECISIONS),
    symbols: [],
    imports: [],
    heritage: [],
    heritageCounts: new Map(),
    callSites: [],
    callCounts: new Map(),
    tests: [],
    routes: [],
    extras: [],
    loads: [],
    rootClosures: new Map(),
    providerClasses: new Map(),
    registrations: [],
    loader: false,
    domainRoutes: new Set(),
    warnings: [],
    checked: new Set(),
    checkedCut: false,
    includes: [],
    includesCut: false,
    constants: [],
    constantsCut: false,
    wordpressPaths: false,
    fileNamespace: undefined,
    namespace: "",
    block: 0,
    uses: new Map(),
    classes: [],
    callers: [],
    scopes: [],
    groups: [],
    pestScopes: [],
    plans: new Map(),
    closureStarts: [],
    leaves: [],
    propertyTypes: new Map(),
    propertyFixes: [],
    anonymous: 0,
    closures: 0,
    thisFrames: [],
    exits: [false],
    returns: [false],
    damaged: [],
    damagedNames: new Set(),
    openTypes: new Set(),
    pendingDoc: undefined,
    kinds: [],
    coalesceAt: [],
    bodyCount: 0,
    halted: false,
    testClassUndeclared: false,
    classSeen: false,
    warningsCut: false,
    unreadableImport: false,
  };
}

/** Adds a warning; after `MAX_FILE_WARNINGS` one notice replaces the rest. */
export function warn(state: PhpState, message: string): void {
  if (state.warnings.length < MAX_FILE_WARNINGS) {
    state.warnings.push(message);
  } else if (!state.warningsCut) {
    state.warningsCut = true;
    state.warnings.push("further warnings of this file were not recorded");
  }
}

/**
 * Notes that the code the walk is in may leave here: the statements that follow in the same body may not run. `exit` and `die` end the whole process (nothing runs after them, not even
 * an includer); a `return`, a `throw` or a `goto` leaves the body only, and the code that included the file goes on (PHP manual, `return` and `include`).
 */
export function noteLeave(state: PhpState, how: "exit" | "return"): void {
  state.exits[state.exits.length - 1] = true;
  if (how === "return") state.returns[state.returns.length - 1] = true;
}

/** True when a statement that the walk is at runs only if no earlier `return`, `throw` or `exit` of its body was taken. */
export function mayHaveLeft(state: PhpState): boolean {
  return state.exits[state.exits.length - 1] === true;
}

/** True when an earlier `return`, `throw` or `goto` of the body may have been taken (an `exit` or `die` does not count: it ends the process, so no other code runs after it). */
export function mayHaveReturned(state: PhpState): boolean {
  return state.returns[state.returns.length - 1] === true;
}

/** The class the walk is in, or `undefined` outside a class-like declaration. */
export function currentClass(state: PhpState): ClassFrame | undefined {
  return state.classes[state.classes.length - 1];
}

/** The innermost named class (anonymous classes do not count); `undefined` inside one or outside a class. */
export function currentNamedClass(state: PhpState): ClassFrame | undefined {
  const frame = currentClass(state);
  return frame === undefined || frame.kind === "anonymous" ? undefined : frame;
}
