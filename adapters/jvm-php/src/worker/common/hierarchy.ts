/**
 * Supertypes: which types a type extends or implements (inside the request and outside it), the
 * member lookup that walks them nearest level first, and the INHERITS and IMPLEMENTS edges.
 */
import type { ResponseBuilder } from "../facts.js";
import { MAX_HERITAGE_HOPS, MAX_HERITAGE_PER_OWNER } from "../limits.js";
import { boundedName } from "../names.js";
import type { SymbolDecl } from "../types.js";
import { edgeFact, externalRef } from "./edge-fact.js";
import { entryKey, NO_SELECTION, selectFirst, type Selection, type SymbolEntry, type SymbolIndex } from "./symbols.js";

/** The direct supertypes of a type. */
export interface Supertypes {
  readonly inset: readonly SymbolEntry[];
  readonly external: readonly { readonly name: string; readonly established: boolean }[];
}

/** True when a call with `callArity` arguments (`-1`: not countable) can reach `symbol`. */
export function arityAccepts(symbol: SymbolDecl, callArity: number): boolean {
  if (callArity < 0 || symbol.arity === undefined) return true;
  const minimum = symbol.minArity ?? (symbol.variadic === true ? Math.max(0, symbol.arity - 1) : symbol.arity);
  return callArity >= minimum && (symbol.variadic === true || callArity <= symbol.arity);
}

/** Bound of the memo of member lookups; it is cleared when it is full. */
const MAX_LOOKUP_CACHE = 100_000;

function compareEntries(left: SymbolEntry, right: SymbolEntry): number {
  const a = entryKey(left);
  const b = entryKey(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Supertype graph over a symbol index. */
export class Hierarchy {
  private readonly direct = new Map<string, Supertypes>();
  private readonly reachable = new Map<string, SymbolEntry[][]>();
  private readonly lookups = new Map<string, Selection>();

  constructor(private readonly index: SymbolIndex) {}

  /** The direct supertypes of `entry`, resolved in the scope of its file. */
  supertypesOf(entry: SymbolEntry): Supertypes {
    const key = entryKey(entry);
    const cached = this.direct.get(key);
    if (cached !== undefined) return cached;
    const inset: SymbolEntry[] = [];
    const external: { name: string; established: boolean }[] = [];
    let counted = 0;
    for (const decl of entry.file.heritage) {
      if (decl.owner !== entry.symbol.qualifiedName) continue;
      counted += 1;
      if (counted > MAX_HERITAGE_PER_OWNER) break;
      const resolved = this.index.resolveTypeName(entry, decl.target);
      if (resolved.kind === "inset") {
        if (resolved.entry !== entry && !inset.includes(resolved.entry)) inset.push(resolved.entry);
      } else {
        external.push({ name: resolved.name, established: resolved.established });
      }
    }
    const result: Supertypes = { inset, external };
    this.direct.set(key, result);
    return result;
  }

  /**
   * The types reachable from `start`, grouped by distance (at most `MAX_HERITAGE_HOPS` hops, each type
   * once, so cycles end). Level 0 is `start` itself when `includeSelf` is true.
   */
  levels(start: SymbolEntry, includeSelf: boolean): SymbolEntry[][] {
    const memo = `${entryKey(start)}\u0000${includeSelf ? 1 : 0}`;
    const known = this.reachable.get(memo);
    if (known !== undefined) return known;
    const levels = this.computeLevels(start, includeSelf);
    this.reachable.set(memo, levels);
    return levels;
  }

  private computeLevels(start: SymbolEntry, includeSelf: boolean): SymbolEntry[][] {
    const levels: SymbolEntry[][] = [];
    const seen = new Set<string>([entryKey(start)]);
    let current: SymbolEntry[] = [start];
    if (includeSelf) levels.push(current);
    for (let hop = 0; hop < MAX_HERITAGE_HOPS; hop += 1) {
      const next: SymbolEntry[] = [];
      for (const entry of current) {
        for (const supertype of this.supertypesOf(entry).inset) {
          const key = entryKey(supertype);
          if (seen.has(key)) continue;
          seen.add(key);
          next.push(supertype);
        }
      }
      if (next.length === 0) break;
      next.sort(compareEntries);
      levels.push(next);
      current = next;
    }
    return levels;
  }

  /** Names of the supertypes outside the request that `start` reaches, nearest first. */
  externalAncestors(start: SymbolEntry): string[] {
    const names: string[] = [];
    for (const level of this.levels(start, true)) {
      for (const entry of level) {
        for (const external of this.supertypesOf(entry).external) {
          if (!names.includes(external.name)) names.push(external.name);
        }
      }
    }
    return names;
  }

  /**
   * Members named `name` that a call with `callArity` arguments can reach from `start`: the nearest
   * level of the supertype graph that has any wins, and a level may hold several (an ambiguity).
   * The answer is the number of them and the canonical first few; it is computed once per distinct
   * question, so many calls of one overloaded name cost one scan between them.
   */
  findMembers(start: SymbolEntry, name: string, callArity: number, includeSelf: boolean): Selection {
    return this.memoized(JSON.stringify(["m", entryKey(start), name, callArity, includeSelf]), () => {
      for (const level of this.levels(start, includeSelf)) {
        const found = new Map<string, SymbolEntry>();
        for (const type of level) {
          for (const member of this.index.membersOf(type.symbol.qualifiedName, name)) {
            if (member.symbol.isConstructor === true) continue;
            if (arityAccepts(member.symbol, callArity)) found.set(entryKey(member), member);
          }
        }
        if (found.size > 0) return selectFirst(found.values());
      }
      return NO_SELECTION;
    });
  }

  /** Constructors of `start` (or, when it has none, of its nearest supertype that has) for `callArity` arguments. */
  findConstructors(start: SymbolEntry, callArity: number): Selection {
    return this.memoized(JSON.stringify(["c", entryKey(start), callArity]), () => {
      for (const level of this.levels(start, true)) {
        const found: SymbolEntry[] = [];
        for (const type of level) {
          for (const member of this.index.allMembersOf(type.symbol.qualifiedName)) {
            if (member.symbol.isConstructor === true && arityAccepts(member.symbol, callArity)) found.push(member);
          }
        }
        if (found.length > 0) return selectFirst(found);
      }
      return NO_SELECTION;
    });
  }

  private memoized(key: string, compute: () => Selection): Selection {
    const known = this.lookups.get(key);
    if (known !== undefined) return known;
    const selection = compute();
    if (this.lookups.size >= MAX_LOOKUP_CACHE) this.lookups.clear();
    this.lookups.set(key, selection);
    return selection;
  }
}

/** INHERITS and IMPLEMENTS edges of every class, interface and trait of the request. */
export function emitHeritageEdges(index: SymbolIndex, builder: ResponseBuilder): void {
  for (const file of index.files) {
    if (builder.isTruncated || builder.isStopped) return;
    const counts = new Map<string, number>();
    const truncated = new Set<string>();
    for (const decl of file.heritage) {
      const owner = index.entryOf(file.path, decl.owner);
      if (owner === undefined || (owner.symbol.kind !== "Class" && owner.symbol.kind !== "Interface")) continue;
      const count = (counts.get(decl.owner) ?? 0) + 1;
      counts.set(decl.owner, count);
      if (count > MAX_HERITAGE_PER_OWNER) {
        if (!truncated.has(decl.owner)) {
          truncated.add(decl.owner);
          builder.addFactWarning(
            `${file.path}: INHERITS bases truncated: only the first ${MAX_HERITAGE_PER_OWNER} supertypes of ${boundedName(decl.owner)} were analyzed`,
          );
        }
        continue;
      }
      const from = index.refOf(owner);
      const position = { file, startLine: decl.line, endLine: decl.line };
      const resolved = index.resolveTypeName(owner, decl.target);
      if (resolved.kind === "inset") {
        const target = resolved.entry;
        if (target === owner) continue;
        const isInterface = target.symbol.kind === "Interface";
        const kind = decl.edge === "AUTO" ? (isInterface ? "IMPLEMENTS" : "INHERITS") : decl.edge;
        const guessed = decl.heuristic === true || (decl.edge === "AUTO" && !isInterface);
        const to = index.refOf(target);
        builder.addEdge(
          edgeFact(kind, from, to, guessed ? "heuristic" : "verified", position, "declared supertype found in the request", {
            ...(guessed
              ? {
                  ambiguity: {
                    candidates: [target.symbol.qualifiedName],
                    reason:
                      decl.heuristic === true
                        ? "the clause is only a delegation, not proof of the relation"
                        : "a bare supertype is assumed to be a class because the target is not an interface",
                  },
                }
              : {}),
          }),
        );
        continue;
      }
      const kind = decl.edge === "AUTO" ? "INHERITS" : decl.edge;
      builder.addEdge(
        edgeFact(kind, from, externalRef(resolved.name), "heuristic", position, "declared supertype outside the request", {
          ambiguity: {
            candidates: [boundedName(resolved.name)],
            reason: resolved.established
              ? "the supertype is imported from outside the request"
              : "the supertype is neither declared in the request nor imported (it may come from the default imports of the language)",
          },
        }),
      );
    }
  }
}
