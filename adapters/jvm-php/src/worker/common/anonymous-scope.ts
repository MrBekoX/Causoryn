/**
 * Java: what the supertype of an anonymous class puts in scope for a class declared inside its body. The body of an anonymous class is in the scope of the member
 * types and fields that its supertype declares or inherits, and that scope is nearer than a local type of the enclosing method or a type of the package (JLS 6.3, 6.4.1,
 * 8.5, 15.9.5). A supertype that is not written, is outside the request, or cannot be followed may declare any, so the binding is then open.
 */
import { MAX_ANONYMOUS_SUPERS } from "../limits.js";
import { entryKey, type InheritedTypes, type SymbolEntry, type TypeResolution } from "./entries.js";

/** What the anonymous scope asks of the symbol index (`SymbolIndex` has all of it; the index owns this reader, so the reader may not import the index). */
export interface AnonymousScopeIndex {
  readonly settings: { readonly separator: string };
  holderOf(entry: SymbolEntry): SymbolEntry | undefined;
  declaresLocalType(from: SymbolEntry, name: string): boolean;
  typeAt(qualifiedName: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
  /** What `written` stands for where it is written inside the body of `holder`: the member types of `holder` come before everything outside it. */
  resolveTypeNameInside(holder: SymbolEntry, written: string, at?: number): TypeResolution;
}

/** The answer of `hides`, or `none`; the answers are kept per anonymous class. */
type Hiding = "member" | "maybe" | "none";

/** Most answers of `hides` that are kept; the memo is dropped when it is full. */
const MAX_HIDING_ANSWERS = 200_000;

export class AnonymousScope {
  /** The anonymous classes whose supertypes are being asked for a member type: a name that a supertype is written with is read in the scope of the type that holds it, which asks the same question again. */
  private readonly asking = new Set<string>();
  /** The answers of `hides` by the type, the number of its anonymous supertypes that lie outside the scope asked, and the name. One entry per question asked; dropped when `MAX_HIDING_ANSWERS` are held. */
  private answers = new WeakMap<SymbolEntry, Map<string, Hiding>>();
  private answerCount = 0;

  constructor(private readonly index: AnonymousScopeIndex) {}

  /**
   * Whether a member type of the name `head` that a supertype of an anonymous class around `outer` declares or inherits hides the local type `local`: `member` when
   * one does, `maybe` when a supertype is not written, is outside the request, or cannot be followed (it may declare one). Only the anonymous classes inside the
   * scope of `local` count; the ones around it are farther than the local type.
   */
  hides(outer: SymbolEntry, local: SymbolEntry, head: string): "member" | "maybe" | undefined {
    const supers = outer.symbol.anonymousSupers;
    if (supers === undefined) return undefined;
    // The list of a type counts the anonymous bodies from the named type that holds it (the list is reset at every named type). Those of `local` are a prefix of those of
    // `outer` only when both are held by the same named type; a type held by another one lies inside the scope of `local`, so all of its bodies do.
    const around = outer.symbol.parent === local.symbol.parent ? (local.symbol.anonymousSupers?.length ?? 0) : 0;
    const skip = supers.length >= MAX_ANONYMOUS_SUPERS || around >= MAX_ANONYMOUS_SUPERS ? 0 : around;
    if (supers.length - skip <= 0) return undefined;
    const answerKey = `${String(skip)} ${head}`;
    const known = this.answers.get(outer)?.get(answerKey);
    if (known !== undefined) return known === "none" ? undefined : known;
    const key = `${entryKey(outer)} ${head}`;
    if (this.asking.has(key)) return "maybe";
    // An answer given while another question is being asked is cut by it and depends on it; only an answer to a question asked on its own is kept.
    const alone = this.asking.size === 0;
    this.asking.add(key);
    try {
      const answer = this.read(outer, supers.slice(skip), head);
      if (alone) this.remember(outer, answerKey, answer ?? "none");
      return answer;
    } finally {
      this.asking.delete(key);
    }
  }

  private remember(outer: SymbolEntry, key: string, answer: Hiding): void {
    if (this.answerCount >= MAX_HIDING_ANSWERS) {
      this.answers = new WeakMap();
      this.answerCount = 0;
    }
    const byName = this.answers.get(outer) ?? new Map<string, Hiding>();
    byName.set(key, answer);
    this.answers.set(outer, byName);
    this.answerCount += 1;
  }

  /** The reading of the anonymous supertypes `inside`, outermost first, that lie inside the scope asked. */
  private read(outer: SymbolEntry, inside: readonly (string | null)[], head: string): "member" | "maybe" | undefined {
    let maybe = false;
    // The supertype of an anonymous class is written where the creation stands, in the body of the type that holds the creation (the nearest named type, whatever lies
    // between): the member types that type declares or inherits are in scope there, before everything outside it.
    const holder = this.index.holderOf(outer);
    if (holder === undefined) return "maybe";
    const earlier: SymbolEntry[] = [];
    for (const supertype of inside) {
      if (supertype === null) return "maybe";
      const written = supertype.split(this.index.settings.separator, 1)[0] ?? supertype;
      // A local type of that name that is not read by offset (the holder of the creation is not a local class) is not told from the package type.
      if (outer.symbol.visible === undefined && this.index.declaresLocalType(holder, written)) return "maybe";
      const resolved = this.index.resolveTypeNameInside(holder, supertype, outer.symbol.visible?.[0]);
      if (resolved.kind !== "inset" || resolved.open === true) return "maybe";
      // A supertype written inside the body of an anonymous class is read where the member types of that class's supertype are in scope.
      if (earlier.some((entry) => this.declaresMemberType(entry, written, outer))) return "maybe";
      earlier.push(resolved.entry);
      if (this.declaresMemberType(resolved.entry, head, outer)) return "member";
      maybe ||= this.index.inheritedMemberTypes(resolved.entry, head)?.open === true;
    }
    return maybe ? "maybe" : undefined;
  }

  /** True when `type` declares or inherits a member type of the name; a private one of another file is not inherited (JLS 8.5). */
  private declaresMemberType(type: SymbolEntry, name: string, from: SymbolEntry): boolean {
    const declared = this.index.typeAt(`${type.symbol.qualifiedName}.${name}`, from);
    const own = declared?.kind === "inset" && !(declared.entry.symbol.access === "private" && declared.entry.file.path !== from.file.path);
    return own || (this.index.inheritedMemberTypes(type, name)?.found.length ?? 0) > 0;
  }
}
