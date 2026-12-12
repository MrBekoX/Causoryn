/**
 * Ktor routes that are written in a `Route` or `Routing` extension function (Kotlin). Such a function holds routes relative to the place it
 * is called from: `fun Route.items() { get("/items") { } }` called in `route("/api") { items() }` registers `/api/items`. The prefix is the
 * one of the call, so it is settled with the whole request: a function that no read routing block calls has no known prefix, and its
 * routes are not emitted (unknown is not a value), with a warning. A call by name reaches the function of that name when exactly one
 * file of the request declares an extension function of that name that holds routes; a name declared in two files is ambiguous.
 */
import type { AccessLevel, OutlineFile, RouteCall, RouteDecl } from "../types.js";
import { joinRoutePaths } from "./annotation-evidence.js";
import { associatedWithMain, moduleOf } from "./source-sets.js";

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

interface DeclaredExtension {
  readonly key: string;
  readonly name: string;
  readonly file: OutlineFile;
  readonly access: AccessLevel | undefined;
  readonly routes: RouteDecl[];
}

export interface ExtensionRoutes {
  readonly routes: { readonly file: OutlineFile; readonly route: RouteDecl }[];
  readonly warnings: { readonly file: OutlineFile; readonly text: string }[];
}

function sameModule(a: string, b: string): boolean {
  if (a === b) return true;
  const left = moduleOf(a);
  const right = moduleOf(b);
  if (left === undefined || right === undefined) return true;
  if (left.prefix !== right.prefix) return false;
  return left.set === right.set || (associatedWithMain(left.set) && associatedWithMain(right.set));
}

/** True when `callFile` can resolve `ext` by Kotlin package, import, and visibility rules. */
function extensionVisibleTo(callFile: OutlineFile, ext: DeclaredExtension): boolean {
  if (ext.access === "private") return callFile.path === ext.file.path;
  if (ext.access === "internal" && !sameModule(callFile.path, ext.file.path)) return false;
  if (callFile.path === ext.file.path || callFile.namespace === ext.file.namespace) return true;
  const fqn = ext.file.namespace === "" ? ext.name : `${ext.file.namespace}.${ext.name}`;
  return callFile.imports.some(
    (decl) =>
      (decl.form === "type" && decl.target === fqn && (decl.alias === undefined || decl.alias === ext.name)) ||
      (decl.form === "wildcard" && decl.target === ext.file.namespace),
  );
}

/** The routes of the extension functions of the request, with the prefixes of the routing blocks that call them. */
export function ktorExtensionRoutes(files: readonly OutlineFile[]): ExtensionRoutes {
  const result: ExtensionRoutes = { routes: [], warnings: [] };
  const byKey = new Map<string, DeclaredExtension>();
  const byName = new Map<string, DeclaredExtension[]>();
  const calls = new Map<string, Call[]>();
  const ensureExtension = (file: OutlineFile, name: string, access: AccessLevel | undefined): DeclaredExtension => {
    const key = `${file.path}\u0000${name}`;
    let ext = byKey.get(key);
    if (ext === undefined) {
      ext = { key, name, file, access, routes: [] };
      byKey.set(key, ext);
      const named = byName.get(name) ?? [];
      named.push(ext);
      byName.set(name, named);
    }
    return ext;
  };
  for (const file of files) {
    if (file.language !== "kotlin") continue;
    for (const route of file.routes) {
      if (route.via === undefined) continue;
      ensureExtension(file, route.via, route.viaAccess).routes.push(route);
    }
    for (const call of file.routeCalls ?? []) {
      if (call.via !== undefined) ensureExtension(file, call.via, call.viaAccess);
      const list = calls.get(call.name) ?? [];
      list.push({ ...call, file });
      calls.set(call.name, list);
    }
  }
  if (byKey.size === 0) return result;
  const ambiguous = new Set<string>();
  const callersOf = new Map<string, Call[]>();
  for (const [name, list] of calls) {
    const candidates = byName.get(name);
    if (candidates === undefined) continue;
    for (const call of list) {
      const visible = candidates.filter((ext) => extensionVisibleTo(call.file, ext));
      if (visible.length === 1) {
        const target = visible[0] as DeclaredExtension;
        const hits = callersOf.get(target.key) ?? [];
        hits.push(call);
        callersOf.set(target.key, hits);
      } else if (visible.length > 1) {
        for (const ext of visible) ambiguous.add(ext.key);
      }
    }
  }
  const memo = new Map<string, readonly Prefix[]>();
  const open = new Set<string>();
  const prefixesOf = (ext: DeclaredExtension): readonly Prefix[] => {
    if (ambiguous.has(ext.key)) return [];
    const known = memo.get(ext.key);
    if (known !== undefined) return known;
    if (open.has(ext.key)) return [];
    open.add(ext.key);
    const found = new Map<string, Prefix>();
    for (const call of callersOf.get(ext.key) ?? []) {
      if (call.file.unreadable === true) continue;
      const outer =
        call.via === undefined
          ? [{ path: "", classification: "verified" as const }]
          : (() => {
              const callerExt = byKey.get(`${call.file.path}\u0000${call.via}`);
              return callerExt === undefined ? [] : prefixesOf(callerExt);
            })();
      for (const above of outer) {
        if (found.size >= MAX_PREFIXES) break;
        const path = joinRoutePaths(above.path, call.prefix);
        if (path.length > MAX_PATH_CHARS) continue;
        const classification = above.classification === "verified" && call.classification === "verified" ? "verified" : "heuristic";
        const before = found.get(path);
        if (before === undefined || (before.classification === "heuristic" && classification === "verified")) found.set(path, { path, classification });
      }
    }
    open.delete(ext.key);
    const list = [...found.values()];
    memo.set(ext.key, list);
    return list;
  };
  const warnedAmbiguous = new Set<string>();
  for (const ext of byKey.values()) {
    if (ext.routes.length === 0) continue;
    if (ambiguous.has(ext.key)) {
      if (!warnedAmbiguous.has(ext.name)) {
        warnedAmbiguous.add(ext.name);
        result.warnings.push({ file: ext.file, text: `the extension function ${ext.name} is declared in more than one file, so the prefix of its routes is not known and they were not emitted` });
      }
      continue;
    }
    const prefixes = prefixesOf(ext);
    if (prefixes.length === 0) {
      result.warnings.push({ file: ext.file, text: `no routing block that was read calls the extension function ${ext.name}, so the prefix of its ${String(ext.routes.length)} route(s) is not known and they were not emitted` });
      continue;
    }
    for (const route of ext.routes) {
      if (ext.file.unreadable === true) continue;
      const { via, viaAccess, ...rest } = route;
      void via;
      void viaAccess;
      for (const prefix of prefixes) {
        const path = joinRoutePaths(prefix.path, route.path);
        if (path.length > MAX_PATH_CHARS) continue;
        result.routes.push({ file: ext.file, route: { ...rest, path, classification: route.classification === "verified" && prefix.classification === "verified" ? "verified" : "heuristic" } });
      }
    }
  }
  return result;
}
