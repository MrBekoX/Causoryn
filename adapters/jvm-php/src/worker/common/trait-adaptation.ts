/**
 * Exact PHP trait adaptation detection across a supertype graph, memoized without the
 * conservative 512-node scan cap used for `Reach.adapted` doubt reporting.
 *
 * Charges each visited node to the request work budget and caches every ancestor on
 * any witness path to an adapted node (as well as all visited nodes when unadapted),
 * keeping repeated queries across deep chains O(N) amortized.
 */
import type { Supertypes } from "./supertypes.js";
import { entryKey, type SymbolEntry } from "./symbols.js";

function store(cache: Map<string, boolean>, maxEntries: number, key: string, value: boolean): boolean {
  if (cache.size >= maxEntries) cache.clear();
  cache.set(key, value);
  return value;
}

/** True when `start` or any reachable supertype carries a PHP trait adaptation block (`use T { ... }`). */
export function hasRealAdaptation(
  supertypesOf: (entry: SymbolEntry) => Supertypes,
  budget: { charge(steps?: number): boolean },
  cache: Map<string, boolean>,
  maxEntries: number,
  start: SymbolEntry,
): boolean {
  const key = entryKey(start);
  const known = cache.get(key);
  if (known !== undefined) return known;
  const direct = supertypesOf(start);
  if (direct.adapted) return store(cache, maxEntries, key, true);
  let allFalse = direct.inset.length > 0;
  for (const parent of direct.inset) {
    const parentKnown = cache.get(entryKey(parent));
    if (parentKnown === true) return store(cache, maxEntries, key, true);
    if (parentKnown !== false) allFalse = false;
  }
  if (allFalse || direct.inset.length === 0) return store(cache, maxEntries, key, false);
  const seen = new Set<string>([key]);
  const parentOf = new Map<string, string>();
  const queue: SymbolEntry[] = [];
  for (const next of direct.inset) {
    const nextKey = entryKey(next);
    if (seen.has(nextKey)) continue;
    seen.add(nextKey);
    parentOf.set(nextKey, key);
    queue.push(next);
  }
  let witness: string | undefined;
  for (let at = 0; at < queue.length; at += 1) {
    const cur = queue[at] as SymbolEntry;
    const curKey = entryKey(cur);
    const cached = cache.get(curKey);
    if (cached === true) {
      witness = curKey;
      break;
    }
    if (cached === false) continue;
    if (!budget.charge()) return true;
    const sup = supertypesOf(cur);
    if (sup.adapted) {
      witness = curKey;
      break;
    }
    for (const next of sup.inset) {
      const nextKey = entryKey(next);
      if (seen.has(nextKey)) continue;
      seen.add(nextKey);
      parentOf.set(nextKey, curKey);
      queue.push(next);
    }
  }
  if (witness !== undefined) {
    for (let node: string | undefined = witness; node !== undefined; node = parentOf.get(node)) store(cache, maxEntries, node, true);
    return true;
  }
  for (const visited of seen) store(cache, maxEntries, visited, false);
  return false;
}
