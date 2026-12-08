/**
 * What a later registration of the same verb and path does to an earlier one. `RouteCollection::addToCollections` keys a route by its method and its domain and uri, so a later
 * registration replaces an earlier one (laravel/framework 12 and 13), whichever file it is in: the routes of a request are settled in the order the loaders place them.
 *
 * A route may not exist: it is registered under a condition, its router is not proven, its file is loaded where the reader is not sure it runs. Each such doubt is a guard, and a route has
 * the guards of the place that loads its file and its own. The later route replaces the earlier one for sure when it exists whenever the earlier one does: its guards are among the earlier
 * route's, and neither route is under a domain (the domain is a part of the key, so a route under a domain is another route). Then the earlier route is dropped. When the later route may
 * not exist, the earlier one may still be the one that serves the path, and stays as `heuristic`.
 * The doubt that all the routes of one place share (the code that loads the file is not in the request) is the same guard on both routes, so it does not keep the earlier route.
 */
import type { RouteDecl } from "../types.js";
import { compareRanks } from "./route-facts.js";

export const DUPLICATE_REASON = "the verb and path are registered more than once, and the later registration replaces the earlier one";
/** Why the routes that two places of the application register at the same verb and path are not sure: which of the places runs last is not known. */
export const ORDER_REASON = "the verb and path are registered by two places that run on their own (a service provider, the withRouting callback), and the order in which they run is not known";

/** Most routes of one verb and path that are compared pairwise; more than that are all left in place as `heuristic`. */
const MAX_SAME_KEY = 256;

/** A route in the order of its registration, with the doubts that its existence rests on. */
export interface Slot {
  readonly route: RouteDecl;
  readonly guards: ReadonlySet<string>;
  /** True when the route is registered under a domain. */
  readonly domain: boolean;
}

/** What `settleSlots` decided for each slot, in the order of the slots. */
export interface Settled {
  readonly dropped: boolean[];
  readonly doubtful: boolean[];
  /** The routes that stay doubtful because another place of the application registers the same verb and path in an order that is not known. */
  readonly crossed: boolean[];
}

/** A slot with the place that registers it (`container`) and its order in that place. */
export interface PlacedSlot extends Slot {
  readonly container: string;
  readonly rank: readonly number[];
}

function isSubset(inner: ReadonlySet<string>, outer: ReadonlySet<string>): boolean {
  if (inner.size > outer.size) return false;
  for (const guard of inner) if (!outer.has(guard)) return false;
  return true;
}

/** The key of a route in the route collection of one place: the verb and the path. */
export function keyOf(route: RouteDecl): string {
  return `${route.verb} ${route.path}`;
}

/** Settles the slots of one place, which are in the order of their registration. */
export function settleSlots(slots: readonly Slot[]): Settled {
  const dropped = slots.map(() => false);
  const doubtful = slots.map(() => false);
  const byKey = new Map<string, number[]>();
  const byPath = new Map<string, Set<string>>();
  slots.forEach((slot, index) => {
    if (slot.route.framework !== "laravel") return;
    const key = keyOf(slot.route);
    const list = byKey.get(key) ?? [];
    list.push(index);
    byKey.set(key, list);
    const verbs = byPath.get(slot.route.path) ?? new Set<string>();
    verbs.add(slot.route.verb);
    byPath.set(slot.route.path, verbs);
  });
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    if (list.length > MAX_SAME_KEY) {
      for (const index of list) doubtful[index] = true;
      continue;
    }
    for (let at = 0; at < list.length - 1; at += 1) {
      const earlier = slots[list[at] as number] as Slot;
      let replaced = false;
      for (let next = list.length - 1; next > at && !replaced; next -= 1) {
        const later = slots[list[next] as number] as Slot;
        replaced = !earlier.domain && !later.domain && isSubset(later.guards, earlier.guards);
      }
      if (replaced) {
        dropped[list[at] as number] = true;
        continue;
      }
      doubtful[list[at] as number] = true;
      // A route under a domain is another route than one without: neither is sure to be the one that serves the path.
      for (let next = at + 1; next < list.length; next += 1) {
        if (earlier.domain || (slots[list[next] as number] as Slot).domain) doubtful[list[next] as number] = true;
      }
    }
  }
  // `any` registers every verb, so an `any` and a verb route on one path replace each other for that verb only: both stay.
  slots.forEach((slot, index) => {
    const verbs = byPath.get(slot.route.path);
    if (slot.route.framework === "laravel" && verbs !== undefined && verbs.size > 1 && verbs.has("ANY")) doubtful[index] = true;
  });
  return { dropped, doubtful, crossed: slots.map(() => false) };
}

/** The route with the doubt of a settled duplicate, when it was sure. */
export function withDuplicateDoubt(route: RouteDecl, reason = DUPLICATE_REASON): RouteDecl {
  return route.classification === "verified" ? { ...route, classification: "heuristic", doubt: reason } : route;
}

/**
 * Settles the routes of every place of the request. The routes of one place (`container`) are settled in the order of their ranks; the order of two places is not known, so a verb and
 * path that two places register stays doubtful in both. The work is linear in the number of routes plus the sort of each place, and `pay` is asked for it (one step per route for the
 * grouping, one for the ordering of the places and one for the comparison of the places); once it answers false the settlement is `cut`: nothing is dropped, and the caller makes every route
 * `heuristic` (a verb and path that a route that was not compared may register replaces an earlier one).
 */
export function settleAll(slots: readonly PlacedSlot[], pay: (steps: number) => boolean = () => true): Settled & { readonly cut: boolean } {
  const dropped = slots.map(() => false);
  const doubtful = slots.map(() => false);
  const crossed = slots.map(() => false);
  const cutResult = { dropped: slots.map(() => false), doubtful: slots.map(() => true), crossed, cut: true };
  if (!pay(slots.length)) return cutResult;
  const containers = new Map<string, number[]>();
  slots.forEach((slot, index) => {
    const list = containers.get(slot.container);
    if (list === undefined) containers.set(slot.container, [index]);
    else list.push(index);
  });
  const kept: number[] = [];
  for (const indices of containers.values()) {
    if (!pay(indices.length)) return cutResult;
    const ordered = [...indices].sort((first, second) => compareRanks((slots[first] as PlacedSlot).rank, (slots[second] as PlacedSlot).rank) || first - second);
    const inner = settleSlots(ordered.map((index) => slots[index] as Slot));
    ordered.forEach((index, at) => {
      if (inner.dropped[at] === true) dropped[index] = true;
      else {
        kept.push(index);
        if (inner.doubtful[at] === true) doubtful[index] = true;
      }
    });
  }
  if (!pay(kept.length)) return cutResult;
  const placesOfKey = new Map<string, Set<string>>();
  const placesOfPath = new Map<string, Set<string>>();
  const verbsOfPath = new Map<string, Set<string>>();
  for (const index of kept) {
    const { route, container } = slots[index] as PlacedSlot;
    if (route.framework !== "laravel") continue;
    for (const [map, key] of [[placesOfKey, keyOf(route)], [placesOfPath, route.path]] as const) map.set(key, (map.get(key) ?? new Set<string>()).add(container));
    verbsOfPath.set(route.path, (verbsOfPath.get(route.path) ?? new Set<string>()).add(route.verb));
  }
  for (const index of kept) {
    const { route } = slots[index] as PlacedSlot;
    if (route.framework !== "laravel") continue;
    const shared = (placesOfKey.get(keyOf(route))?.size ?? 0) > 1 || ((placesOfPath.get(route.path)?.size ?? 0) > 1 && (verbsOfPath.get(route.path)?.has("ANY") ?? false));
    if (shared) {
      doubtful[index] = true;
      crossed[index] = true;
    }
  }
  return { dropped, doubtful, crossed, cut: false };
}

/** The slots of a place with the routes that stay, and the routes that the settlement made doubtful marked so. */
export function applySettled(slots: readonly Slot[]): RouteDecl[] {
  const settled = settleSlots(slots);
  const kept: RouteDecl[] = [];
  slots.forEach((slot, index) => {
    if (settled.dropped[index] === true) return;
    kept.push(settled.doubtful[index] === true ? withDuplicateDoubt(slot.route) : slot.route);
  });
  return kept;
}

/** The routes of one file, which is read on its own: a route that has a doubt of its own (a condition, a facade that is not proven) exists only when that doubt is resolved, so it is guarded by it. */
export function settle(routes: readonly RouteDecl[], domainRoutes: ReadonlySet<RouteDecl>): RouteDecl[] {
  return applySettled(
    routes.map((route, index) => ({
      route,
      guards: route.doubt === undefined ? new Set<string>() : new Set([`own:${String(index)}`]),
      domain: domainRoutes.has(route),
    })),
  );
}
