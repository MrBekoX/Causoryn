/**
 * The JAX-RS routes that rest on an inherited annotation. Jersey registers a concrete class that has a class-level `@Path` and maps the public methods of the class.
 *
 * - The class-level `@Path` is the one of the class, else of its nearest superclass, else of the first direct interface of the nearest class that has one (`ModelHelper.getAnnotatedResourceClass`:
 *   an interface that an interface extends is not looked at).
 * - The annotations of a method are the ones of the first declaration that has any JAX-RS annotation on the method or on one of its parameters (`AnnotatedMethod.findAnnotatedMethod`, JAX-RS
 *   "Annotation Inheritance"): the method itself, then the same method of its superclass (and what that one inherits), then of the interfaces of the class. A method that has any such annotation
 *   hides all the annotations of the methods it overrides, so an override with `@PathParam` and no verb is no route. A type that does not declare the method has it from its supertypes
 *   (`Class.getMethod`), so the search goes on through it.
 * - The handler is the most specific method of the class.
 *
 * A Java class that has the `@Path` and the method annotations itself is read in its own file (`java/routes.ts`); every other case is derived here, for Java and Kotlin.
 */
import type { OutlineFile, RouteDecl, SymbolDecl } from "../types.js";
import { entryKey, type SymbolEntry } from "./entries.js";
import type { Hierarchy } from "./hierarchy.js";
import { jaxrsClass, jaxrsRoutes, jaxrsStops, type JaxrsClass } from "./jaxrs-routes.js";
import { methodGroups, relationOf, type Declared } from "./overload-groups.js";
import type { SpringRoutes } from "./spring-handlers.js";
import type { SymbolIndex } from "./symbols.js";

/** Most types of one hierarchy that are searched. */
const MAX_ORDER = 64;
/** Most steps (types and members) the walk takes in one request. */
const MAX_WORK = 2_000_000;
const OPEN_REASON = "a supertype outside the request may carry the annotation that the framework finds first, so the path or the verb of this route may differ";
const OVERLOAD_REASON = "the parameter types of this method and of a method it may override cannot be compared, so the annotation that the framework finds first may differ";
const UNPROVEN_REASON = "an annotation of an overriding method is not proven to be one of JAX-RS, so the annotation that the framework finds first may differ";
const INTERFACE_CONFLICT_REASON = "several implemented interfaces declare JAX-RS annotations on this method; precedence is implementation-specific (Jakarta REST 3.6)";
const INHERITED_CLASS_PATH_REASON = "class- or interface-level @Path inheritance is non-portable across Jakarta REST runtimes (Jersey inherits it, while Jakarta REST 3.6 does not require class-level @Path inheritance)";

function signature(symbol: SymbolDecl): string {
  return `${symbol.name}/${String(symbol.arity ?? "?")}`;
}

class Walk {
  private readonly orders = new Map<string, SymbolEntry[]>();
  private readonly members = new Map<OutlineFile, Map<string, SymbolDecl[]>>();
  private readonly classPaths = new Map<string, JaxrsClass | undefined>();
  private readonly seen = new Set<string>();
  private readonly texts = new Set<string>();
  private work = 0;
  readonly result: SpringRoutes = { routes: [], warnings: [], skipped: new Map() };

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly shouldStop: () => boolean,
  ) {}

  private tick(steps = 1): boolean {
    this.work += steps;
    return this.work <= MAX_WORK;
  }

  private warn(file: OutlineFile, text: string): void {
    const key = `${file.path}\u0000${text}`;
    if (this.texts.has(key)) return;
    this.texts.add(key);
    this.result.warnings.push({ file, text });
  }

  /** The types whose methods are candidates for a resource method: the class, its superclasses, then the interfaces of all of them. */
  private order(start: SymbolEntry): SymbolEntry[] {
    const key = entryKey(start);
    const known = this.orders.get(key);
    if (known !== undefined) return known;
    const found: SymbolEntry[] = [];
    const seen = new Set<string>();
    const add = (entry: SymbolEntry): boolean => {
      this.index.budget.charge();
      if (found.length >= MAX_ORDER || seen.has(entryKey(entry)) || !this.tick()) return false;
      seen.add(entryKey(entry));
      found.push(entry);
      return true;
    };
    for (let current: SymbolEntry | undefined = start; current !== undefined && add(current); current = this.hierarchy.supertypesOf(current).parent);
    for (let at = 0; at < found.length; at += 1) {
      const entry = found[at];
      if (entry === undefined) break;
      for (const parent of this.hierarchy.supertypesOf(entry).interfaces) add(parent);
    }
    this.orders.set(key, found);
    return found;
  }

  /** The type that gives the class its `@Path`: the nearest class that has one, else the first direct interface with one of the nearest class that has such an interface. */
  private pathOrigin(resourceClass: SymbolEntry): SymbolEntry | undefined {
    let foundInterface: SymbolEntry | undefined;
    const seen = new Set<string>();
    for (let current: SymbolEntry | undefined = resourceClass; current !== undefined && !seen.has(entryKey(current)) && this.tick(); current = this.hierarchy.supertypesOf(current).parent) {
      this.index.budget.charge();
      seen.add(entryKey(current));
      if (this.classPathOf(current) !== undefined) return current;
      if (foundInterface === undefined) foundInterface = this.hierarchy.supertypesOf(current).interfaces.find((entry) => this.classPathOf(entry) !== undefined);
    }
    return foundInterface;
  }

  private declaredMethods(entry: SymbolEntry): readonly SymbolDecl[] {
    let table = this.members.get(entry.file);
    if (table === undefined) {
      table = new Map();
      for (const symbol of entry.file.symbols) {
        if (symbol.parent === undefined || symbol.kind !== "Method" || symbol.isConstructor === true) continue;
        // Jakarta REST §3.3.1: only public, non-static methods are resource methods.
        if (symbol.access !== undefined || symbol.isStatic === true) continue;
        const list = table.get(symbol.parent);
        if (list === undefined) table.set(symbol.parent, [symbol]);
        else list.push(symbol);
      }
      this.members.set(entry.file, table);
    }
    return table.get(entry.symbol.qualifiedName) ?? [];
  }

  private classPathOf(entry: SymbolEntry): JaxrsClass | undefined {
    const key = entryKey(entry);
    if (!this.classPaths.has(key)) this.classPaths.set(key, entry.symbol.annotations === undefined ? undefined : jaxrsClass(entry.file.imports, entry.symbol.annotations));
    return this.classPaths.get(key);
  }

  /**
   * The first declaration of the method `method` that has a JAX-RS annotation, searched as `AnnotatedMethod.findAnnotatedMethod` does: the declaration in `entry` (a type that does not declare
   * the method has it from its supertypes, which are searched next), then the superclass, then the interfaces. `doubts` collects what the search could not settle.
   */
  private findAnnotated(entry: SymbolEntry, method: Declared, seen: Set<string>, doubts: Set<string>): Declared | undefined {
    this.index.budget.charge();
    if (seen.has(entryKey(entry)) || !this.tick()) return undefined;
    seen.add(entryKey(entry));
    const sig = signature(method.symbol);
    const matching: Declared[] = [];
    for (const symbol of this.declaredMethods(entry)) {
      if (signature(symbol) !== sig) continue;
      const here: Declared = { entry, symbol };
      const relation = here.symbol === method.symbol ? "same" : relationOf(this.index, method, here);
      if (relation === "different") continue;
      if (relation === "maybe") doubts.add(OVERLOAD_REASON);
      matching.push(here);
    }
    if (matching.length > 1) doubts.add(OVERLOAD_REASON);
    const hit = matching.find((item) => jaxrsStops(item.entry.file.imports, item.symbol.annotations, item.symbol.parameterAnnotations) !== "no");
    if (hit !== undefined) {
      if (jaxrsStops(hit.entry.file.imports, hit.symbol.annotations, hit.symbol.parameterAnnotations) === "maybe") doubts.add(UNPROVEN_REASON);
      return hit;
    }
    const supertypes = this.hierarchy.supertypesOf(entry);
    if (supertypes.parent !== undefined) {
      const fromParent = this.findAnnotated(supertypes.parent, method, seen, doubts);
      if (fromParent !== undefined) return fromParent;
    }
    let fromInterface: Declared | undefined;
    for (const iface of supertypes.interfaces) {
      const found = this.findAnnotated(iface, method, new Set(seen), doubts);
      if (found === undefined) continue;
      if (fromInterface === undefined) fromInterface = found;
      else if (fromInterface.symbol !== found.symbol) doubts.add(INTERFACE_CONFLICT_REASON);
    }
    return fromInterface;
  }

  private handle(resourceClass: SymbolEntry): void {
    const origin = this.pathOrigin(resourceClass);
    const resource = origin === undefined ? undefined : this.classPathOf(origin);
    if (origin === undefined || resource === undefined) return;
    const inheritedClassPath = origin !== resourceClass;
    const order = this.order(resourceClass);
    const open = this.hierarchy.hasOpenChain(resourceClass);
    const candidates = new Map<string, Declared[]>();
    for (const entry of order) {
      for (const symbol of this.declaredMethods(entry)) {
        if (!this.tick()) return;
        const list = candidates.get(signature(symbol));
        const item = { entry, symbol };
        if (list === undefined) candidates.set(signature(symbol), [item]);
        else list.push(item);
      }
    }
    for (const list of candidates.values()) {
      for (const group of methodGroups(this.index, list)) {
        const handler = group.items.find((item) => item.entry.symbol.kind === "Class" && item.symbol.bodiless !== true) ?? group.items.find((item) => item.symbol.bodiless !== true);
        if (handler === undefined) continue;
        const doubts = new Set<string>();
        if (group.unsure) doubts.add(OVERLOAD_REASON);
        const annotated = this.findAnnotated(handler.entry, handler, new Set(), doubts);
        if (annotated === undefined || annotated.symbol.annotations === undefined) continue;
        // A Java class that holds the path and the annotations of the method itself has its routes read in its own file.
        const own = origin === resourceClass && annotated.entry === resourceClass;
        if (own && resourceClass.file.language === "java") continue;
        if (inheritedClassPath) doubts.add(INHERITED_CLASS_PATH_REASON);
        if (open && !own) doubts.add(OPEN_REASON);
        this.route(resourceClass, resource, annotated, handler, [...doubts][0]);
      }
    }
  }

  private route(
    resourceClass: SymbolEntry,
    resource: JaxrsClass,
    annotated: { entry: SymbolEntry; symbol: SymbolDecl },
    handler: { entry: SymbolEntry; symbol: SymbolDecl },
    reason: string | undefined,
  ): void {
    const name = handler.symbol.qualifiedName;
    const found = jaxrsRoutes(annotated.entry.file.imports, resource, annotated.symbol.annotations ?? [], name, { kind: "symbol", qualifiedName: name, file: handler.entry.file.path });
    for (const text of found.warnings) this.warn(handler.entry.file, text);
    const doubt = reason !== undefined && !this.index.budget.spent;
    for (const written of found.routes) {
      const involved = [annotated.entry.file, handler.entry.file, resourceClass.file];
      if (involved.some((file) => file.unreadable === true)) {
        for (const file of new Set(involved.filter((entry) => entry.unreadable === true))) this.result.skipped.set(file, (this.result.skipped.get(file) ?? 0) + 1);
        continue;
      }
      const route: RouteDecl = { ...written, ...(doubt ? { classification: "heuristic" as const, doubt: reason ?? OPEN_REASON } : {}) };
      const key = [annotated.entry.file.path, route.verb, route.path, handler.entry.file.path, name, String(route.line)].join("\u0000");
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.result.routes.push({ file: annotated.entry.file, route });
    }
  }

  run(): SpringRoutes {
    for (const file of this.index.files) {
      // A file costs one step and each class it declares costs the steps of its search; the members of a class are read only for a class with a JAX-RS path.
      this.index.budget.charge();
      for (const symbol of file.symbols) {
        if (this.shouldStop() || this.work > MAX_WORK) return this.result;
        if (symbol.kind !== "Class" || symbol.abstractType === true || symbol.annotationType === true) continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry !== undefined) this.handle(entry);
      }
    }
    return this.result;
  }
}

/** The JAX-RS routes of the request that rest on an inherited annotation (see the header). */
export function jaxrsHandlerRoutes(index: SymbolIndex, hierarchy: Hierarchy, shouldStop: () => boolean = () => false): SpringRoutes {
  if (index.settings.language === "php") return { routes: [], warnings: [], skipped: new Map() };
  return new Walk(index, hierarchy, shouldStop).run();
}
