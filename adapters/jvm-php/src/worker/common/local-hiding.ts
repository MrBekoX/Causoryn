/**
 * Whether a member type hides a local type where a name is read (Java and Kotlin). The scope of a local class includes the classes declared after it, so a member type of
 * the name that one of those classes declares or inherits hides the local class throughout its body (JLS 6.3, 6.4.1).
 *
 * The classes around a read form a chain (innermost first). A read asks about the part of it that lies inside the scope of the local class, and a file may nest thousands of
 * local classes, so the chain is never walked class by class for each read: every class keeps its depth and jump pointers (powers of two outward, over all classes and over
 * the local classes), the end of the part that lies in the scope is found by those pointers, the nearest class of the chain that declares a member type of the name is found
 * from the index of the declarations when few classes declare one (a class of the chain is an ancestor by its depth) and by a walk out of the chain, kept for every class
 * on the way, when many do (the classes that share a chain share the walk), and the classes that may inherit one are reached by a pointer that skips the ones that have no
 * supertype. A read costs a logarithm of the depth plus the number of classes of its chain that declare or may inherit a member type of the name, whatever the number of
 * classes of the request that declare one. Every walk pays its steps from the work budget of the
 * request; a walk that cannot pay answers "maybe" (the name may be hidden), never "not hidden".
 */
import type { AnonymousScope } from "./anonymous-scope.js";
import type { InheritedTypes, SymbolEntry, TypeResolution } from "./entries.js";
import type { WorkBudget } from "./work-budget.js";

/** What the question asks of the symbol index (`SymbolIndex` has all of it; the index calls this module, so it may not be imported here). */
export interface LocalHidingIndex {
  readonly settings: { readonly language?: string };
  readonly anonymous: AnonymousScope;
  holderOf(entry: SymbolEntry): SymbolEntry | undefined;
  lookupTypes(qualifiedName: string): SymbolEntry[];
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
  /** True when the class may inherit member types: it names a supertype, or is an enum (Java). */
  mayInheritMemberTypes(outer: SymbolEntry): boolean;
  /** The qualified names of the types that declare a member type under the simple name, or undefined when the table cannot answer for that name. */
  memberTypeOwners(name: string): readonly string[] | undefined;
  /** The key under which the table of member type owners holds the name (`undefined`: the table cannot answer for it), and the keys of the member types a type declares. */
  memberTypeKey(name: string): string | undefined;
  declaredMemberTypeKeys(owner: SymbolEntry): readonly string[];
  /** The work budget of the request. */
  readonly budget: WorkBudget;
}

/** One class or interface of the request in the chain of the classes that enclose a read, with the pointers that let a read skip the classes between. */
class Frame {
  /** The number of classes outside this one. */
  readonly depth: number;
  /** `up[k]` is the class `2^k` places outward. */
  readonly up: Frame[] = [];
  /** This class when it is local, else the nearest local class outward. */
  readonly local: Frame | undefined;
  /** For a local class, `localUp[k]` is the local class `2^k` local classes outward. */
  readonly localUp: Frame[] = [];
  /** This class when it may inherit member types, else the nearest class outward that may. */
  readonly heritage: Frame | undefined;
  /** This class when anything about it can change how a name is bound (it may inherit member types, has type variables, or is anonymous or inside a generic method), else the nearest class outward that does. */
  readonly special: Frame | undefined;

  constructor(
    readonly entry: SymbolEntry,
    readonly outer: Frame | undefined,
    mayInherit: boolean,
    /** The keys of the member types that this class declares itself (see `MemberTypeOwners`). */
    readonly declared: ReadonlySet<string>,
  ) {
    this.depth = outer === undefined ? 0 : outer.depth + 1;
    for (let jump = outer; jump !== undefined; jump = jump.up[this.up.length - 1]) this.up.push(jump);
    const isLocal = entry.symbol.visible !== undefined;
    this.local = isLocal ? this : outer?.local;
    if (isLocal) for (let jump = outer?.local; jump !== undefined; jump = jump.localUp[this.localUp.length - 1]) this.localUp.push(jump);
    this.heritage = mayInherit ? this : outer?.heritage;
    const symbol = entry.symbol;
    const binds = mayInherit || (symbol.typeVariables?.length ?? 0) > 0 || (symbol.enclosingVariables?.length ?? 0) > 0 || symbol.outerScope === "anonymous";
    this.special = binds ? this : outer?.special;
  }
}

/** Steps that asking one class costs (what it declares, what it inherits, its type variables): each is a handful of lookups. */
const CLASS_STEPS = 4;

/** A key that this many classes or fewer declare is asked of each of them; steps that asking one costs (a jump over the chain by powers of two). */
const FEW_DECLARERS = 4;
const LOOKUP_STEPS = 12;

/** Most answers of `nearestDeclaring` that are kept. */
const MAX_OWNED_ANSWERS = 200_000;

/** The result of the question: "member" when a member type hides the local class, "maybe" when one may. */
type Hiding = "member" | "maybe" | undefined;

function visibleFrom(entry: SymbolEntry): number {
  return entry.symbol.visible?.[0] ?? -1;
}

export class LocalHiding {
  private readonly frames = new WeakMap<SymbolEntry, Frame>();
  /**
   * The nearest class that declares a member type of the key, by class and key (`null`: no class outward declares one), dropped when `MAX_OWNED_ANSWERS` are held. A class takes the
   * answer of the class outside it unless it declares one itself, so the classes that share a chain share the work: asking the same name from a thousand classes of one package costs
   * a thousand lookups, not a walk of every class that declares the name.
   */
  private declaring = new WeakMap<Frame, Map<string, Frame | null>>();
  private declaringCount = 0;
  /** The classes that have a frame and declare a member type, by the key of the member type (see `MemberTypeOwners`); a class is added when its frame is built. */
  private readonly declarers = new Map<string, Frame[]>();
  constructor(private readonly index: LocalHidingIndex) {}

  /**
   * Whether a member type of the name hides the local type `local` where `from` reads it: "member" when one is declared or inherited by a class inside the scope of
   * `local`, "maybe" when a supertype outside the request, or an anonymous body that fails a check of `AnonymousScope`, may declare one.
   *
   * Java: the type that is read (`from`, when it is a type) counts too: a name read in its body meets its own member types first, and the anonymous bodies that enclose
   * it enclose its header as well. Only the bodies inside the scope of `local` count; the ones around the declaration of `local` lie farther than it.
   */
  hiddenBy(from: SymbolEntry, local: SymbolEntry, head: string, inside: boolean): Hiding {
    const start = local.symbol.visible?.[0];
    if (start === undefined) return undefined;
    const holder = this.index.holderOf(from);
    const first = holder === undefined ? undefined : this.frameOf(holder);
    // The classes that lie inside the scope of `local`: from the innermost out to the outermost local class declared after it.
    const last = first === undefined ? undefined : this.outermostInScope(first, start);
    const java = this.index.settings.language === "java";
    const self = java && (from.symbol.kind === "Class" || from.symbol.kind === "Interface") ? from : undefined;
    let maybe = false;
    if (inside && self !== undefined && (visibleFrom(self) >= start || last !== undefined)) {
      const own = this.asked(self, local, head, from);
      if (own === "member") return "member";
      maybe ||= own === "maybe";
    }
    if (first !== undefined && last !== undefined) {
      const found = this.inChain(first, last, local, head, from);
      if (found === "member") return "member";
      maybe ||= found === "maybe";
    }
    const top = self ?? holder;
    if (java && top !== undefined && this.index.anonymous.opensType(top, head, this.index.anonymous.count(local))) maybe = true;
    return maybe ? "maybe" : undefined;
  }

  /**
   * The classes that enclose a read of `head` in `from` (innermost first) that can change what the head is bound to: the nearest class that declares a member type of the name, and
   * every class on the way that may inherit one, has type variables, or is anonymous or inside a generic method. Any other class of the chain cannot bind the name, make it unknown
   * or open, so the caller does not visit it: the part of the chain that matters costs its length, and a plain chain of local classes costs nothing. `inside` starts at `from`
   * itself. `undefined` is the answer of a walk that the work budget could not pay for.
   */
  enclosingScopes(from: SymbolEntry, head: string, inside: boolean): SymbolEntry[] | undefined {
    const start = inside ? from : this.index.holderOf(from);
    if (start === undefined) return [];
    const first = this.frameOf(start);
    const key = this.index.memberTypeKey(head);
    let declarer: Frame | undefined;
    if (key === undefined) return this.wholeChain(first);
    // The nearest class that declares a member type of the name and has it for this reader (a private one of another class is not a member for it).
    for (let candidate = this.nearestDeclaring(first, key); candidate !== undefined; candidate = this.nearestDeclaring(candidate.outer, key)) {
      if (candidate === "spent" || !this.index.budget.charge(2)) return undefined;
      if (this.index.memberTypeAt(candidate.entry, head, from) !== undefined) {
        declarer = candidate;
        break;
      }
    }
    const out: Frame[] = [];
    for (let frame = first.special; frame !== undefined && (declarer === undefined || frame.depth > declarer.depth); frame = frame.outer?.special) {
      // The caller asks what the class declares, inherits and binds: a handful of lookups for each class returned.
      if (!this.index.budget.charge(CLASS_STEPS)) return undefined;
      out.push(frame);
    }
    if (declarer !== undefined) out.push(declarer);
    return out.map((frame) => frame.entry);
  }

  private wholeChain(first: Frame): SymbolEntry[] | undefined {
    const out: SymbolEntry[] = [];
    for (let frame: Frame | undefined = first; frame !== undefined; frame = frame.outer) {
      if (!this.index.budget.charge()) return undefined;
      out.push(frame.entry);
    }
    return out;
  }

  /** The start of the visible range of the local class that is `from` itself or the nearest one around it, or `undefined` when there is none (a member type of a local class sees what the local class sees). */
  nearestLocalStart(from: SymbolEntry): number | undefined {
    if (from.symbol.visible !== undefined) return from.symbol.visible[0];
    const holder = this.index.holderOf(from);
    const local = holder === undefined ? undefined : this.frameOf(holder).local;
    return local?.entry.symbol.visible?.[0];
  }

  /** What one class makes of the name: a member type it declares or inherits ("member"), or a supertype outside the request that may declare one ("maybe"). The local class itself is not asked. */
  private asked(outer: SymbolEntry, local: SymbolEntry, head: string, from: SymbolEntry): Hiding {
    if (outer === local) return undefined;
    const inherited = this.index.inheritedMemberTypes(outer, head);
    if (this.index.memberTypeAt(outer, head, from) !== undefined || (inherited?.found.length ?? 0) > 0) return "member";
    return inherited?.open === true ? "maybe" : undefined;
  }

  /** The classes from `first` out to `last`: the ones that declare a member type of the name, and the ones that may inherit one. */
  private inChain(first: Frame, last: Frame, local: SymbolEntry, head: string, from: SymbolEntry): Hiding {
    let maybe = false;
    const key = this.index.memberTypeKey(head);
    if (key === undefined) {
      // The table cannot answer for this name (a cut or rewritten one): every class of the part is asked.
      for (let frame: Frame | undefined = first; frame !== undefined && frame.depth >= last.depth; frame = frame.outer) {
        if (!this.index.budget.charge(CLASS_STEPS)) return "maybe";
        const found = this.asked(frame.entry, local, head, from);
        if (found === "member") return "member";
        maybe ||= found === "maybe";
      }
      return maybe ? "maybe" : undefined;
    }
    const declaring = this.nearestOwner(first, key, local, head, from);
    if (declaring === "spent") return "maybe";
    if (declaring !== undefined && declaring.depth >= last.depth) return "member";
    for (let frame = first.heritage; frame !== undefined && frame.depth >= last.depth; frame = frame.outer?.heritage) {
      if (!this.index.budget.charge(CLASS_STEPS)) return "maybe";
      if (frame.entry === local) continue;
      const inherited = this.index.inheritedMemberTypes(frame.entry, head);
      if ((inherited?.found.length ?? 0) > 0) return "member";
      maybe ||= inherited?.open === true;
    }
    return maybe ? "maybe" : undefined;
  }

  /**
   * The nearest class of the chain from `first` (itself included) that declares a member type of the name for this reader, the local class itself left out (it is not asked).
   * `"spent"` is the answer of a walk that the work budget could not pay for.
   */
  private nearestOwner(first: Frame, key: string, local: SymbolEntry, head: string, from: SymbolEntry): Frame | undefined | "spent" {
    for (let candidate = this.nearestDeclaring(first, key); candidate !== undefined; candidate = this.nearestDeclaring(candidate.outer, key)) {
      if (candidate === "spent" || !this.index.budget.charge(2)) return "spent";
      if (candidate.entry !== local && this.index.memberTypeAt(candidate.entry, head, from) !== undefined) return candidate;
    }
    return undefined;
  }

  /**
   * The nearest class from `frame` outward (itself included) that declares a member type under the key, or `undefined` when none does. Two ways to find it, the cheaper one is taken:
   * a key that few classes declare is asked of each of them (a class of the chain is an ancestor by its depth: a step each and a logarithm of the depth); a key that many classes
   * declare (a nested `Builder` in thousands of classes) is found by walking out from `frame`, and the answer is kept for every class on the way, so the classes that share a chain
   * share the walk and each costs one step. Time: at most the smaller of the two for each (class, key) asked, paid from the work budget; the memory is at most `MAX_OWNED_ANSWERS`
   * answers. `"spent"` is the answer of a walk that the work budget could not pay for.
   */
  private nearestDeclaring(frame: Frame | undefined, key: string): Frame | undefined | "spent" {
    const list = this.declarers.get(key);
    if (frame === undefined || list === undefined) return undefined;
    if (list.length <= FEW_DECLARERS || list.length * LOOKUP_STEPS < frame.depth) {
      if (!this.index.budget.charge(list.length + 1)) return "spent";
      let found: Frame | undefined;
      for (const candidate of list) if (candidate.depth <= frame.depth && (found === undefined || candidate.depth > found.depth) && this.ancestorAt(frame, candidate.depth) === candidate) found = candidate;
      return found;
    }
    const path: Frame[] = [];
    let found: Frame | undefined;
    for (let current: Frame | undefined = frame; current !== undefined; current = current.outer) {
      if (current.declared.has(key)) {
        found = current;
        break;
      }
      const known = this.declaring.get(current)?.get(key);
      if (known !== undefined) {
        found = known ?? undefined;
        break;
      }
      if (!this.index.budget.charge()) return "spent";
      path.push(current);
    }
    if (path.length > 0) {
      if (this.declaringCount + path.length > MAX_OWNED_ANSWERS) {
        this.declaring = new WeakMap();
        this.declaringCount = 0;
      }
      for (const visited of path) {
        const byKey = this.declaring.get(visited) ?? new Map<string, Frame | null>();
        byKey.set(key, found ?? null);
        this.declaring.set(visited, byKey);
      }
      this.declaringCount += path.length;
    }
    return found;
  }

  private ancestorAt(frame: Frame, depth: number): Frame | undefined {
    let current: Frame = frame;
    for (let step = current.up.length - 1; step >= 0; step -= 1) {
      const next: Frame | undefined = current.up[step];
      if (next !== undefined && next.depth >= depth) current = next;
    }
    return current.depth === depth ? current : undefined;
  }

  /** The outermost class of the chain from `first` that lies inside the scope of a local class that starts at `start`; the local classes of a chain start earlier the farther out they are. */
  private outermostInScope(first: Frame, start: number): Frame | undefined {
    let found = first.local;
    if (found === undefined || visibleFrom(found.entry) < start) return undefined;
    for (let step = found.localUp.length - 1; step >= 0; step -= 1) {
      const next: Frame | undefined = found.localUp[step];
      if (next !== undefined && visibleFrom(next.entry) >= start) found = next;
    }
    return found;
  }

  /** The frame of a class, built from the frame of the class that holds it (the chain above is built once, however many reads ask). */
  private frameOf(entry: SymbolEntry): Frame {
    const known = this.frames.get(entry);
    if (known !== undefined) return known;
    const pending: SymbolEntry[] = [];
    const seen = new Set<SymbolEntry>();
    let outer: Frame | undefined;
    for (let current: SymbolEntry | undefined = entry; current !== undefined && !seen.has(current); current = this.index.holderOf(current)) {
      outer = this.frames.get(current);
      if (outer !== undefined) break;
      seen.add(current);
      pending.push(current);
    }
    let frame = outer;
    for (let at = pending.length - 1; at >= 0; at -= 1) {
      const type = pending[at] as SymbolEntry;
      const keys = this.index.declaredMemberTypeKeys(type);
      frame = new Frame(type, frame, this.index.mayInheritMemberTypes(type), new Set(keys));
      this.frames.set(type, frame);
      for (const key of keys) {
        const list = this.declarers.get(key);
        if (list === undefined) this.declarers.set(key, [frame]);
        else list.push(frame);
      }
    }
    return frame as Frame;
  }
}
