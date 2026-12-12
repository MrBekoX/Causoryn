/**
 * What the Java walk collects. The walk is one pass over the syntax tree; everything that needs the
 * whole file (imports, fields declared after their use, test and route evidence) is settled when the
 * walk is over, from the records kept here.
 */
import { CyclomaticCounter } from "../common/complexity.js";
import type { AnnotationElement, CallReceiver, CallSite, FieldDecl, HeritageDecl, ImportDecl, SymbolDecl, TypeVariableDecl } from "../types.js";
import { MAX_ANONYMOUS_SUPERS } from "../limits.js";
import { JAVA_DECISIONS } from "./complexity.js";
import type { RouteAnnotation } from "../common/annotation-evidence.js";

/** A named type being walked. */
export interface TypeScope {
  readonly qualifiedName: string;
  readonly name: string;
  /** True for an interface or annotation type: its members without a modifier are public (JLS 9.4), not package access. */
  readonly isInterface: boolean;
  readonly annotations: readonly RouteAnnotation[];
  /** This type and its enclosing types, innermost first. */
  readonly chain: readonly TypeScope[];
  /** Fields by name; `undefined` is a field without a class type (primitive, array, `var`). */
  readonly fields: Map<string, string | undefined>;
  /** The type variables the type declares, each with its leftmost bound as written (`""` when it has none; JLS 4.4). */
  readonly typeVariables: readonly TypeVariableDecl[];
  /** The variables of the code that no method holds (field initializers, initializer blocks, enum constant arguments): lambda parameters, locals, pattern variables. */
  readonly initializerVariables: Map<string, string | undefined>;
  /**
   * The variable maps of the bodies around a local type, nearest first, and, for a member type of one, those of the local type: the scope of a variable includes the bodies of the local classes
   * declared after it (JLS 6.3), which may use it (JLS 8.1.3). The maps are read whole, wherever the variable is declared in its body, which only makes a name less certain.
   */
  readonly captured: readonly Map<string, string | undefined>[];
  /** The declaration of the type, set when the type is entered. */
  symbol?: SymbolDecl;
}

/** A method or constructor body being walked: the variables a receiver may name. */
export interface BodyScope {
  readonly caller: string;
  readonly chain: readonly TypeScope[];
  /** Parameters and locals by name; `undefined` is a variable without a class type or with two different types. */
  readonly variables: Map<string, string | undefined>;
  /** The type variables of the method or constructor itself (JLS 8.4.4, 8.8.4), which are in scope in the local types its body declares. */
  readonly typeVariables: readonly TypeVariableDecl[];
  /** The variables of the bodies around the type that holds the method (see `TypeScope.captured`). */
  readonly captured: readonly Map<string, string | undefined>[];
  /** True when this body is a `static` method (no enclosing instance for calls or local classes). */
  readonly isStatic?: boolean;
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
  readonly body: BodyScope;
}

/** A declared method or constructor with what test and route detection need. */
export interface MemberRecord {
  readonly symbol: SymbolDecl;
  /** Counter key of the body; absent for a member without a body. */
  readonly bodyKey: string | undefined;
  readonly owner: TypeScope;
  readonly isMethod: boolean;
  readonly annotations: readonly RouteAnnotation[];
}

/** A declared symbol and the counter key of its body. */
export interface SymbolRecord {
  readonly symbol: SymbolDecl;
  readonly bodyKey: string | undefined;
}

/** Records a variable; two different types for one name make the name untyped. */
export function declareVariable(map: Map<string, string | undefined>, name: string, typeName: string | undefined): void {
  if (map.has(name) && map.get(name) !== typeName) map.set(name, undefined);
  else map.set(name, typeName);
}

/** The state of one file's walk. */
export class JavaState {
  /** The relative path of the file: it names the holder of a local type, so files of one class name in other modules do not share local types. */
  constructor(readonly path: string = "") {}
  namespace = "";
  readonly symbols: SymbolRecord[] = [];
  /** The elements of each annotation type of the file, by the qualified name of the type, and the types that have more than are kept. */
  readonly elements = new Map<string, AnnotationElement[]>();
  readonly cutElements = new Set<string>();
  readonly members: MemberRecord[] = [];
  readonly imports: ImportDecl[] = [];
  readonly heritage: HeritageDecl[] = [];
  /** The fields, interface constants and enum constants of the types of the file. */
  readonly fields: FieldDecl[] = [];
  readonly calls: PendingCall[] = [];
  readonly references = new Set<string>();
  readonly counter = new CyclomaticCounter(JAVA_DECISIONS);
  /** Members seen per qualified name, to bound the overloads of one name. */
  readonly overloads = new Map<string, number>();
  /** Local types seen per holder and name (see `localTypeName`). */
  readonly localCounts = new Map<string, number>();
  /** Qualified names that went over the overload bound. */
  readonly cappedOverloads: string[] = [];
  /** True when the file holds data the reader dropped that a proof may rest on: a member it could not read, a type variable list it did not read whole, an import it could not read (see `OutlineFile.cut`). */
  cut = false;
  /** True when an import or the package declaration of the file could not be read: a name the file writes may be bound by it (see `OutlineFile.unreadableImport`). */
  unreadableImport = false;
  /** The types that have a member that was not read: a member name with overloads past the cap, one the reader could not read. */
  readonly cappedOwners = new Set<string>();
  /** Simple names of the declarations whose header the parser could not read (see `common/damaged-headers.ts`). */
  readonly damagedNames = new Set<string>();
  /** Node type at each depth of the walk (the parent of a node is `kinds[depth - 1]`). */
  readonly kinds: string[] = [];
  /** The type written in the `new` expression at each depth of the walk (the supertype of the anonymous class its body declares). */
  readonly creations: (string | undefined)[] = [];
  /** Work to do when the walk leaves the node at a depth. */
  readonly leaveAt: (undefined | (() => void))[] = [];
  /** End offset of the node at each depth of the walk: where the block that holds a local type ends. */
  readonly ends: number[] = [];
  /** Start offset of the node at each depth of the walk: where the body that holds a member type of an anonymous class begins. */
  readonly starts: number[] = [];
  readonly typeStack: TypeScope[] = [];
  /** The method and constructor bodies being walked; a type pushes `undefined`, because the code of its initializers and field initializers belongs to no method. */
  readonly bodyStack: (BodyScope | undefined)[] = [];
  /** Greater than zero inside an anonymous class body: its members are not declarations. */
  anonymousDepth = 0;
  /** The supertype written in the `new` expression of each anonymous class body being walked, outermost first (`null`: not written). */
  readonly anonymousSupers: (string | null)[] = [];
  /** Walk depths of the `ERROR` nodes the walk is inside: what the parser could not read. */
  readonly damaged: number[] = [];
  private bodies = 0;

  get currentType(): TypeScope | undefined {
    return this.typeStack[this.typeStack.length - 1];
  }

  get currentBody(): BodyScope | undefined {
    return this.bodyStack[this.bodyStack.length - 1];
  }

  /** A fresh counter key for a body. */
  nextBodyKey(): string {
    this.bodies += 1;
    return `body-${this.bodies}`;
  }

  /** Remembers work for when the walk leaves the node at `depth`. */
  onLeave(depth: number, action: () => void): void {
    this.leaveAt[depth] = action;
  }
}

export function anonymousSupersOf(supers: readonly (string | null)[]): (string | null)[] {
  return supers.length <= MAX_ANONYMOUS_SUPERS ? [...supers] : [null, ...supers.slice(-(MAX_ANONYMOUS_SUPERS - 1))];
}
