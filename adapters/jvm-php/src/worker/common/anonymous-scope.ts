/**
 * Java: what the anonymous class bodies around a position put in scope. The body of an anonymous class is in the scope of the member types and the fields that its
 * supertype declares or inherits, and that scope is nearer than a local type of the enclosing method and a type of the package (JLS 6.3, 6.4.1, 8.5, 15.9.5).
 *
 * The worker does not follow how those scopes nest. A simple name read where any anonymous body encloses the reader is open (it proves nothing) unless every body
 * around passes three checks:
 * 1. the head of the supertype written at the creation resolves, with the normal lookup, to a type of the request whose supertype graph is closed;
 * 2. no other declaration of that head exists anywhere in the file (a local class, a member type or a type variable), so nothing that the body or the code around it
 *    declares can be read for the supertype;
 * 3. the member types of that supertype, declared and inherited, and its fields have no name of the one that is read.
 * The first two checks do not depend on the name, so they are made once per list of bodies; the third is asked per name and kept per frame (a named type with the
 * bodies it holds), so a chain of bodies is followed once however many names ask: the cost of a name is at most the depth of the chain, and amortized one lookup.
 */
import { MAX_ANONYMOUS_SUPERS } from "../limits.js";
import type { InheritedTypes, SymbolEntry, TypeResolution } from "./entries.js";

/** What the anonymous scope asks of the symbol index (`SymbolIndex` has all of it; the index owns this reader, so the reader may not import the index). */
export interface AnonymousScopeIndex {
  readonly settings: { readonly separator: string };
  holderOf(entry: SymbolEntry): SymbolEntry | undefined;
  declaresLocalType(from: SymbolEntry, name: string): boolean;
  /** How many classes and interfaces the file of `from` declares under the simple name (every nesting, local ones too), and whether it declares a type variable of that name. */
  declarationsOfName(from: SymbolEntry, name: string): { readonly types: number; readonly variable: boolean };
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined;
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined;
  /** What `written` stands for where it is written inside the body of `holder`: the member types of `holder` come before everything outside it. */
  resolveTypeNameInside(holder: SymbolEntry, written: string, at?: number): TypeResolution;
  /** True when the supertype graph of the type is closed: no supertype outside the request, no cut, no unproven binding. */
  hasClosedGraph(entry: SymbolEntry): boolean;
}

/** The supertype of each anonymous body of a list, outermost first; `undefined` for a body that fails a check (it is open for every name). */
export type BodyTypes = readonly (SymbolEntry | undefined)[];

/** The question a frame is asked: whether a supertype of one of its bodies declares or inherits what the name stands for; it may read the frame it is asked of. */
export type BodyTest = (type: SymbolEntry, frame: SymbolEntry) => boolean;

const NO_BODIES: BodyTypes = [];

/** Most answers that a memo of this reader holds; the memo is dropped when it is full, which only costs the work again. */
const MAX_ANSWERS = 200_000;

/** Most frames (named types, one inside the other) that one question follows; a longer chain is open. */
const MAX_FRAMES = 100_000;

const NUL = "\u0000";

export class AnonymousScope {
  /** The checked supertypes of a list of anonymous bodies written in the body of a holder (key: the list). */
  private bodies = new WeakMap<SymbolEntry, Map<string, BodyTypes>>();
  private bodyCount = 0;
  /** The lists that are being checked: a list asked again while it is read is open. */
  private readonly reading = new Set<string>();
  /** The number of anonymous bodies that enclose each declaration, counted through every named type around it. */
  private readonly counts = new WeakMap<SymbolEntry, number>();
  /** The answers of `opens` by frame and question. */
  private answers = new WeakMap<SymbolEntry, Map<string, boolean>>();
  private answerCount = 0;

  constructor(private readonly index: AnonymousScopeIndex) {}

  /**
   * The checked supertypes of the anonymous bodies `written` (outermost first), whose creations stand in the body of `holder`: one entry per body, `undefined`
   * for a body that fails a check. A body after an open one is open too (what the open supertype declares may be what the next one names).
   */
  bodyTypes(holder: SymbolEntry, written: readonly (string | null)[]): BodyTypes {
    if (written.length === 0) return NO_BODIES;
    const listKey = written.map((name) => name ?? "\u0001").join(NUL);
    const known = this.bodies.get(holder)?.get(listKey);
    if (known !== undefined) return known;
    const readingKey = `${holder.file.path}${NUL}${holder.symbol.qualifiedName}${NUL}${listKey}`;
    if (this.reading.has(readingKey)) return written.map(() => undefined);
    this.reading.add(readingKey);
    try {
      const types: (SymbolEntry | undefined)[] = [];
      for (const name of written) types.push(types.length > 0 && types[types.length - 1] === undefined ? undefined : this.check(holder, name, types));
      this.remember(holder, listKey, types);
      return types;
    } finally {
      this.reading.delete(readingKey);
    }
  }

  /**
   * The supertype of the anonymous body written `written` (checks 1 and 2): `undefined` when it is not written, does not resolve to a closed type of the request,
   * some other declaration of its head exists in the file, or the supertype of an earlier body may declare the head as a member type.
   */
  private check(holder: SymbolEntry, written: string | null, earlier: BodyTypes): SymbolEntry | undefined {
    if (written === null) return undefined;
    const head = written.split(this.index.settings.separator, 1)[0] ?? written;
    if (head === "" || this.index.declaresLocalType(holder, head)) return undefined;
    const declared = this.index.declarationsOfName(holder, head);
    if (declared.variable) return undefined;
    const bound = this.index.resolveTypeNameInside(holder, head);
    if (bound.kind !== "inset" || bound.open === true || bound.others.length > 0) return undefined;
    // The one declaration of the head that the file may hold is the type the head stands for.
    if (declared.types > (bound.entry.file.path === holder.file.path ? 1 : 0)) return undefined;
    const resolved = head === written ? bound : this.index.resolveTypeNameInside(holder, written);
    if (resolved.kind !== "inset" || resolved.open === true || resolved.others.length > 0 || !this.index.hasClosedGraph(resolved.entry)) return undefined;
    // The creation stands in the body of every earlier anonymous class: what their supertypes declare is read before the head.
    return earlier.some((prior) => prior === undefined || this.declaresMemberType(prior, head, holder)) ? undefined : resolved.entry;
  }

  private remember(holder: SymbolEntry, key: string, types: BodyTypes): void {
    if (this.bodyCount >= MAX_ANSWERS) {
      this.bodies = new WeakMap();
      this.bodyCount = 0;
    }
    const byList = this.bodies.get(holder) ?? new Map<string, BodyTypes>();
    byList.set(key, types);
    this.bodies.set(holder, byList);
    this.bodyCount += 1;
  }

  /**
   * True when `type` declares or inherits a member type of the name (check 3, the member types; a graph that is open may declare one). A private member type of
   * another file is not inherited and is not in scope in the body (JLS 8.5, 6.6.1).
   */
  declaresMemberType(type: SymbolEntry, name: string, from: SymbolEntry): boolean {
    const declared = this.index.memberTypeAt(type, name, from);
    if (declared?.kind === "inset" && !(declared.entry.symbol.access === "private" && declared.entry.file.path !== from.file.path)) return true;
    const inherited = this.index.inheritedMemberTypes(type, name);
    return inherited !== undefined && (inherited.found.length > 0 || inherited.open);
  }

  /** The number of anonymous bodies that enclose `entry`, counted through every named type around it (the list a declaration keeps is reset at each named type). */
  count(entry: SymbolEntry): number {
    const path: SymbolEntry[] = [];
    let total = 0;
    for (let current: SymbolEntry | undefined = entry; current !== undefined && path.length < MAX_FRAMES; current = this.index.holderOf(current)) {
      const known = this.counts.get(current);
      if (known !== undefined) {
        total = known;
        break;
      }
      path.push(current);
    }
    for (let at = path.length - 1; at >= 0; at -= 1) {
      const frame = path[at] as SymbolEntry;
      total += frame.symbol.anonymousSupers?.length ?? 0;
      this.counts.set(frame, total);
    }
    return this.counts.get(entry) ?? total;
  }

  /**
   * Whether `test` answers yes for the supertype of an anonymous body that encloses `from`, or a body fails a check: the bodies of `from` and of every type around it
   * beyond the first `skip` (those enclose the declaration that the name is read against, so they lie farther than it). `key` names the question (the name read and
   * whatever else the test depends on); each frame keeps its answer, so a chain is followed once however many names ask.
   */
  opens(from: SymbolEntry, key: string, skip: number, test: BodyTest): boolean {
    const memo = `${String(skip)}${NUL}${key}`;
    const pending: SymbolEntry[] = [];
    let open = false;
    for (let frame: SymbolEntry | undefined = from; frame !== undefined && this.count(frame) > skip; frame = this.index.holderOf(frame)) {
      const known = this.answers.get(frame)?.get(memo);
      if (known !== undefined) {
        open = known;
        break;
      }
      pending.push(frame);
      if (pending.length >= MAX_FRAMES) return true;
    }
    for (let at = pending.length - 1; at >= 0; at -= 1) {
      const frame = pending[at] as SymbolEntry;
      open ||= this.opensAt(frame, skip, test);
      this.keep(frame, memo, open);
    }
    return open;
  }

  /** Whether the bodies of one frame that lie beyond the first `skip` of the chain are open for the question. */
  private opensAt(frame: SymbolEntry, skip: number, test: BodyTest): boolean {
    const written = frame.symbol.anonymousSupers;
    if (written === undefined || written.length === 0) return false;
    // A list that reached its limit lost its outer bodies (see `anonymousSupersOf`), so what lies beyond `skip` cannot be told.
    const holder = written.length >= MAX_ANONYMOUS_SUPERS ? undefined : this.index.holderOf(frame);
    if (holder === undefined) return true;
    // The bodies that the frames around hold come first in the chain; the ones of this frame follow.
    const outer = this.count(frame) - written.length;
    return this.bodyTypes(holder, written)
      .slice(Math.max(0, skip - outer))
      .some((type) => type === undefined || test(type, frame));
  }

  private keep(frame: SymbolEntry, key: string, answer: boolean): void {
    if (this.answerCount >= MAX_ANSWERS) {
      this.answers = new WeakMap();
      this.answerCount = 0;
    }
    const byQuestion = this.answers.get(frame) ?? new Map<string, boolean>();
    byQuestion.set(key, answer);
    this.answers.set(frame, byQuestion);
    this.answerCount += 1;
  }

  /** Whether a member type of the name that the supertype of an anonymous body around `from` (beyond `skip` bodies) declares or inherits may hide the type the name stands for. */
  opensType(from: SymbolEntry, name: string, skip: number): boolean {
    return this.opens(from, `type${NUL}${name}`, skip, (type, frame) => this.declaresMemberType(type, name, frame));
  }
}
