/**
 * The mutable state of one PHP file while its outline is extracted. The walk in `outline.ts` fills
 * it; the other modules of this directory (declarations, calls, imports, heritage, tests, routes)
 * read and extend it. Nothing here refers to the parse tree after the walk ends.
 */
import { CyclomaticCounter } from "../common/complexity.js";
import type { CallSite, HeritageDecl, ImportDecl, RouteDecl, SourceFile, SymbolDecl, TestDecl } from "../types.js";
import { PHP_DECISIONS } from "./complexity.js";

/** Most call sites of one function that call the same target in the same form; more of them add no information. */
export const MAX_REPEATED_CALLS = 64;

/** Most warnings one file adds; the last one announces the cut. */
export const MAX_FILE_WARNINGS = 100;

/** Work done when the walk leaves the node that registered it. */
export interface LeaveEntry {
  readonly depth: number;
  readonly run: () => void;
}

/** A PHPUnit test candidate of a class, decided when the class is left. */
export interface TestCandidate {
  readonly decl: TestDecl;
  /** True when the method carries an explicit marker (attribute or docblock), not only the name prefix. */
  readonly explicit: boolean;
}

/** The class-like declaration (or anonymous class) the walk is currently inside. */
export interface ClassFrame {
  readonly qualifiedName: string;
  readonly kind: "class" | "interface" | "trait" | "enum" | "anonymous";
  /** True for a concrete class with an `extends` clause: only such a class can reach a test base. */
  readonly hasBase: boolean;
  /** Symfony class-level route path (`""` when there is none); `null` when it is not a literal. */
  readonly routePrefix: string | null;
  /** Symfony class-level verbs (`methods:` of the first `Route` attribute of the class); a method route has them too. */
  readonly routeVerbs?: { readonly verbs: readonly string[]; readonly read: boolean };
  /** True for an abstract class: Symfony registers the routes of its methods for each concrete subclass, never for the class itself. */
  readonly isAbstract?: boolean;
  readonly providers: Set<string>;
  readonly candidates: TestCandidate[];
  /** For an anonymous class: the supertypes it names (`extends`, `implements`), as written. */
  readonly bases?: readonly string[];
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

/** What the member calls above a route verb change: the prefixes they add (outermost first), and whether one of them is not read. */
export interface AboveVerb {
  readonly prefixes: string[];
  unknown: boolean;
}

/** One `Route::...->group(...)` level. */
export interface RouteGroup {
  /** Path segments joined with `/`, without leading or trailing slash. */
  readonly prefix: string;
  /** True when a prefix of the group is not a string literal: the routes inside cannot be placed. */
  readonly unknownPrefix: boolean;
  /** Controller type named by `Route::controller(X::class)`, as written. */
  readonly controller?: string;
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
  readonly warnings: string[];
  /** The namespace of the first `namespace` declaration; absent when the file has none. */
  fileNamespace: string | undefined;
  /** The namespace the walk is currently in. */
  namespace: string;
  /** The number of `namespace` declarations seen so far: the ordinal of the block the walk is in (0 before the first one). */
  block: number;
  /** Local name -> imported class-like name (functions and constants are not in this map). */
  readonly uses: Map<string, string>;
  readonly classes: ClassFrame[];
  /** Qualified names of the enclosing function and method symbols; the last one owns calls. */
  readonly callers: string[];
  readonly scopes: TypeScope[];
  readonly groups: RouteGroup[];
  /** Modifiers written above a route verb (`Route::get(...)->prefix('api')`), by the verb call they apply to: they are read before the verb call is, because the outer call is entered first. */
  readonly aboveVerbs: Map<string, AboveVerb>;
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
  /** The last doc comment and the depth of the comment node; it belongs to the next sibling. */
  pendingDoc: { readonly depth: number; readonly text: string } | undefined;
  /** The node type at each depth of the walk (the parent of a node is `kinds[depth - 1]`). */
  readonly kinds: string[];
  bodyCount: number;
  /** True once a file-level `__halt_compiler()` was read: the rest of the file is data (PHP manual, `__halt_compiler`), and the walk skips every later node. */
  halted: boolean;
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
    warnings: [],
    fileNamespace: undefined,
    namespace: "",
    block: 0,
    uses: new Map(),
    classes: [],
    callers: [],
    scopes: [],
    groups: [],
    aboveVerbs: new Map(),
    leaves: [],
    propertyTypes: new Map(),
    propertyFixes: [],
    anonymous: 0,
    closures: 0,
    thisFrames: [],
    damaged: [],
    damagedNames: new Set(),
    openTypes: new Set(),
    pendingDoc: undefined,
    kinds: [],
    bodyCount: 0,
    halted: false,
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

/** The class the walk is in, or `undefined` outside a class-like declaration. */
export function currentClass(state: PhpState): ClassFrame | undefined {
  return state.classes[state.classes.length - 1];
}

/** The innermost named class (anonymous classes do not count); `undefined` inside one or outside a class. */
export function currentNamedClass(state: PhpState): ClassFrame | undefined {
  const frame = currentClass(state);
  return frame === undefined || frame.kind === "anonymous" ? undefined : frame;
}
