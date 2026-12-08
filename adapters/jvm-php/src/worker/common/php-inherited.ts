/**
 * What a PHP class has from its parents and its traits, for the two kinds of fact that frameworks read off the methods of a class:
 * - PHPUnit tests: `TestSuite` takes the public methods of a class from `ReflectionClass::getMethods()`, which lists the methods the class inherits and the ones it imports from traits, so the test
 *   methods of an abstract test class, of a concrete parent and of a trait are tests of each concrete class below them (an abstract class is not instantiated; the class that declares a
 *   method of the same name keeps its own);
 * - Symfony routes: the attribute loader reads `ReflectionClass::getMethods()` too, so a routed method that a concrete controller inherits is a route of that controller, at its own prefix
 *   (the `Route` attribute of a parent class is not inherited), handled by `Controller::method`. An abstract class is never loaded, and a trait is not a class.
 * The copies follow the JVM convention (`inherited-specs.ts`): the test of a subclass lives in the file of the subclass, keeps the evidence of the method it comes from, takes the span of the
 * subclass when the file differs, and a class that declares a method of the name itself keeps its own. They are `verified` only when every link to the declaring type is proven (`php-levels.ts`).
 */
import type { OutlineFile, RouteDecl, RouteTemplate, SymbolDecl, TestDecl } from "../types.js";
import type { Hierarchy } from "./hierarchy.js";
import type { DerivedTest } from "./derived-tests.js";
import type { PhpLevels } from "./php-levels.js";
import { TEST_BASES } from "./php-test-bases.js";
import { RouteAttributes } from "./php-route-attributes.js";
import { PHP_CONFIG_REASON, combine, isPhpRoutingConfig, locationDoubt, mergedVerbs, normalizePath, routeDoubt } from "./symfony-paths.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

/** Why a route that a class gets from another type is `heuristic` when a link to that type is not proven. */
export const INHERITED_UNPROVEN_REASON =
  "the class gets this route from a parent class or a trait, and a link on the way to it is not proven (a class or trait outside the request, a use with insteadof or as rules, or a file that was not read completely), so the class may not have it";

/**
 * Steps of the request's work budget that one derived fact costs. The facts that the subclasses of a base class derive are as many as subclasses times members, so they are paid for like
 * any other work that grows with the product of two inputs: a request that asks for more than the budget pays for stops there and gets the budget's diagnostic.
 */
const DERIVED_FACT_COST = 16;

/** A class that a framework may instantiate: a concrete class (not abstract, not an enum, not a trait or interface). */
function isConcreteClass(symbol: SymbolDecl): boolean {
  return symbol.kind === "Class" && symbol.isAbstract !== true && symbol.isEnum !== true && symbol.trait !== true;
}

const marksTest = (symbol: SymbolDecl): boolean => symbol.testMarker !== undefined;
const carriesRoute = (symbol: SymbolDecl): boolean => (symbol.routeTemplates?.length ?? 0) > 0 || (symbol.attributeUsages?.length ?? 0) > 0;
const hasTestMarker = (method: SymbolEntry): boolean => marksTest(method.symbol);
const hasRouteFacts = (method: SymbolEntry): boolean => carriesRoute(method.symbol);

/** The concrete classes of the request, in path order. */
function concreteClasses(index: SymbolIndex, shouldStop: () => boolean): SymbolEntry[] {
  const found: SymbolEntry[] = [];
  for (const file of index.files) {
    if (shouldStop()) break;
    for (const symbol of file.symbols) {
      if (!isConcreteClass(symbol)) continue;
      const entry = index.entryOf(file.path, symbol.qualifiedName);
      if (entry !== undefined) found.push(entry);
    }
  }
  return found;
}

/** True when the class reaches a PHPUnit test base through its supertypes (the check `acceptTests` makes for a test; made here first so a class that is no test class costs nothing). */
function reachesTestBase(index: SymbolIndex, hierarchy: Hierarchy, entry: SymbolEntry): boolean {
  const strip = (name: string): string => (name.startsWith(index.settings.separator) ? name.slice(1) : name);
  const wanted = new Set(TEST_BASES.map(strip));
  return hierarchy.externalAncestors(entry).some((name) => wanted.has(strip(name)));
}

/** The test methods that the concrete classes of the request inherit from a parent class or a trait, as tests of those classes. */
export function inheritedPhpTests(index: SymbolIndex, hierarchy: Hierarchy, levels: PhpLevels, shouldStop: () => boolean): DerivedTest[] {
  const out: DerivedTest[] = [];
  if (!levels.anyDeclares("test", marksTest)) return out;
  for (const owner of concreteClasses(index, shouldStop)) {
    if (shouldStop() || index.budget.spent) break;
    if (!levels.inheritsAny(owner, "test", hasTestMarker) || !reachesTestBase(index, hierarchy, owner)) continue;
    const { found, complete } = levels.inheritedMethods(owner, hasTestMarker);
    for (const { method, level } of found) {
      const marker = method.symbol.testMarker;
      if (marker === undefined) continue;
      if (!index.budget.charge(DERIVED_FACT_COST)) return out;
      const proven = marker === "verified" && level.sure && complete && owner.file.outsideDefaultSuite !== true;
      const name = method.symbol.name;
      const copy: TestDecl = {
        qualifiedName: `${owner.symbol.qualifiedName}.${name}`,
        name,
        parent: owner.symbol.qualifiedName,
        span: method.file === owner.file ? method.symbol.span : owner.symbol.span,
        framework: "phpunit",
        classification: proven ? "verified" : "heuristic",
        replaces: false,
        ...(method.symbol.cyclomatic === undefined ? {} : { cyclomatic: method.symbol.cyclomatic }),
        requiresBase: { owner: owner.symbol.qualifiedName, baseNames: TEST_BASES },
      };
      out.push({ file: owner.file, test: copy });
    }
  }
  return out;
}

/** A route that a class has by a method it inherits: the file of the class, the route, and the method of the class that stands for the handler (it has no declaration of its own). */
export interface DerivedRoute {
  readonly file: OutlineFile;
  readonly route: RouteDecl;
  /** Present when the handler is a method that the class inherits: the class and the method it comes from. */
  readonly inherited?: { readonly owner: SymbolEntry; readonly method: SymbolEntry };
}

/** The routes and the warnings that `inheritedPhpRoutes` found. */
export interface DerivedRoutes {
  readonly routes: DerivedRoute[];
  readonly warnings: { readonly file: OutlineFile; readonly text: string }[];
}

interface Globals {
  readonly prefix: Exclude<NonNullable<SymbolDecl["routing"]>["globals"], null>["prefix"];
  readonly verbs: Exclude<NonNullable<SymbolDecl["routing"]>["globals"], null>["verbs"];
  readonly env: boolean;
}

class RouteDeriver {
  readonly result: DerivedRoutes = { routes: [], warnings: [] };
  private readonly warned = new Set<string>();
  private readonly attributes: RouteAttributes;
  /** True when the request holds a PHP routing config: its imports are not read, so no class is sure to be loaded. */
  private phpConfig = false;

  constructor(
    private readonly index: SymbolIndex,
    hierarchy: Hierarchy,
    private readonly levels: PhpLevels,
    private readonly shouldStop: () => boolean,
  ) {
    this.attributes = new RouteAttributes(index, hierarchy);
  }

  private warn(file: OutlineFile, text: string): void {
    const key = `${file.path}\u0000${text}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    this.result.warnings.push({ file, text });
  }

  /** The templates of a method: the route attributes it carries and the attributes that the request shows to be routes. */
  private templatesOf(owner: SymbolEntry, method: SymbolEntry): RouteTemplate[] {
    const found: RouteTemplate[] = [...(method.symbol.routeTemplates ?? [])];
    for (const usage of method.symbol.attributeUsages ?? []) {
      const answer = this.attributes.resolve(method, usage);
      if (answer.kind === "route") found.push(answer.template);
      else if (answer.kind === "unread") this.warn(owner.file, `line ${String(usage.line)}: ${answer.reason}; the route of ${method.symbol.name} was not emitted`);
    }
    return found;
  }

  private derive(owner: SymbolEntry, globals: Globals, method: SymbolEntry, template: RouteTemplate, proven: boolean, inherited: boolean): void {
    const paths = combine(globals.prefix, template.path);
    if (paths === undefined) {
      this.warn(owner.file, `line ${String(template.line)}: the locales of the class prefix and of the route path differ, which Symfony rejects; the route was skipped`);
      return;
    }
    const verbs = mergedVerbs(template.verbs, globals.verbs);
    // The lines of the attribute are lines of the file that holds the method: another file's lines are no span of this class.
    const sameFile = method.file === owner.file;
    const line = sameFile ? template.line : owner.symbol.span.startLine;
    const endLine = sameFile ? template.endLine : owner.symbol.span.endLine;
    const handler = `${owner.symbol.qualifiedName}.${method.symbol.name}`;
    for (const written of paths) {
      const normalized = normalizePath(written);
      const location = locationDoubt(owner.file.path) ?? (this.phpConfig ? PHP_CONFIG_REASON : undefined);
      const doubt = routeDoubt({ verbs, old: template.old, mapping: normalized.mapping, env: globals.env || template.env, location }) ?? (proven ? undefined : INHERITED_UNPROVEN_REASON);
      for (const verb of verbs.verbs) {
        if (!this.index.budget.charge(DERIVED_FACT_COST)) return;
        const route: RouteDecl = {
          verb,
          path: normalized.path,
          handler: { kind: "symbol", qualifiedName: handler, file: owner.file.path },
          framework: "symfony",
          classification: doubt === undefined ? template.classification : "heuristic",
          ...(doubt === undefined ? {} : { doubt }),
          line,
          endLine,
        };
        this.result.routes.push({ file: owner.file, route, ...(inherited ? { inherited: { owner, method } } : {}) });
      }
    }
  }

  /** The routes of the methods that the class inherits. */
  private fromParents(owner: SymbolEntry, globals: Globals): void {
    if (!this.levels.inheritsAny(owner, "route", hasRouteFacts)) return;
    const { found, complete } = this.levels.inheritedMethods(owner, hasRouteFacts);
    for (const { method, level } of found) {
      for (const template of this.templatesOf(owner, method)) this.derive(owner, globals, method, template, level.sure && complete, true);
    }
  }

  /** The routes of the methods of the class itself that carry an attribute that the request shows to extend `Route`. */
  private fromOwn(owner: SymbolEntry, globals: Globals): void {
    if (!this.levels.declaresAny(owner, "own-usage", (method) => (method.symbol.attributeUsages?.length ?? 0) > 0)) return;
    const sure = this.levels.levelsOf(owner).levels[0]?.sure === true;
    for (const entries of this.levels.methodsOf(owner).values()) {
      for (const method of entries) {
        if ((method.symbol.attributeUsages?.length ?? 0) === 0) continue;
        for (const usage of method.symbol.attributeUsages ?? []) {
          const answer = this.attributes.resolve(method, usage);
          if (answer.kind === "route") this.derive(owner, globals, method, answer.template, sure && entries.length === 1, false);
          else if (answer.kind === "unread") this.warn(owner.file, `line ${String(usage.line)}: ${answer.reason}; the route of ${method.symbol.name} was not emitted`);
        }
      }
    }
  }

  run(): DerivedRoutes {
    if (!this.levels.anyDeclares("route", carriesRoute)) return this.result;
    this.phpConfig = this.index.files.some((file) => isPhpRoutingConfig(file.path));
    for (const owner of concreteClasses(this.index, this.shouldStop)) {
      if (this.shouldStop() || this.index.budget.spent) break;
      const routing = owner.symbol.routing;
      if (routing === undefined || !routing.loaded || routing.globals === null) continue;
      const globals: Globals = routing.globals;
      this.fromOwn(owner, globals);
      this.fromParents(owner, globals);
    }
    return this.result;
  }
}

/** The Symfony routes that the concrete classes of the request get from the methods they inherit, and from attributes of their own methods that extend `Route` (see the header). */
export function inheritedPhpRoutes(index: SymbolIndex, hierarchy: Hierarchy, levels: PhpLevels, shouldStop: () => boolean): DerivedRoutes {
  return new RouteDeriver(index, hierarchy, levels, shouldStop).run();
}
