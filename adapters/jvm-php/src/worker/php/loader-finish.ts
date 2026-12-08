/**
 * The step that runs once every file of a request has been read: it gives each Laravel routes file the prefix, the namespace and the verified-ness of the code that loads it. Laravel
 * registers the routes of a file inside the group that loaded it (`RouteFileRegistrar`, `Router::group` -> `loadRoutes`), and `routes/web.php`, `routes/api.php` and the others get their
 * position from `bootstrap/app.php` (`withRouting`), from a service provider (`$this->routes(...)`) or from a `Route::...->group(<path>)` in another routes file; the outline of one file
 * cannot see any of that, so the reader keeps for each file what it found (`route-loads.ts`) and this step joins them:
 * - the places that load a file on their own are the roots (`bootstrap/app.php`, the closure a loader runs, a method a provider runs); a file is loaded with the context of each place that
 *   loads it, so a file that is loaded twice is registered twice, and a file that `require`s another gives it its own position;
 * - when the request holds code that loads routes files, only the files that it loads are routes files: a file of a `routes` directory that no place loads is not emitted, and says so;
 * - when it holds none, `routes/web.php` is read as the stock loader reads it (no prefix) but not for sure, and any other file of a `routes` directory is not emitted;
 * - the project root of `base_path(...)` is the directory that holds `bootstrap` or `app` (the nearest one above the file that writes the path).
 * The step is optional for a language support (`finish`); a request that is not given to it keeps the routes each file read on its own.
 */
import path from "node:path";
import type { OutlineFile, RouteDecl } from "../types.js";
import { placeStringHandler } from "./route-handlers.js";
import { joinPath } from "./route-args.js";
import { isRoutesDirFile, isWebRoutesFile, takeFacts, type FileFacts, type LoadSite, type RouteExtras } from "./route-loads.js";
import { LOADED_FILE_WARNING, settle } from "./routes.js";

/** The reason of a route of `routes/web.php` in a request that holds no loader. */
export const NO_LOADER_REASON = "the code that loads routes files (bootstrap/app.php, a service provider) is not in the request; the stock loader gives routes/web.php no prefix";

/** Most contexts one file is loaded in, and most hops of a file that loads a file that loads a file. */
const MAX_INSTANCES = 32;
const MAX_DEPTH = 8;

/** What the code that loads a file gives its routes. */
interface Instance {
  readonly prefix: string;
  readonly namespace: string | undefined;
  readonly handlerUnknown: boolean;
  readonly doubt: string | undefined;
  readonly verified: boolean;
}

const ROOT_INSTANCE: Instance = { prefix: "/", namespace: undefined, handlerUnknown: false, doubt: undefined, verified: true };

/** `RouteGroup::formatNamespace`: the namespace of the loader goes in front of a relative one, an absolute one replaces it. */
function behind(outer: string | undefined, own: string | undefined, absolute: boolean): string | undefined {
  if (own === undefined) return outer;
  const trimmed = own.replace(/^\\+|\\+$/gu, "");
  return outer === undefined || absolute || own.startsWith("\\") ? trimmed : `${outer}\\${trimmed}`;
}

function compose(outer: Instance, site: LoadSite): Instance {
  return {
    prefix: joinPath([outer.prefix, site.prefix]),
    namespace: behind(outer.namespace, site.namespace, site.namespaceAbsolute),
    handlerUnknown: outer.handlerUnknown || site.handlerUnknown,
    doubt: outer.doubt ?? site.doubt,
    verified: outer.verified && site.verified,
  };
}

/** The directories of the request: every directory a file is in, and their parents. */
function directoriesOf(paths: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const file of paths) {
    for (let dir = path.posix.dirname(file); dir !== "." && dir !== "" && !found.has(dir); dir = path.posix.dirname(dir)) found.add(dir);
  }
  return found;
}

/** The project root for a file: the nearest directory above it (the workspace root last) that holds `bootstrap` or `app`. */
function rootFor(file: string, dirs: ReadonlySet<string>): string {
  for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
    const base = dir === "." ? "" : dir;
    if (dirs.has(base === "" ? "bootstrap" : `${base}/bootstrap`) || dirs.has(base === "" ? "app" : `${base}/app`)) return base;
    if (base === "") return "";
  }
}

function joined(root: string, rest: string): string {
  return root === "" ? rest : `${root}/${rest}`;
}

/** The index of the file a site loads, among the files of the request. */
function targetIndex(site: LoadSite, from: string, indexOf: ReadonlyMap<string, number>, dirs: ReadonlySet<string>): number | undefined {
  if (site.target === undefined) return undefined;
  const root = rootFor(from, dirs);
  const candidates = site.target.base === "workspace" ? [site.target.path] : site.target.base === "root" ? [joined(root, site.target.path)] : [joined(root, site.target.path), site.target.path];
  for (const candidate of candidates) {
    const found = indexOf.get(candidate);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The route placed in the context of one loader, or `undefined` when its handler cannot be placed there. */
function place(extra: RouteExtras, instance: Instance, unreadable: boolean): RouteDecl | undefined {
  const base = extra.route;
  let handler = base.handler;
  if (extra.uses !== undefined) {
    if (instance.handlerUnknown) return undefined;
    const placed = placeStringHandler(extra.uses, behind(instance.namespace, extra.namespace, extra.namespaceAbsolute));
    if (placed.kind !== "handler") return undefined;
    handler = placed.handler;
  }
  const sure = base.classification === "verified" && instance.verified;
  // A file with a part that was not read has no route that is kept for a reason of the loader: only a route whose own reader capped it stays (`common/routes.ts`).
  const doubt = base.doubt ?? (unreadable ? undefined : instance.doubt);
  const { handler: _unused, doubt: _doubt, ...rest } = base;
  return {
    ...rest,
    path: joinPath([instance.prefix, base.path]),
    ...(handler === undefined ? {} : { handler }),
    classification: sure ? "verified" : "heuristic",
    ...(doubt === undefined ? {} : { doubt }),
  };
}

/** The routes of a file in the context of each loader that loads it. */
function expand(extras: readonly RouteExtras[], instances: readonly Instance[], unreadable: boolean): { routes: RouteDecl[]; skipped: number } {
  const routes: RouteDecl[] = [];
  const domain = new Set<RouteDecl>();
  let skipped = 0;
  for (const instance of instances) {
    for (const extra of extras) {
      const placed = place(extra, instance, unreadable);
      if (placed === undefined) skipped += 1;
      else {
        routes.push(placed);
        if (extra.domain) domain.add(placed);
      }
    }
  }
  return { routes: settle(routes, domain), skipped };
}

/** Joins the files of a request: returns the outlines (the same array when nothing changes) with the routes of every routes file placed. */
export function finishRoutes(outlines: OutlineFile[]): OutlineFile[] {
  const facts: (FileFacts | undefined)[] = outlines.map((outline) => takeFacts(outline.path, outline.hash));
  if (facts.every((entry) => entry === undefined)) return outlines;
  const paths = outlines.map((outline) => outline.path);
  const indexOf = new Map(paths.map((file, index) => [file, index] as const));
  const dirs = directoriesOf(paths);
  const loaderPresent = facts.some((entry) => entry?.loader === true);
  const instances = new Map<number, Instance[]>();
  const queue: { file: number; instance: Instance; depth: number }[] = [];
  const extraWarnings = new Map<number, string[]>();
  const say = (file: number, message: string): void => void extraWarnings.set(file, [...(extraWarnings.get(file) ?? []), message]);
  const add = (file: number, instance: Instance, depth: number): void => {
    const list = instances.get(file) ?? [];
    if (list.length >= MAX_INSTANCES) return;
    list.push(instance);
    instances.set(file, list);
    queue.push({ file, instance, depth });
  };
  facts.forEach((entry, file) => {
    for (const site of entry?.loads ?? []) {
      if (!site.root) continue;
      const target = targetIndex(site, paths[file] as string, indexOf, dirs);
      if (target === undefined) say(file, `line ${String(site.line)}: the routes file that is loaded here is not in the request; its routes were not placed`);
      else add(target, compose(ROOT_INSTANCE, site), 1);
    }
    // The request holds no loader: the stock one loads `routes/web.php` without a prefix.
    if (!loaderPresent && entry !== undefined && isWebRoutesFile(paths[file] as string)) {
      add(file, { ...ROOT_INSTANCE, verified: false, doubt: NO_LOADER_REASON }, 1);
    }
  });
  for (let at = 0; at < queue.length; at += 1) {
    const { file, instance, depth } = queue[at] as { file: number; instance: Instance; depth: number };
    if (depth >= MAX_DEPTH) continue;
    for (const site of facts[file]?.loads ?? []) {
      if (site.root) continue;
      const target = targetIndex(site, paths[file] as string, indexOf, dirs);
      if (target !== undefined) add(target, compose(instance, site), depth + 1);
    }
  }
  return outlines.map((outline, file) => {
    const entry = facts[file];
    if (entry === undefined) return outline;
    const own = instances.get(file) ?? [];
    const messages = extraWarnings.get(file) ?? [];
    let routes = outline.routes;
    let warnings = outline.warnings;
    if (own.length > 0) {
      const placed = expand(entry.extras, own, outline.unreadable === true || entry.unreadable);
      routes = [...placed.routes, ...outline.routes.filter((route) => route.framework !== "laravel")];
      if (placed.skipped > 0) messages.push(`${String(placed.skipped)} route(s) were not placed: a string handler of the routes file has a namespace or a controller that the loader does not give`);
      warnings = warnings.filter((warning) => warning !== LOADED_FILE_WARNING);
    } else if (isRoutesDirFile(outline.path) && entry.extras.length > 0) {
      routes = [];
      if (loaderPresent) messages.push("no code of the request that loads routes files loads this file, so its routes were not emitted");
      else if (!warnings.includes(LOADED_FILE_WARNING)) messages.push(LOADED_FILE_WARNING);
    }
    return messages.length === 0 && routes === outline.routes && warnings === outline.warnings ? outline : { ...outline, routes, warnings: [...warnings, ...messages] };
  });
}
