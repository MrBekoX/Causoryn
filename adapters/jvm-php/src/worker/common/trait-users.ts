/**
 * PHP: which method a call through `self::`, `static::` or `$this->` inside a trait reaches. Inside a trait these names stand for the class that uses the trait, so
 * the method that runs is the one that class resolves the name to: its own method first, then the methods of its traits after `insteadof` and `as` (a clash of two
 * traits is a fatal error without them), then the inherited ones (manual, Traits, Precedence; Zend `zend_add_trait_method`: a method the class declares stays, an
 * abstract trait method is satisfied by an inherited one or by another trait's concrete one, and the aliases of `as` are added after the plain names).
 *
 * The trait's method is proven only when every class that uses the trait, directly, through another trait, or as an anonymous class, resolves the name to it:
 * - the declarers of the name among the class and the traits it uses (the class's own method, another trait's) are exactly the declarers of the method found;
 * - no `use` of the class or of one of its traits has an adaptation block, and none uses a trait outside the request, which may declare the name;
 * - the method found is not abstract (what runs is never the abstract declaration);
 * - no anonymous class uses the trait, or a trait that uses it (an anonymous class has no declaration, its own methods are not read, so it is capped whole).
 *
 * The closure of the users is bounded and linear (a question costs the classes that use the trait; what the types that declare the name reach is collected once per name): the direct users of every trait are indexed in one pass over the request, the walk up from the asked trait is
 * memoized and stops at `MAX_HERITAGE_HOPS` hops and `MAX_TRAIT_USERS` types, and the walk down from a user stops at the same hop cap. A cut answers "unknown", which caps.
 */
import { HERITAGE_CUT, MAX_HERITAGE_HOPS } from "../limits.js";
import type { Hierarchy } from "./hierarchy.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** The owner of a trait use inside an anonymous class: the class has no name, so no declaration of the request owns the clause. */
export const ANONYMOUS_OWNER = "";

/** The target of the clause that stands for the trait uses of anonymous classes that were not recorded one by one (more than `MAX_HERITAGE_PER_OWNER` in a file). */
export const ANY_TRAIT = HERITAGE_CUT;

/** Most types the walk up from one trait visits; more users than this leave the answer unknown. */
const MAX_TRAIT_USERS = 4096;

/** Most traits the walk down from one user visits; a class with more traits in its closure leaves the answer unknown. */
const MAX_TRAIT_CLOSURE = 512;

/** Bound of each memo; it is cleared when it is full. */
const MAX_MEMO = 100_000;

const NUL = "\u0000";

/** The types that use a trait (itself included), or `cut` when the walk could not end. */
interface Users {
  readonly list: readonly SymbolEntry[];
  readonly cut: boolean;
}

/** The classes that use a trait, directly or through other traits. */
interface ClassUsers {
  readonly keys: ReadonlySet<string>;
  readonly enums: readonly SymbolEntry[];
  /** True when every class and its closure of traits is read whole (see `TraitUsers.readWhole`). */
  readonly sound: boolean;
}

/** The types of the request that declare a member of one name, and their keys. */
interface Declaring {
  readonly list: SymbolEntry[];
  readonly keys: Set<string>;
}

/** What the declaring types of one name reach: see `TraitUsers.reachOf`. */
interface NameReach {
  readonly cut: readonly string[];
  readonly declarers: ReadonlyMap<string, readonly string[]>;
}

export class TraitUsers {
  /** Trait key -> the types that use it directly. Built in one pass over the request. */
  private direct: Map<string, SymbolEntry[]> | undefined;
  /** The folded simple names of the traits that anonymous classes use, or `any` when a clause stands for all of them; `undefined` until it is read. */
  private anonymous: ReadonlySet<string> | "any" | undefined;
  /** True when a type of the request has clauses that were not read (see `Supertypes.cut`): it may use any trait, so no use of a trait is known to be complete. Set by `directUsers`. */
  private unreadUses = false;
  private readonly users = new Map<string, Users>();
  private readonly closures = new Map<string, Users>();
  private readonly answers = new Map<string, boolean>();
  private readonly groups = new Map<string, ClassUsers>();
  private readonly whole = new Map<string, boolean>();
  private readonly reaches = new Map<string, NameReach>();
  /** Folded member name -> the types of the request that declare it; built on the first question. */
  private declaring: Map<string, Declaring> | undefined;

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
  ) {}

  /**
   * True when every class that uses `trait` resolves `name` to `found`, the declarations of the trait's method that the lookup found (see the header).
   * The answer is memoized per trait, name and method found.
   */
  runs(trait: SymbolEntry, name: string, found: readonly SymbolEntry[]): boolean {
    if (found.some((entry) => entry.symbol.isAbstract === true)) return false;
    const key = [entryKey(trait), this.index.foldName(name), ...found.map(entryKey)].join(NUL);
    const known = this.answers.get(key);
    if (known !== undefined) return known;
    const answer = this.compute(trait, name, found);
    if (this.answers.size >= MAX_MEMO) this.answers.clear();
    this.answers.set(key, answer);
    return answer;
  }

  private compute(trait: SymbolEntry, name: string, found: readonly SymbolEntry[]): boolean {
    const above = this.usersOf(trait);
    if (above.cut || this.unreadUses || this.anonymousUses(above.list)) return false;
    const group = this.classesOf(trait, above);
    if (!group.sound) return false;
    // An enum has `cases`, `from` and `tryFrom` as its own methods from the moment it is compiled; a trait method of the name is never added to it (Zend `zend_add_trait_method`).
    if (group.enums.some((user) => this.index.hasImplicitMember(user, name))) return false;
    const declarers = new Set(found.flatMap((entry) => (entry.symbol.parent === undefined ? [] : [`${entry.file.path}${NUL}${entry.symbol.parent}`])));
    // A class runs another method of the name when a type that declares it other than the declarers of the method found is the class or one of its traits, that is, when the class
    // is among the users of that type. The users of the declaring types are collected once per name, so a question costs the classes that use the trait, not the types that declare the name.
    const declaring = this.declaringTypes(name);
    // Every type that declares the name is a declarer of the method found: no other method of the name exists, and nothing is collected.
    if (declaring.keys.size === [...declarers].filter((key) => declaring.keys.has(key)).length) return true;
    const reach = this.reachOf(name);
    if (reach.cut.some((type) => !declarers.has(type))) return false;
    for (const key of group.keys) if (reach.declarers.get(key)?.some((type) => !declarers.has(type)) === true) return false;
    return true;
  }

  /** For a name: the declaring types whose users are cut, and for every type that is a declaring type or uses one, the declaring types it reaches; memoized per folded name. */
  private reachOf(name: string): NameReach {
    const declaring = this.declaringTypes(name);
    const key = this.index.foldName(name);
    const known = this.reaches.get(key);
    if (known !== undefined) return known;
    const declarers = new Map<string, string[]>();
    const cut: string[] = [];
    for (const type of declaring.list) {
      const typeKey = entryKey(type);
      const users = this.usersOf(type);
      if (users.cut) cut.push(typeKey);
      for (const user of users.list) {
        const userKey = entryKey(user);
        const list = declarers.get(userKey);
        if (list === undefined) declarers.set(userKey, [typeKey]);
        else list.push(typeKey);
      }
    }
    const reach: NameReach = { cut, declarers };
    if (this.reaches.size >= MAX_MEMO) this.reaches.clear();
    this.reaches.set(key, reach);
    return reach;
  }

  /** The classes among the users of `trait`, whether each is read whole (no cut closure, no trait use of the closure that is adapted or outside the request); memoized per trait. */
  private classesOf(trait: SymbolEntry, above: Users): ClassUsers {
    const key = entryKey(trait);
    const known = this.groups.get(key);
    if (known !== undefined) return known;
    const classes = above.list.filter((user) => user.symbol.trait !== true && user.symbol.kind === "Class");
    const group: ClassUsers = { keys: new Set(classes.map(entryKey)), enums: classes.filter((user) => user.symbol.isEnum === true), sound: classes.every((user) => this.readWhole(user)) };
    if (this.groups.size >= MAX_MEMO) this.groups.clear();
    this.groups.set(key, group);
    return group;
  }

  /** True when the class `user` and the traits it uses are read whole: nothing is cut, no `use` has an adaptation block, none uses a trait outside the request, which may declare the name; memoized per set of traits. */
  private readWhole(user: SymbolEntry): boolean {
    const own = this.hierarchy.supertypesOf(user);
    if (own.unknownTrait || own.adapted) return false;
    // Classes that use the same traits share the closure of those traits, so it is read once for all of them.
    const signature = own.traits.map(entryKey).join(NUL);
    const known = this.whole.get(signature);
    if (known !== undefined) return known;
    const below = this.traitsOf(user);
    const whole = !below.cut && below.list.every((type) => !this.hierarchy.supertypesOf(type).unknownTrait && !this.hierarchy.supertypesOf(type).adapted);
    if (this.whole.size >= MAX_MEMO) this.whole.clear();
    this.whole.set(signature, whole);
    return whole;
  }

  /** The types of the request that declare a member named `name`; built once for all names. */
  private declaringTypes(name: string): Declaring {
    if (this.declaring === undefined) {
      const table = new Map<string, Declaring>();
      for (const file of this.index.files) {
        for (const symbol of file.symbols) {
          if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
          const entry = this.index.entryOf(file.path, symbol.qualifiedName);
          if (entry === undefined) continue;
          for (const member of this.index.memberNamesOf(symbol.qualifiedName)) {
            const found = table.get(member);
            if (found === undefined) table.set(member, { list: [entry], keys: new Set([entryKey(entry)]) });
            else {
              found.list.push(entry);
              found.keys.add(entryKey(entry));
            }
          }
        }
      }
      this.declaring = table;
    }
    return this.declaring.get(this.index.foldName(name)) ?? { list: [], keys: new Set() };
  }

  /** The types that use `trait`, directly or through other traits, `trait` first; bounded. */
  private usersOf(trait: SymbolEntry): Users {
    const key = entryKey(trait);
    const known = this.users.get(key);
    if (known !== undefined) return known;
    const direct = this.directUsers();
    const seen = new Set<string>([key]);
    const list: SymbolEntry[] = [trait];
    let cut = false;
    let level: SymbolEntry[] = [trait];
    for (let hop = 0; level.length > 0 && !cut; hop += 1) {
      const next: SymbolEntry[] = [];
      for (const type of level) {
        for (const user of direct.get(entryKey(type)) ?? []) {
          if (seen.has(entryKey(user))) continue;
          seen.add(entryKey(user));
          next.push(user);
        }
      }
      if (next.length > 0 && (hop >= MAX_HERITAGE_HOPS || list.length + next.length > MAX_TRAIT_USERS)) cut = true;
      else list.push(...next);
      level = next;
    }
    const result: Users = { list, cut };
    if (this.users.size >= MAX_MEMO) this.users.clear();
    this.users.set(key, result);
    return result;
  }

  /** The traits that `type` uses, directly or through other traits, each once; bounded. */
  private traitsOf(type: SymbolEntry): Users {
    const key = entryKey(type);
    const known = this.closures.get(key);
    if (known !== undefined) return known;
    const seen = new Set<string>([key]);
    const list: SymbolEntry[] = [];
    let cut = false;
    let level: SymbolEntry[] = [type];
    for (let hop = 0; level.length > 0 && !cut; hop += 1) {
      const next: SymbolEntry[] = [];
      for (const one of level) {
        for (const used of this.hierarchy.supertypesOf(one).traits) {
          if (seen.has(entryKey(used))) continue;
          seen.add(entryKey(used));
          next.push(used);
        }
      }
      if (next.length > 0 && (hop >= MAX_HERITAGE_HOPS || list.length + next.length > MAX_TRAIT_CLOSURE)) cut = true;
      else list.push(...next);
      level = next;
    }
    const result: Users = { list, cut };
    if (this.closures.size >= MAX_MEMO) this.closures.clear();
    this.closures.set(key, result);
    return result;
  }

  /** The direct users of every trait of the request, built once. */
  private directUsers(): Map<string, SymbolEntry[]> {
    if (this.direct !== undefined) return this.direct;
    const direct = new Map<string, SymbolEntry[]>();
    for (const file of this.index.files) {
      for (const symbol of file.symbols) {
        if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry === undefined) continue;
        const supertypes = this.hierarchy.supertypesOf(entry);
        if (supertypes.cut) this.unreadUses = true;
        for (const used of supertypes.traits) {
          const list = direct.get(entryKey(used));
          if (list === undefined) direct.set(entryKey(used), [entry]);
          else list.push(entry);
        }
      }
    }
    this.direct = direct;
    return direct;
  }

  /** True when an anonymous class uses one of `traits` (compared by the folded simple name, which can only over-cap). */
  private anonymousUses(traits: readonly SymbolEntry[]): boolean {
    const names = this.anonymousNames();
    return names === "any" || traits.some((trait) => names.has(this.index.foldName(trait.symbol.name)));
  }

  private anonymousNames(): ReadonlySet<string> | "any" {
    if (this.anonymous !== undefined) return this.anonymous;
    const names = new Set<string>();
    let any = false;
    for (const file of this.index.files) {
      for (const decl of file.heritage) {
        if (decl.owner !== ANONYMOUS_OWNER) continue;
        if (decl.target === ANY_TRAIT) any = true;
        else names.add(this.index.foldName(this.index.lastSegment(decl.target)));
      }
    }
    this.anonymous = any ? "any" : names;
    return this.anonymous;
  }
}
