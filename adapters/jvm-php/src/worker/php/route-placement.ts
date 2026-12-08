/**
 * The routes of a routes file placed in the context of one loader: the prefix, the namespace and the doubt that the code which loads the file gives them (`loader-finish.ts` joins the files,
 * this module does the arithmetic of one placement).
 */
import { boundedQualifiedName } from "../names.js";
import type { LoadSite, RouteDecl, RouteExtras, RouteHandler } from "../types.js";
import { joinPath } from "./route-args.js";
import { placeStringHandler } from "./route-handlers.js";
import { settle } from "./routes.js";

/** What the code that loads a file gives its routes. */
export interface Instance {
  readonly prefix: string;
  readonly namespace: string | undefined;
  readonly handlerUnknown: boolean;
  readonly doubt: string | undefined;
  readonly verified: boolean;
}

export const ROOT_INSTANCE: Instance = { prefix: "/", namespace: undefined, handlerUnknown: false, doubt: undefined, verified: true };

/** `RouteGroup::formatNamespace`: the namespace of the loader goes in front of a relative one, an absolute one replaces it. */
export function behind(outer: string | undefined, own: string | undefined, absolute: boolean): string | undefined {
  if (own === undefined) return outer;
  const trimmed = own.replace(/^\\+|\\+$/gu, "");
  return outer === undefined || absolute || own.startsWith("\\") ? trimmed : `${outer}\\${trimmed}`;
}

/** The context of a file that `site` loads from a place that has the context `outer`; `unsure` is the reason when the load is not proven by the files the request holds. */
export function compose(outer: Instance, site: LoadSite, unsure?: string): Instance {
  return {
    prefix: joinPath([outer.prefix, site.prefix]),
    namespace: behind(outer.namespace, site.namespace, site.namespaceAbsolute),
    handlerUnknown: outer.handlerUnknown || site.handlerUnknown,
    doubt: outer.doubt ?? site.doubt ?? unsure,
    verified: outer.verified && site.verified && unsure === undefined,
  };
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

/**
 * The routes of a file in the context of each loader that loads it. `pay` answers false once the work budget or the deadline of the request is spent: the file then has no placed route at all
 * (a later registration of the same verb and path replaces an earlier one, so a part of the file's routes would say what is not true).
 */
export function expand(
  extras: readonly RouteExtras[],
  instances: readonly Instance[],
  unreadable: boolean,
  pay: (steps: number) => boolean,
): { routes: RouteDecl[]; skipped: number; cut: boolean } {
  const routes: RouteDecl[] = [];
  const domain = new Set<RouteDecl>();
  let skipped = 0;
  for (const instance of instances) {
    for (const extra of extras) {
      if (!pay(ROUTE_COST)) return { routes: [], skipped, cut: true };
      const placed = place(extra, instance, unreadable);
      if (placed === undefined) skipped += 1;
      else {
        routes.push(placed);
        if (extra.domain) domain.add(placed);
      }
    }
  }
  return { routes: settle(routes, domain), skipped, cut: false };
}
