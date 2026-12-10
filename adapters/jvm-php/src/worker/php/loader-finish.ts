/**
 * The step that runs once every file of a request has been read: it gives each Laravel routes file the prefix, the namespace and the verified-ness of the code that loads it. Laravel
 * registers the routes of a file inside the group that loaded it (`RouteFileRegistrar`, `Router::group` -> `loadRoutes`), and `routes/web.php`, `routes/api.php` and the others get their
 * position from `bootstrap/app.php` (`withRouting`), from a service provider (`$this->routes(...)`) or from a `Route::...->group(<path>)` in another routes file; the outline of one file
 * cannot see any of that, so the reader keeps for each file what it found (`route-loads.ts`) and this step joins them:
 * - the places that load a file on their own are the roots (`bootstrap/app.php`, the closure a loader runs, a method a provider runs); a file is loaded with the context of each place that
 *   loads it, so a file that is loaded twice is registered twice, and a file that `require`s another gives it its own position;
 * - when the request holds code that loads routes files, only the files that it loads are routes files: a file of a `routes` directory that no place loads is not emitted, and says so;
 * - when it holds none, `routes/web.php` is read as the stock loader reads it (no prefix) but not for sure, and any other file of a `routes` directory is not emitted; each such file is
 *   the routes file of its own application (its own place), so two applications in one request do not replace one another's routes;
 * - a place that runs on its own is a service provider as well: its statements run only when the provider is registered and the method is called (`provider-runs.ts`), and what the reader cannot
 *   prove is placed as `heuristic`;
 * - a statement that follows a `return`, a `throw` or an exit of the same body, or that stands under a condition or in a loop, may not run: what it registers is `heuristic` (`route-context.ts`);
 * - the routes of every file are settled together, in the order the loaders place them (`route-order.ts`): a later registration of a verb and path replaces an earlier one whichever file
 *   registers it, and when the order of two places that run on their own is not known, both stay as `heuristic`;
 * - the project root of `base_path(...)` is the directory that holds `bootstrap` or `app` (the nearest one above the file that writes the path).
 * - the loads of a request are followed without a cycle (a file that is being loaded is not loaded again below itself), at most `MAX_DEPTH` hops from the place that runs on its own and in at most
 *   `MAX_INSTANCES` contexts per file; what is not followed is said in a warning of the file. The work is charged to the work budget of the request and stops at the request deadline: what the
 *   step has not placed by then is not emitted, and says so;
 * - when the request is `incomplete` (files were withheld or skipped), a file that the request does not hold may be a loader, or the nearer project root of `base_path(...)`: a placement that
 *   rests on the files the request holds alone is not verified, and the reasons say so.
 * The step is optional for a language support (`finish`); a request that is not given to it keeps the routes each file read on its own.
 */
import path from "node:path";
import type { FinishContext, LoadSite, OutlineFile, RouteDecl } from "../types.js";
import { ProviderIndex } from "./provider-runs.js";
import { originOfExtras, originOfSite, phpFacts } from "./route-facts.js";
import { isRoutesDirFile, isWebRoutesFile } from "./route-loads.js";
import { ORDER_REASON, settleAll, withDuplicateDoubt, type PlacedSlot } from "./route-order.js";
import { compose, composeRoot, expand, expandOwn, ROOT_INSTANCE, type Instance, type Run } from "./route-placement.js";
import { LOADED_FILE_WARNING } from "./routes.js";

/** The reason of a route of `routes/web.php` in a request that holds no loader. */
export const NO_LOADER_REASON = "the code that loads routes files (bootstrap/app.php, a service provider) is not in the request; the stock loader gives routes/web.php no prefix";
/** The reason of a route of `routes/web.php` in a request that holds no loader and misses files: the loader may be in one of them. */
export const NO_LOADER_INCOMPLETE_REASON = "the code that loads routes files (bootstrap/app.php, a service provider) is not in the request, which misses files; the stock loader gives routes/web.php no prefix";
/** Why a placement that rests on the project root of `base_path(...)` is not sure in a request that misses files. */
export const ROOT_GUESS_REASON = "the request misses files, so a nearer directory that holds bootstrap or app may be the project root of base_path(), and the file that is loaded here may be another one";

/** Most contexts one file is loaded in, and most hops of a file that loads a file that loads a file. */
export const MAX_INSTANCES = 32;
export const MAX_DEPTH = 8;
/** The steps of the work budget one queued context and one load site cost; a placed route costs `ROUTE_COST`. */
const CONTEXT_COST = 1;
const SITE_COST = 1;
/** Questions of the deadline are one per this many charged steps. */
const DEADLINE_EVERY = 256;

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

/** The file a site loads, among the files of the request, and whether the project root was a guess (a path that is written relative to `base_path`, or without a base). */
function targetIndex(site: LoadSite, from: string, indexOf: ReadonlyMap<string, number>, dirs: ReadonlySet<string>): { readonly file: number; readonly guessed: boolean } | undefined {
  if (site.target === undefined) return undefined;
  const root = rootFor(from, dirs);
  const base = site.target.base;
  const candidates = base === "workspace" ? [site.target.path] : base === "root" ? [joined(root, site.target.path)] : [joined(root, site.target.path), site.target.path];
  for (const [position, candidate] of candidates.entries()) {
    const found = indexOf.get(candidate);
    if (found !== undefined) return { file: found, guessed: base === "root" || (base === "literal" && position === 0) };
  }
  return undefined;
}

/** A context that is queued: the file it is for, what the loader gives it and the files above it (a file is not loaded below itself). */
interface Queued {
  readonly file: number;
  readonly instance: Instance;
  readonly chain: readonly number[];
}

/** The meter of the work of the step: the budget of the request, and the deadline asked once per `DEADLINE_EVERY` steps. */
class Meter {
  cut: "work budget" | "deadline" | undefined;
  /** Starts at the interval, so the first charge asks the deadline. */
  private since = DEADLINE_EVERY;

  constructor(private readonly context: FinishContext) {}

  pay(steps: number): boolean {
    if (this.cut !== undefined) return false;
    if (!this.context.budget.charge(steps)) {
      this.cut = "work budget";
      return false;
    }
    this.since += steps;
    if (this.since >= DEADLINE_EVERY) {
      this.since = 0;
      if (this.context.deadline.expired) {
        this.cut = "deadline";
        return false;
      }
    }
    return true;
  }
}

/** The reason of a route that stays when the work of the step was cut: a route that was not placed may register the same verb and path later. */
export const CUT_RULE_REASON = "the step that places the routes was cut before every file was placed, and a route that was not placed may register the same verb and path later";

/** Joins the files of a request: returns the outlines (the same array when no file holds route facts) with the routes of every routes file placed, and the route facts removed. */
export function finishRoutes(outlines: OutlineFile[], context: FinishContext): OutlineFile[] {
  if (outlines.every((outline) => outline.routeLoads === undefined)) return outlines;
  const meter = new Meter(context);
  const facts = outlines.map((outline) => phpFacts(outline.routeLoads));
  const paths = outlines.map((outline) => outline.path);
  meter.pay(outlines.length);
  const providers = new ProviderIndex(facts);
  const indexOf = new Map(paths.map((file, index) => [file, index] as const));
  const dirs = directoriesOf(paths);
  const loaderPresent = facts.some((entry) => entry?.loader === true);
  const instances = new Map<number, Instance[]>();
  const queue: Queued[] = [];
  const overflowed = new Set<number>();
  const extraWarnings = new Map<number, string[]>();
  const say = (file: number, message: string): void => void extraWarnings.set(file, [...(extraWarnings.get(file) ?? []), message]);
  const unsure = (found: { readonly guessed: boolean }): string | undefined => (context.incomplete && found.guessed ? ROOT_GUESS_REASON : undefined);
  const add = (file: number, instance: Instance, chain: readonly number[]): void => {
    const list = instances.get(file) ?? [];
    if (list.length >= MAX_INSTANCES) {
      if (!overflowed.has(file)) say(file, `this file is loaded in more than ${String(MAX_INSTANCES)} places; the routes of the others were not placed`);
      overflowed.add(file);
      return;
    }
    list.push(instance);
    instances.set(file, list);
    queue.push({ file, instance, chain: [...chain, file] });
  };
  const keyOfSite = (file: number, site: LoadSite): string => `${paths[file] as string}:${String(site.line)}`;
  facts.forEach((entry, file) => {
    for (const site of entry?.loads ?? []) {
      if (!site.root || !meter.pay(SITE_COST)) continue;
      const target = targetIndex(site, paths[file] as string, indexOf, dirs);
      if (target === undefined) {
        say(file, `line ${String(site.line)}: the routes file that is loaded here is not in the request; its routes were not placed`);
        continue;
      }
      const origin = originOfSite(site);
      const runs: readonly Run[] = origin === undefined ? [{ container: "", rank: [] }] : providers.runsOf(origin);
      for (const run of runs) add(target.file, composeRoot(site, keyOfSite(file, site), run, unsure(target)), []);
    }
    // The request holds no loader: the stock one loads `routes/web.php` without a prefix.
    if (!loaderPresent && entry !== undefined && isWebRoutesFile(paths[file] as string)) {
      const doubt = context.incomplete ? NO_LOADER_INCOMPLETE_REASON : NO_LOADER_REASON;
      // Each such file, with the files it requires, is a routes collection of its own: the stubs of a starter kit and the applications of one workspace never share one.
      add(file, { ...ROOT_INSTANCE, verified: false, doubt, guards: new Set(["no-loader"]), container: `stock:${paths[file] as string}` }, []);
    }
  });
  for (let at = 0; at < queue.length && meter.pay(CONTEXT_COST); at += 1) {
    const { file, instance, chain } = queue[at] as Queued;
    const inner = (facts[file]?.loads ?? []).filter((site) => !site.root);
    if (chain.length >= MAX_DEPTH && inner.length > 0) {
      say(file, `this file is more than ${String(MAX_DEPTH)} levels below the place that runs on its own, so the routes files that it loads were not placed`);
      continue;
    }
    for (const site of inner) {
      if (!meter.pay(SITE_COST)) break;
      const target = targetIndex(site, paths[file] as string, indexOf, dirs);
      if (target === undefined) continue;
      if (chain.includes(target.file)) say(file, `line ${String(site.line)}: the routes file that is loaded here is already being loaded above this file (a cycle), so it was not loaded again`);
      else add(target.file, compose(instance, site, keyOfSite(file, site), unsure(target)), chain);
    }
  }
  // A cut while the loads were followed leaves the contexts of a file incomplete, and a later registration of a verb and path replaces an earlier one: no file is placed then.
  const followCut = meter.cut !== undefined;
  const cutText = (): string => `the ${meter.cut ?? "work budget"} of the request was spent before the routes files were placed, so the routes of this file were not placed`;
  // Every route of the request is placed first and settled together after (a later registration of a verb and path replaces an earlier one, whichever file registers it).
  const placed = new Map<number, { readonly slots: PlacedSlot[]; readonly skipped: number; readonly cut: boolean }>();
  const all: PlacedSlot[] = [];
  const firstOf = new Map<number, number>();
  let cutAny = false;
  facts.forEach((entry, file) => {
    if (entry === undefined) return;
    const own = instances.get(file) ?? [];
    const unreadable = outlines[file]?.unreadable === true || entry.unreadable;
    const hasOwn = entry.extras.some((extra) => originOfExtras(extra) !== undefined);
    if (own.length === 0 && !hasOwn) return;
    const pay = (steps: number): boolean => meter.pay(steps);
    const byInstance = own.length === 0 ? { slots: [], skipped: 0, cut: false } : followCut ? { slots: [], skipped: 0, cut: true } : expand(paths[file] as string, entry.extras, own, unreadable, pay);
    const byOrigin = hasOwn && !byInstance.cut ? expandOwn(paths[file] as string, entry.extras, (origin) => providers.runsOf(origin), unreadable, pay) : { slots: [], skipped: 0, cut: byInstance.cut };
    const cut = byInstance.cut || byOrigin.cut;
    cutAny ||= cut;
    const slots = cut ? [] : [...byInstance.slots, ...byOrigin.slots];
    firstOf.set(file, all.length);
    all.push(...slots);
    placed.set(file, { slots, skipped: byInstance.skipped + byOrigin.skipped, cut });
  });
  const settled = settleAll(all, (steps) => meter.pay(steps));
  cutAny ||= settled.cut;
  const finalRoute = (index: number): RouteDecl | undefined => {
    if (settled.dropped[index] === true) return undefined;
    const slot = all[index] as PlacedSlot;
    if (cutAny) return withDuplicateDoubt(slot.route, CUT_RULE_REASON);
    return settled.doubtful[index] === true ? withDuplicateDoubt(slot.route, settled.crossed[index] === true ? ORDER_REASON : undefined) : slot.route;
  };
  return outlines.map((outline, file) => {
    const entry = facts[file];
    if (entry === undefined) return outline;
    const { routeLoads: _facts, ...stripped } = outline;
    const here = placed.get(file);
    const messages = extraWarnings.get(file) ?? [];
    const others = outline.routes.filter((route) => route.framework !== "laravel");
    let routes = outline.routes;
    let warnings = outline.warnings;
    if (here !== undefined) {
      if (here.cut) {
        routes = others;
        messages.push(cutText());
      } else {
        const start = firstOf.get(file) ?? 0;
        routes = [...here.slots.map((_slot, at) => finalRoute(start + at)).filter((route): route is RouteDecl => route !== undefined), ...others];
        if (here.skipped > 0) messages.push(`${String(here.skipped)} route(s) were not placed: a string handler of the routes file has a namespace or a controller that the loader does not give`);
      }
      if ((instances.get(file) ?? []).length > 0) warnings = warnings.filter((warning) => warning !== LOADED_FILE_WARNING);
    }
    if ((instances.get(file) ?? []).length === 0 && isRoutesDirFile(outline.path) && entry.extras.length > 0) {
      routes = here === undefined ? [] : routes;
      if (meter.cut !== undefined) messages.push(cutText());
      else if (loaderPresent) messages.push(context.incomplete ? "no code of the request that loads routes files loads this file, and the request misses files, so its routes were not emitted" : "no code of the request that loads routes files loads this file, so its routes were not emitted");
      else if (!warnings.includes(LOADED_FILE_WARNING)) messages.push(LOADED_FILE_WARNING);
    }
    return { ...stripped, routes, warnings: messages.length === 0 ? warnings : [...warnings, ...messages] };
  });
}
