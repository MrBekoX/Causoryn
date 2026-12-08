/**
 * The routes of a routes file placed in the context of one loader: the prefix, the namespace and the doubt that the code which loads the file gives them (`loader-finish.ts` joins the files,
 * this module does the arithmetic of one placement).
 */
import { boundedQualifiedName } from "../names.js";
import type { LoadSite, RouteDecl, RouteExtras, RouteHandler } from "../types.js";
import { joinPath } from "./route-args.js";
import { alwaysExists, originOfExtras, type Origin } from "./route-facts.js";
import { placeStringHandler } from "./route-handlers.js";
import type { PlacedSlot } from "./route-order.js";

/** What the code that loads a file gives its routes. */
export interface Instance {
  readonly prefix: string;
  readonly namespace: string | undefined;
  readonly handlerUnknown: boolean;
  readonly doubt: string | undefined;
  readonly verified: boolean;
  /** The doubts that the existence of the file's routes rests on (a condition around a load, a provider that may not run); a later route replaces an earlier one only when it has no guard that the earlier one lacks. */
  readonly guards: ReadonlySet<string>;
  /** The place that runs the load (`app:<file>`, `provider:<class>`; empty when the request holds no loader) and the order of the load in it. */
  readonly container: string;
  readonly rank: readonly number[];
}

export const ROOT_INSTANCE: Instance = { prefix: "/", namespace: undefined, handlerUnknown: false, doubt: undefined, verified: true, guards: new Set<string>(), container: "", rank: [] };

/** `RouteGroup::formatNamespace`: the namespace of the loader goes in front of a relative one, an absolute one replaces it. */
export function behind(outer: string | undefined, own: string | undefined, absolute: boolean): string | undefined {
  if (own === undefined) return outer;
  const trimmed = own.replace(/^\\+|\\+$/gu, "");
  return outer === undefined || absolute || own.startsWith("\\") ? trimmed : `${outer}\\${trimmed}`;
}

/** What a place that runs on its own does with a load: where in the order of its container the load runs, and why it may not run. */
export interface Run {
  readonly container: string;
  readonly rank: readonly number[];
  readonly doubt?: string;
  readonly guard?: string;
}

function build(outer: Instance, site: LoadSite, key: string, unsure: string | undefined, container: string, rank: readonly number[]): Instance {
  const guards = new Set(outer.guards);
  if (site.doubt !== undefined) guards.add(`site:${key}`);
  if (unsure !== undefined) guards.add("root-guess");
  return {
    prefix: joinPath([outer.prefix, site.prefix]),
    namespace: behind(outer.namespace, site.namespace, site.namespaceAbsolute),
    handlerUnknown: outer.handlerUnknown || site.handlerUnknown,
    doubt: outer.doubt ?? site.doubt ?? unsure,
    verified: outer.verified && site.verified && unsure === undefined,
    guards,
    container,
    rank,
  };
}

/** The context of a file that `site` loads from a place that has the context `outer`; `unsure` is the reason when the load is not proven by the files the request holds, `key` names the site. */
export function compose(outer: Instance, site: LoadSite, key: string, unsure?: string): Instance {
  return build(outer, site, key, unsure, outer.container, [...outer.rank, site.line]);
}

/** The context of a file that a place that runs on its own loads (`run` says where, and whether it runs for sure). */
export function composeRoot(site: LoadSite, key: string, run: Run, unsure?: string): Instance {
  const outer: Instance = run.doubt === undefined ? ROOT_INSTANCE : { ...ROOT_INSTANCE, verified: false, doubt: run.doubt, guards: new Set(run.guard === undefined ? [] : [run.guard]) };
  return build(outer, site, key, unsure, run.container, run.rank);
}

function boundHandler(handler: RouteHandler): RouteHandler {
  return handler.kind === "member" ? { kind: "member", typeName: boundedQualifiedName(handler.typeName), member: boundedQualifiedName(handler.member) } : handler;
}

/** The route placed in the context of one loader, or `undefined` when its handler cannot be placed there. */
function place(extra: RouteExtras, instance: Instance, unreadable: boolean): RouteDecl | undefined {
  const base = extra.route;
  let handler = base.handler;
  if (extra.uses !== undefined) {
    if (instance.handlerUnknown) return undefined;
    const placed = placeStringHandler(extra.uses, behind(instance.namespace, extra.namespace, extra.namespaceAbsolute));
    if (placed.kind !== "handler") return undefined;
    handler = boundHandler(placed.handler);
  }
  const sure = base.classification === "verified" && instance.verified;
  // A file with a part that was not read has no route that is kept for a reason of the loader: only a route whose own reader capped it stays (`common/routes.ts`).
  const doubt = base.doubt ?? (unreadable ? undefined : instance.doubt);
  const { handler: _unused, doubt: _doubt, ...rest } = base;
  return {
    ...rest,
    // The names of the facts that the reader kept are bounded already; the prefix in front of a path and the namespace in front of a class are new text, bounded here like every other name.
    path: boundedQualifiedName(joinPath([instance.prefix, base.path])),
    ...(handler === undefined ? {} : { handler }),
    classification: sure ? "verified" : "heuristic",
    ...(doubt === undefined ? {} : { doubt }),
  };
}

/** What one placed route costs of the work budget of the request. */
export const ROUTE_COST = 5;

/** A route placed for the settlement of the request: with the guards of its place, and where it runs. */
export interface Placement {
  readonly slots: PlacedSlot[];
  readonly skipped: number;
  readonly cut: boolean;
}

/**
 * The routes of the file `file` in the context of each loader that loads it, in the form that the settlement of the request takes (`route-order.ts`). `pay` answers false once the work budget or the
 * deadline of the request is spent: the file then has no placed route at all (a later registration of the same verb and path replaces an earlier one, so a part of the file's routes would say
 * what is not true).
 */
export function expand(file: string, extras: readonly RouteExtras[], instances: readonly Instance[], unreadable: boolean, pay: (steps: number) => boolean): Placement {
  const slots: PlacedSlot[] = [];
  let skipped = 0;
  for (const instance of instances) {
    for (const [index, extra] of extras.entries()) {
      // A route of code that runs on its own (the closure of `then:`, the health route) is placed where that code runs (`expandOwn`), never under the file that holds it.
      if (originOfExtras(extra) !== undefined) continue;
      if (!pay(ROUTE_COST)) return { slots: [], skipped, cut: true };
      const placed = place(extra, instance, unreadable);
      if (placed === undefined) {
        skipped += 1;
        continue;
      }
      const guards = new Set(instance.guards);
      if (extra.route.doubt !== undefined) guards.add(`own:${file}:${String(index)}`);
      slots.push({ route: placed, guards, domain: extra.domain, container: instance.container, rank: [...instance.rank, extra.route.line, index] });
    }
  }
  return { slots, skipped, cut: false };
}

/** The routes that a file registers in code that runs on its own, placed where that code runs: `runsOf` says where, and whether it runs for sure. */
export function expandOwn(file: string, extras: readonly RouteExtras[], runsOf: (origin: Origin) => readonly Run[], unreadable: boolean, pay: (steps: number) => boolean): Placement {
  const slots: PlacedSlot[] = [];
  let skipped = 0;
  for (const [index, extra] of extras.entries()) {
    const origin = originOfExtras(extra);
    if (origin === undefined) continue;
    for (const run of runsOf(origin)) {
      if (!pay(ROUTE_COST)) return { slots: [], skipped, cut: true };
      const guards = new Set(run.guard === undefined ? [] : [run.guard]);
      const instance: Instance = { ...ROOT_INSTANCE, container: run.container, rank: run.rank, guards, ...(run.doubt === undefined ? {} : { verified: false, doubt: run.doubt }) };
      const placed = place(extra, instance, unreadable);
      if (placed === undefined) {
        skipped += 1;
        continue;
      }
      if (extra.route.doubt !== undefined && !alwaysExists(extra)) guards.add(`own:${file}:${String(index)}`);
      slots.push({ route: placed, guards, domain: extra.domain, container: run.container, rank: [...run.rank, index] });
    }
  }
  return { slots, skipped, cut: false };
}
