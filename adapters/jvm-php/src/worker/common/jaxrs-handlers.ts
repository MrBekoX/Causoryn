/**
 * The JAX-RS routes that rest on an inherited annotation. Jersey registers a concrete class that has a class-level `@Path` (found on the class, its superclasses, then its interfaces) and
 * maps the methods of the class: the annotations of a method are the ones of the first declaration in the class hierarchy that has any (the method itself, then the methods it overrides in
 * the superclasses, then in the interfaces; JAX-RS 3.6, Jersey `ModelHelper`), and the handler is the most specific method of the class. A Java class that has the `@Path` and the method
 * annotations itself is read in its own file (`java/routes.ts`); every other case is derived here, for Java and Kotlin.
 */
import type { OutlineFile, RouteDecl, SymbolDecl } from "../types.js";
import { entryKey, type SymbolEntry } from "./entries.js";
import type { Hierarchy } from "./hierarchy.js";
import { isJaxrsAnnotation, jaxrsClass, jaxrsRoutes, type JaxrsClass } from "./jaxrs-routes.js";
import type { SpringRoutes } from "./spring-handlers.js";
import type { SymbolIndex } from "./symbols.js";

/** Most types of one hierarchy that are searched. */
const MAX_ORDER = 64;
/** Most steps (types and members) the walk takes in one request. */
const MAX_WORK = 2_000_000;
const OPEN_REASON = "a supertype outside the request may carry the annotation that the framework finds first, so the path or the verb of this route may differ";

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

  /** The types a search visits: the class, its superclasses, then the interfaces of all of them (Jersey looks in the class and its superclasses before the interfaces). */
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

  private declaredMethods(entry: SymbolEntry): readonly SymbolDecl[] {
    let table = this.members.get(entry.file);
    if (table === undefined) {
      table = new Map();
      for (const symbol of entry.file.symbols) {
        if (symbol.parent === undefined || symbol.kind !== "Method" || symbol.isConstructor === true) continue;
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

  private handle(resourceClass: SymbolEntry): void {
    const order = this.order(resourceClass);
    const origin = order.find((entry) => this.classPathOf(entry) !== undefined);
    const resource = origin === undefined ? undefined : this.classPathOf(origin);
    if (origin === undefined || resource === undefined) return;
    const open = this.hierarchy.hasOpenChain(resourceClass);
    const candidates = new Map<string, { entry: SymbolEntry; symbol: SymbolDecl }[]>();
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
      const annotated = list.find((item) => (item.symbol.annotations ?? []).some((annotation) => isJaxrsAnnotation(item.entry.file.imports, annotation)));
      if (annotated === undefined || annotated.symbol.annotations === undefined) continue;
      // A Java class that holds the path and the annotations of the method itself has its routes read in its own file.
      const own = origin === resourceClass && annotated.entry === resourceClass;
      if (own && resourceClass.file.language === "java") continue;
      const handler = list.find((item) => item.entry.symbol.kind === "Class" && item.symbol.bodiless !== true) ?? list.find((item) => item.symbol.bodiless !== true);
      if (handler === undefined) continue;
      this.route(resourceClass, resource, annotated, handler, open && !own);
    }
  }

  private route(
    resourceClass: SymbolEntry,
    resource: JaxrsClass,
    annotated: { entry: SymbolEntry; symbol: SymbolDecl },
    handler: { entry: SymbolEntry; symbol: SymbolDecl },
    doubtful: boolean,
  ): void {
    const name = handler.symbol.qualifiedName;
    const found = jaxrsRoutes(annotated.entry.file.imports, resource, annotated.symbol.annotations ?? [], name, { kind: "symbol", qualifiedName: name, file: handler.entry.file.path });
    for (const text of found.warnings) this.warn(handler.entry.file, text);
    const doubt = doubtful && !this.index.budget.spent;
    for (const written of found.routes) {
      const involved = [annotated.entry.file, handler.entry.file, resourceClass.file];
      if (involved.some((file) => file.unreadable === true)) {
        for (const file of new Set(involved.filter((entry) => entry.unreadable === true))) this.result.skipped.set(file, (this.result.skipped.get(file) ?? 0) + 1);
        continue;
      }
      const route: RouteDecl = { ...written, ...(doubt ? { classification: "heuristic" as const, doubt: OPEN_REASON } : {}) };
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
