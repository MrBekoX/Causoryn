/**
 * What the reader of one PHP file keeps for the step that joins the files of a request (`loader-finish.ts`), beyond the route and load facts of the worker's own types (`RouteExtras`,
 * `LoadSite`, `RouteLoadFacts`): where a load or a route runs from (a place of the code that runs on its own, and its order in it), the service providers a file declares, and the
 * lists that register providers. They are subtypes of the worker's types, so they travel with the outline of the file and the step reads them back with `phpFacts`.
 *
 * Laravel runs the code that loads routes files from fixed places, in a fixed order (laravel/framework 12 and 13):
 * - `withRouting(...)` of `bootstrap/app.php` gives every `RouteServiceProvider` the callback that `ApplicationBuilder::buildRoutingCallback` builds (api files, health route, web files,
 *   `then`), or the `using` closure;
 * - a provider registered in `bootstrap/providers.php`, `withProviders` or `config/app.php` runs the statements of its `register` and `boot`, and when it extends
 *   `Illuminate\Foundation\Support\Providers\RouteServiceProvider` its `routes()` closure, or else its `map()` method (`RouteServiceProvider::loadRoutes`).
 */
import type { LoadSite, RouteExtras, RouteLoadFacts } from "../types.js";

/** Where a statement that registers routes or loads a routes file runs from. */
export interface Origin {
  /** The place that runs on its own: `app:<file>` for the `withRouting` callback of a file, `provider:<class>` for a service provider. */
  readonly container: string;
  /** The order of the statement among the ones of its container (compared one number at a time); the statements of two containers have no known order. */
  readonly rank: readonly number[];
  /** Present for a statement in a method of a class: the class decides whether the statement runs. */
  readonly provider?: ProviderPlace;
}

/** The method of a class that holds a statement, and whether the statement is in the closure of `$this->routes(...)`. */
export interface ProviderPlace {
  readonly class: string;
  readonly method: string;
  readonly inRoutesClosure: boolean;
  /** For a statement in the closure of a `routes()` call that may not run (inside a condition, in a nested closure, after a `return`): the line of that call. */
  readonly doubtLine?: number;
}

/** A load of a routes file with the place it runs from. */
export interface PlacedLoadSite extends LoadSite {
  readonly origin?: Origin;
}

/** A route with the place it runs from, when it is registered in code that runs on its own (the closure of `then:`, the closure of `$this->routes(...)`). */
export interface PlacedExtras extends RouteExtras {
  readonly origin?: Origin;
  /** True when the doubt of the route is about its handler and not about whether it exists (the health route of `withRouting`): it replaces an earlier route of its verb and path for sure. */
  readonly exists?: true;
}

/** What `map()` of a provider does, as far as it is read: the methods it calls as statements, in order, and whether it does anything else that may call a method. */
export interface MapFacts {
  readonly calls: readonly { readonly name: string; readonly line: number }[];
  readonly opaque: boolean;
}

/** A class of the file that may be a service provider, with the facts the step needs to tell whether the statements in its methods run. */
export interface ProviderClassFacts {
  readonly name: string;
  /** The parent class, resolved through the imports of the file (without a leading backslash); `undefined` when the class has none. */
  readonly parent: string | undefined;
  /** How many `$this->routes(...)` calls the class makes. */
  routesCalls: number;
  /** `register()` of the class: absent, or present with or without a call of `parent::register()` (`RouteServiceProvider::register` is what runs `loadRoutes`). */
  register: "absent" | "calls-parent" | "replaces";
  map: MapFacts | undefined;
}

/** A list that registers service providers. */
export interface Registration {
  readonly kind: "providers-file" | "with-providers" | "config";
  readonly classes: readonly string[];
  /** False when an element of the list is not a class name that is read: the list may name more classes. */
  readonly complete: boolean;
  /** `with-providers`: whether `bootstrap/providers.php` is merged (`withBootstrapProviders`, true unless it is written `false`); `undefined` when it is not a literal. */
  readonly bootstrap?: boolean | undefined;
}

/** The facts of a PHP file for the step, on top of `RouteLoadFacts`. */
export interface PhpRouteFacts extends RouteLoadFacts {
  readonly providerClasses?: readonly ProviderClassFacts[];
  readonly registrations?: readonly Registration[];
  /** The names the file checks for existence (`class_exists('X')`, `function_exists('x')`), as `c:` or `f:` and the lower-cased name (`existence.ts`); the step that joins the files removes them. */
  readonly checkedNames?: readonly string[];
}

/** The facts of a file as the step reads them. */
export function phpFacts(facts: RouteLoadFacts | undefined): PhpRouteFacts | undefined {
  return facts;
}

/** The origin of a site, when it has one. */
export function originOfSite(site: LoadSite): Origin | undefined {
  return (site as PlacedLoadSite).origin;
}

/** True when the doubt of the route fact is not about whether the route exists. */
export function alwaysExists(extras: RouteExtras): boolean {
  return (extras as PlacedExtras).exists === true;
}

/** The origin of a route fact, when it has one. */
export function originOfExtras(extras: RouteExtras): Origin | undefined {
  return (extras as PlacedExtras).origin;
}

/** Compares two ranks one number at a time; a shorter rank that is the start of a longer one comes first. */
export function compareRanks(first: readonly number[], second: readonly number[]): number {
  const length = Math.min(first.length, second.length);
  for (let at = 0; at < length; at += 1) {
    const difference = (first[at] as number) - (second[at] as number);
    if (difference !== 0) return difference;
  }
  return first.length - second.length;
}
