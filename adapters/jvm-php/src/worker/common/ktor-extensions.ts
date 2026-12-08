/**
 * Ktor routes that are written in a `Route` or `Routing` extension function (Kotlin). Such a function holds routes relative to the place it
 * is called from: `fun Route.items() { get("/items") { } }` called in `route("/api") { items() }` registers `/api/items`. The prefix is the
 * one of the call, so it is settled with the whole request: a function that no read routing block calls has no known prefix, and its
 * routes are not emitted (unknown is not a value), with a warning. A call by name reaches the function of that name when exactly one
 * file of the request declares an extension function of that name that holds routes; a name declared in two files is ambiguous.
 */
import type { OutlineFile, RouteCall, RouteDecl } from "../types.js";
import { joinRoutePaths } from "./annotation-evidence.js";

/** Most prefixes kept for one extension function: a function mounted in more places than this is not followed past them. */
const MAX_PREFIXES = 64;
/** Longest path an extension route is given. */
const MAX_PATH_CHARS = 2_048;

interface Prefix {
  readonly path: string;
  readonly classification: "verified" | "heuristic";
}

interface Call extends RouteCall {
  readonly file: OutlineFile;
}

export interface ExtensionRoutes {
  readonly routes: { readonly file: OutlineFile; readonly route: RouteDecl }[];
  readonly warnings: { readonly file: OutlineFile; readonly text: string }[];
}

/** The routes of the extension functions of the request, with the prefixes of the routing blocks that call them. */
export function ktorExtensionRoutes(files: readonly OutlineFile[]): ExtensionRoutes {
  const result: ExtensionRoutes = { routes: [], warnings: [] };
  const held = new Map<string, { readonly file: OutlineFile; readonly route: RouteDecl }[]>();
  const calls = new Map<string, Call[]>();
  for (const file of files) {
    if (file.language !== "kotlin") continue;
    for (const route of file.routes) {
      if (route.via === undefined) continue;
      const list = held.get(route.via) ?? [];
      list.push({ file, route });
      held.set(route.via, list);
    }
    for (const call of file.routeCalls ?? []) {
      const list = calls.get(call.name) ?? [];
      list.push({ ...call, file });
      calls.set(call.name, list);
    }
  }
  if (held.size === 0) return result;
  const memo = new Map<string, readonly Prefix[]>();
  const open = new Set<string>();
  const prefixesOf = (name: string): readonly Prefix[] => {
    const known = memo.get(name);
    if (known !== undefined) return known;
    // A function that reaches itself has no prefix from that way round.
    if (open.has(name)) return [];
    open.add(name);
    const found = new Map<string, Prefix>();
    for (const call of calls.get(name) ?? []) {
      if (call.file.unreadable === true) continue;
      const outer = call.via === undefined ? [{ path: "", classification: "verified" as const }] : prefixesOf(call.via);
      for (const above of outer) {
        if (found.size >= MAX_PREFIXES) break;
        const path = joinRoutePaths(above.path, call.prefix);
        if (path.length > MAX_PATH_CHARS) continue;
        const classification = above.classification === "verified" && call.classification === "verified" ? "verified" : "heuristic";
        const before = found.get(path);
        if (before === undefined || (before.classification === "heuristic" && classification === "verified")) found.set(path, { path, classification });
      }
    }
    open.delete(name);
    const list = [...found.values()];
    memo.set(name, list);
    return list;
  };
  for (const [name, routes] of held) {
    const first = routes[0];
    if (first === undefined) continue;
    const declaring = new Set(routes.map((entry) => entry.file.path));
    if (declaring.size > 1) {
      result.warnings.push({ file: first.file, text: `the extension function ${name} is declared in more than one file, so the prefix of its routes is not known and they were not emitted` });
      continue;
    }
    const prefixes = prefixesOf(name);
    if (prefixes.length === 0) {
      result.warnings.push({ file: first.file, text: `no routing block that was read calls the extension function ${name}, so the prefix of its ${String(routes.length)} route(s) is not known and they were not emitted` });
      continue;
    }
    for (const { file, route } of routes) {
      if (file.unreadable === true) continue;
      const { via, ...rest } = route;
      void via;
      for (const prefix of prefixes) {
        const path = joinRoutePaths(prefix.path, route.path);
        if (path.length > MAX_PATH_CHARS) continue;
        result.routes.push({ file, route: { ...rest, path, classification: route.classification === "verified" && prefix.classification === "verified" ? "verified" : "heuristic" } });
      }
    }
  }
  return result;
}
