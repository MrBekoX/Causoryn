/**
 * Whether the statements that a service provider holds run, for `loader-finish.ts`. A statement that loads a routes file in a method of a class (or in the closure of `$this->routes(...)`) runs
 * when the class is registered and the method is called (laravel/framework 13.45 and 12.75):
 * - the class is registered when `bootstrap/providers.php`, `withProviders([...])` or the `providers` of `config/app.php` list it (`RegisterProviders::mergeAdditionalProviders`,
 *   `ApplicationBuilder::withProviders`; `withBootstrapProviders: false` leaves `bootstrap/providers.php` out);
 * - `boot()` and `register()` run when the provider is registered;
 * - a class that extends `Illuminate\Foundation\Support\Providers\RouteServiceProvider` and keeps its `register()` hooks `loadRoutes()` after the providers have booted, which runs the closure
 *   that `$this->routes(...)` was given or else `map()`, and never another method; a method that `map()` calls as a statement runs at that call, in the order of the calls.
 * What the reader cannot prove it does not decide: the statement then runs "for a reason that is not sure", and its routes are `heuristic` with the reason. A class that no list the request
 * holds names is not proven to be registered (it may be registered by code, or by a file that is not in the request), so its routes are `heuristic` too.
 */
import { boundedName, boundedQualifiedName } from "../names.js";
import { CONDITIONAL_REASON } from "./route-loads.js";
import type { Run } from "./route-placement.js";
import type { Origin, PhpRouteFacts, ProviderClassFacts } from "./route-facts.js";

const ROUTE_PROVIDER = "illuminate\\foundation\\support\\providers\\routeserviceprovider";
const PLAIN_PROVIDER = "illuminate\\support\\serviceprovider";
/** Most classes of a chain of parents that are followed, and most calls of one method of `map()` that are placed. */
const MAX_CHAIN = 8;
const MAX_CALLS = 4;
/** The rank of the work that `loadRoutes()` does, after every provider has booted (`register` is 0 and `boot` 1). */
const LOAD_ROUTES = 2;

/** The key of a class name: bounded like the names of the facts, and in lower case (PHP compares class names without regard to case). */
const keyOf = (name: string): string => boundedQualifiedName(name).toLowerCase();

export const NOT_REGISTERED_REASON = "the service provider is not proven to be registered: bootstrap/providers.php, withProviders() and config/app.php of the request do not list it (or bootstrap/providers.php is not used), and it may be registered by code or by a file that is not in the request";
export const ROUTES_CLOSURE_REASON = "the closure of routes() runs only in a class that extends RouteServiceProvider, keeps its register(), and calls routes() once, in boot() or register(); the reader cannot prove that here";
export const MAP_REASON = "map() runs only in a class that extends RouteServiceProvider, keeps its register() and does not call routes(); the reader cannot prove that here";
export const METHOD_REASON = "the method runs only when map() of a RouteServiceProvider calls it as a statement, and the reader does not find such a call here";

/** What the request says about the service providers: which classes are registered, and the facts of the classes. */
export class ProviderIndex {
  private readonly classes = new Map<string, ProviderClassFacts[]>();
  private readonly registered = new Set<string>();

  constructor(facts: readonly (PhpRouteFacts | undefined)[]) {
    const registrations = facts.flatMap((entry) => entry?.registrations ?? []);
    // `withProviders(..., withBootstrapProviders: false)` leaves `bootstrap/providers.php` out, and a flag that is not a literal may do so.
    const bootstrapUsed = registrations.every((entry) => entry.kind !== "with-providers" || entry.bootstrap === true);
    for (const registration of registrations) {
      if (registration.kind === "providers-file" && !bootstrapUsed) continue;
      for (const name of registration.classes) this.registered.add(keyOf(name));
    }
    for (const entry of facts) {
      for (const found of entry?.providerClasses ?? []) this.classes.set(keyOf(found.name), [...(this.classes.get(keyOf(found.name)) ?? []), found]);
    }
  }

  /** The facts of a class of the request, when exactly one class has the name. */
  private factsOf(name: string): ProviderClassFacts | undefined {
    const found = this.classes.get(name);
    return found?.length === 1 ? found[0] : undefined;
  }

  /** The classes from `name` up to the first one that is a framework class, and which framework class that is (`undefined` when the chain leaves the request elsewhere). */
  private chainOf(name: string): { readonly classes: ProviderClassFacts[]; readonly root: "route" | "plain" | undefined } {
    const classes: ProviderClassFacts[] = [];
    let current = keyOf(name);
    for (let hops = 0; hops < MAX_CHAIN; hops += 1) {
      if (current === ROUTE_PROVIDER) return { classes, root: "route" };
      if (current === PLAIN_PROVIDER) return { classes, root: "plain" };
      const found = this.factsOf(current);
      if (found === undefined) return { classes, root: undefined };
      classes.push(found);
      if (found.parent === undefined) return { classes, root: undefined };
      current = keyOf(found.parent);
    }
    return { classes, root: undefined };
  }

  /**
   * The doubt of a statement of a provider, and the ranks it runs at: one per call of a method that `map()` calls. A statement of the closure of a `routes()` call that may not run
   * (`place.doubtLine`) is placed with the doubt of a condition, whatever else is known of the class.
   */
  runsOf(origin: Origin): Run[] {
    const runs = this.runsOfPlace(origin);
    const line = origin.provider?.doubtLine;
    if (line === undefined) return runs;
    const guard = `reach:${origin.provider?.class ?? ""}::${origin.provider?.method ?? ""}:${String(line)}`;
    return runs.map((run) => ({ ...run, doubt: run.doubt ?? CONDITIONAL_REASON, guard: run.guard === undefined ? guard : `${run.guard}|${guard}` }));
  }

  private runsOfPlace(origin: Origin): Run[] {
    const place = origin.provider;
    const plain: Run = { container: origin.container, rank: origin.rank };
    if (place === undefined) return [plain];
    const guard = `run:${place.class}::${place.method}`;
    const unsure = (doubt: string): Run[] => [{ ...plain, doubt, guard }];
    if (!this.registered.has(keyOf(place.class))) return unsure(NOT_REGISTERED_REASON);
    const method = boundedName(place.method.toLowerCase());
    if (!place.inRoutesClosure && (method === "boot" || method === "register")) return [plain];
    const { classes, root } = this.chainOf(place.class);
    // `RouteServiceProvider::register()` hooks `loadRoutes()`; a class between that replaces `register()` may or may not do so itself.
    const hooked = root === "route" && classes.every((found) => found.register !== "replaces");
    const routesCalls = classes.reduce((sum, found) => sum + found.routesCalls, 0);
    if (place.inRoutesClosure) return hooked && routesCalls === 1 && (method === "boot" || method === "register") ? [plain] : unsure(ROUTES_CLOSURE_REASON);
    const rest = origin.rank.slice(1);
    if (method === "map") return hooked && routesCalls === 0 ? [{ ...plain, rank: [LOAD_ROUTES, ...rest] }] : unsure(MAP_REASON);
    const map = classes.find((found) => found.map !== undefined)?.map;
    const calls = map === undefined ? [] : map.calls.filter((call) => call.name === method);
    if (!hooked || routesCalls > 0 || map === undefined || map.opaque || calls.length === 0) return unsure(METHOD_REASON);
    return calls.slice(0, MAX_CALLS).map((call) => ({ ...plain, rank: [LOAD_ROUTES, call.line, ...rest] }));
  }
}
