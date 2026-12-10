/**
 * What a PHP class has from its parents and its traits, in the order PHP gives it (manual, Traits, Precedence): the methods of the class itself, then the methods of its traits (a trait's
 * own methods before the methods of the traits it uses), then those of its parent class, and so on up the chain. A name that is found at a nearer level is the method of the class; the
 * farther ones are overridden. A private method of a parent class is not a member of the class (it neither comes down nor hides a farther method of the name); a private method of a
 * trait that the class itself uses is a private method of the class, and counts.
 *
 * Each level says whether the class really has what the level holds: `sure` is false when a link on the way to the level is not proven (a parent or a trait outside the request or bound to
 * more than one declaration, clauses that were not all read, a `use` with `insteadof` or `as` rules, which are not read, a file that was not read completely, a declaration made under
 * a condition). Whoever derives a fact from a level never makes it `verified` when the level is not sure.
 *
 * Work: the methods of a type are grouped once (linear in the declarations of the request); the levels of a class are the types of its graph, at most `MAX_LEVELS` of them, and every step
 * is paid from the work budget of the request; a class whose levels cannot be paid for has none (the callers then derive nothing and say so).
 */
import { MAX_HERITAGE_HOPS } from "../limits.js";
import type { SymbolDecl } from "../types.js";
import type { Hierarchy, Supertypes } from "./hierarchy.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** Most types in the levels of one class (its classes and traits). */
const MAX_LEVELS = 64;
/** Most levels of traits that use traits that are followed. */
const MAX_TRAIT_DEPTH = 8;

/** One type whose methods the class has, with how far the class is from it. */
export interface Level {
  readonly type: SymbolEntry;
  /** 0 for the class itself (and the traits it uses), 1 for its parent, and so on. */
  readonly classIndex: number;
  /** True for a trait (used by the class of `classIndex`, directly or through other traits). */
  readonly trait: boolean;
  /** False when a link on the way to the level, or the level itself, is not proven (see the header). */
  readonly sure: boolean;
}

/** The levels of a class: `complete` is false when the walk was cut (the cap of levels, a spent budget, a cycle of heritage). */
export interface Levels {
  readonly levels: readonly Level[];
  readonly complete: boolean;
}

/** A method that a class has from a level that is not its own declaration. */
export interface Inherited {
  readonly method: SymbolEntry;
  /** The level that holds the declaration. */
  readonly level: Level;
}

/** True when the declaration of the type itself may not be what the request shows: a file that was not read completely, a header the parser could not read, a declaration under a condition. */
export function typeSure(type: SymbolEntry): boolean {
  return type.file.unreadable !== true && type.symbol.membersCut !== true && type.symbol.conditional !== true;
}

/** True when the clauses of a type name exactly the types that the request resolves them to (the links `Level.sure` rests on). */
export function clausesSure(supertypes: Supertypes): boolean {
  return traitsSure(supertypes) && !supertypes.unknownTrait;
}

/** True when the traits that the request resolves for a type are the ones its clauses name, with no rule that renames or drops a method. */
function traitsSure(supertypes: Supertypes): boolean {
  return !supertypes.cut && !supertypes.adapted && !supertypes.ambiguous;
}

export class PhpLevels {
  private readonly methodMaps = new Map<string, ReadonlyMap<string, readonly SymbolEntry[]>>();
  private readonly levelMemo = new Map<string, Levels>();

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /** The methods that `type` itself declares, by name (case folded). Linear in the methods of the type; kept for the request. */
  methodsOf(type: SymbolEntry): ReadonlyMap<string, readonly SymbolEntry[]> {
    const key = entryKey(type);
    const known = this.methodMaps.get(key);
    if (known !== undefined) return known;
    const found = new Map<string, SymbolEntry[]>();
    for (const member of this.index.allMembersOf(type.symbol.qualifiedName)) {
      if (member.file !== type.file || member.symbol.kind !== "Method" || this.index.isTest(member)) continue;
      const name = this.index.foldName(member.symbol.name);
      const list = found.get(name);
      if (list === undefined) found.set(name, [member]);
      else list.push(member);
    }
    this.methodMaps.set(key, found);
    return found;
  }

  private readonly holders = new Map<string, boolean>();
  private readonly sourceTopics = new Map<string, boolean>();

  /**
   * True when some type of the request declares a method that `wanted` picks (one linear pass over the declarations, kept per `topic`): when none does, no class inherits one, and the
   * walks of the levels of the classes are not made at all.
   */
  anyDeclares(topic: string, wanted: (symbol: SymbolDecl) => boolean): boolean {
    const known = this.sourceTopics.get(topic);
    if (known !== undefined) return known;
    this.index.budget.charge(this.index.files.length);
    const found = this.index.files.some((file) => file.symbols.some((symbol) => symbol.kind === "Method" && wanted(symbol)));
    this.sourceTopics.set(topic, found);
    return found;
  }

  /**
   * True when `type` itself declares a method that `wanted` picks. `topic` names the question (the answer is kept for the request, once per type and topic), so a class asks it of
   * each of its levels without scanning their methods again.
   */
  declaresAny(type: SymbolEntry, topic: string, wanted: (method: SymbolEntry) => boolean): boolean {
    const key = `${topic}\u0000${entryKey(type)}`;
    const known = this.holders.get(key);
    if (known !== undefined) return known;
    const members = this.methodsOf(type);
    this.index.budget.charge(members.size + 1);
    let found = false;
    for (const entries of members.values()) {
      if (entries.some(wanted)) {
        found = true;
        break;
      }
    }
    this.holders.set(key, found);
    return found;
  }

  /** True when a level of `start` other than its own class declares a method that `wanted` picks (see `declaresAny`): a class that has none inherits nothing of that kind. */
  inheritsAny(start: SymbolEntry, topic: string, wanted: (method: SymbolEntry) => boolean): boolean {
    this.index.budget.charge();
    const direct = this.hierarchy.supertypesOf(start);
    if (direct.parent === undefined && direct.traits.length === 0) return false;
    const { levels } = this.levelsOf(start);
    for (let at = 1; at < levels.length; at += 1) {
      const level = levels[at] as Level;
      if (this.declaresAny(level.type, topic, wanted)) return true;
    }
    return false;
  }

  /** The levels of `start`, nearest first. A start that is not a class has only its own level. */
  levelsOf(start: SymbolEntry): Levels {
    const key = entryKey(start);
    const known = this.levelMemo.get(key);
    if (known !== undefined) return known;
    const built = this.build(start);
    this.levelMemo.set(key, built);
    return built;
  }

  private build(start: SymbolEntry): Levels {
    const classes = [start, ...this.hierarchy.superclassesOf(start)];
    const levels: Level[] = [];
    // Everything before the level that is not proven makes the level unproven: `ahead` is false from the first link that is not.
    let ahead = true;
    let complete = classes.length <= MAX_HERITAGE_HOPS;
    const seen = new Set<string>();
    for (let at = 0; at < classes.length; at += 1) {
      const type = classes[at] as SymbolEntry;
      if (!this.index.budget.charge()) return { levels, complete: false };
      const supertypes = this.hierarchy.supertypesOf(type);
      const own: boolean = ahead && typeSure(type);
      seen.add(entryKey(type));
      levels.push({ type, classIndex: at, trait: false, sure: own });
      // A trait is a part of the class that uses it. A trait outside the request cannot hide a method of a trait of the request (two traits that declare one name collide, which PHP rejects
      // unless rules of `insteadof` or `as` settle it, and those make the clause `adapted`), so the traits are as sure as the class unless its clauses are cut, adapted or ambiguous.
      const reachSure = own && traitsSure(supertypes);
      complete = this.addTraits(levels, type, at, reachSure, seen, 0) && complete;
      if (levels.length > MAX_LEVELS) return { levels: levels.slice(0, MAX_LEVELS), complete: false };
      // The next class is the parent of this one: it counts only when this class names it, and in a class chain that is the clause `extends`.
      ahead = own && clausesSure(supertypes) && (at === classes.length - 1 || !supertypes.unknownParent);
    }
    return { levels, complete };
  }

  /** Adds the traits that `holder` uses (and the traits they use) after its own level; false when the walk was cut. */
  private addTraits(levels: Level[], holder: SymbolEntry, classIndex: number, sure: boolean, seen: Set<string>, depth: number): boolean {
    let complete = true;
    for (const trait of this.hierarchy.supertypesOf(holder).traits) {
      const key = entryKey(trait);
      if (seen.has(key)) continue;
      if (depth >= MAX_TRAIT_DEPTH || levels.length > MAX_LEVELS || !this.index.budget.charge()) return false;
      seen.add(key);
      const own = sure && typeSure(trait);
      levels.push({ type: trait, classIndex, trait: true, sure: own });
      complete = this.addTraits(levels, trait, classIndex, own && traitsSure(this.hierarchy.supertypesOf(trait)), seen, depth + 1) && complete;
    }
    return complete;
  }

  /**
   * The methods that `start` has from a level that is not its own class (its traits and its parents' levels), among those that `wanted` picks: for each name the nearest declaration of
   * the request wins, and a method that `wanted` does not pick but that hides the name still hides it. The methods of the class itself are never in the answer (the class declares them).
   */
  inheritedMethods(start: SymbolEntry, wanted: (method: SymbolEntry) => boolean): { readonly found: Inherited[]; readonly complete: boolean } {
    const { levels, complete } = this.levelsOf(start);
    const found: Inherited[] = [];
    // A class without a parent or a trait of the request has nothing it did not declare.
    if (levels.length <= 1) return { found, complete };
    // One pass over the levels: a name is decided at the first level that declares it (an entry that is not a member of the class, a private method of a parent, is not a declaration).
    const decided = new Set<string>();
    let paid = true;
    for (const level of levels) {
      const members = this.methodsOf(level.type);
      if (!this.index.budget.charge(members.size + 1)) {
        paid = false;
        break;
      }
      const declaredHere = level.classIndex === 0 && !level.trait;
      for (const [name, entries] of members) {
        const visible = entries.filter((entry) => entry.symbol.access !== "private" || level.classIndex === 0);
        if (visible.length === 0 || decided.has(name)) continue;
        decided.add(name);
        // The declarations of one name in one type: more than one is a type that the request declares twice; none of them is proven.
        const single = visible.length === 1 ? (visible[0] as SymbolEntry) : undefined;
        const picked = single === undefined ? visible.filter(wanted)[0] : wanted(single) ? single : undefined;
        if (picked === undefined || declaredHere) continue;
        found.push({ method: picked, level: single === undefined ? { ...level, sure: false } : level });
      }
    }
    return { found, complete: complete && paid };
  }
}
