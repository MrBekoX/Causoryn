/**
 * The Spring routes of a request. Spring registers the concrete classes whose type hierarchy carries a stereotype (`@Controller`, `@RestController`, or a composed annotation that stands
 * for one; `@RequestMapping` alone does not make a handler, spring-webmvc 6.2 and 7.1 `RequestMappingHandlerMapping.isHandler`), and maps each method that is the most specific one of its
 * signature in the class. The mapping annotation of a method is the first one found on it, then on the methods it overrides, searching the declaring class, its interfaces and then its
 * superclass (merged annotations, type hierarchy search); the class-level mapping is the first one found the same way on the class. The two are combined as `RequestMappingInfo.combine`
 * does: the patterns with `PathPattern.combine` (`path-pattern.ts`), the request methods by union. A route is `verified` when every annotation it rests on is proven by the imports of its
 * file and nothing outside the request can change which annotation wins; it is `heuristic` otherwise.
 */
import type { OutlineFile, RouteAnnotation, RouteDecl, SymbolDecl } from "../types.js";
import { combinePatterns } from "./path-pattern.js";
import type { Hierarchy } from "./hierarchy.js";
import { scanAnnotations, pathsOfMapping, verbsOfMapping, type Mapping, type Scan } from "./spring-mappings.js";
import { entryKey, type SymbolEntry, type SymbolIndex } from "./symbols.js";
import { methodGroups, relationOf, type Declared, type MethodGroup } from "./overload-groups.js";

/** A route together with the file that holds its mapping annotation. */
export interface DerivedRoute {
  readonly file: OutlineFile;
  readonly route: RouteDecl;
}

export interface SpringRoutes {
  readonly routes: DerivedRoute[];
  /** The warnings by the file whose declaration they are about (the handler's file). */
  readonly warnings: { readonly file: OutlineFile; readonly text: string }[];
  /** The routes that were left out because a file they rest on could not be read completely, by file. */
  readonly skipped: Map<OutlineFile, number>;
}

/** Most routes one handler method may produce (path prefixes times paths times verbs). */
const MAX_ROUTES_PER_MEMBER = 64;
/** Most types of one hierarchy that are searched. */
const MAX_ORDER = 64;
/** Most steps (types, members, links) the Spring walk takes in one request; past it no more handlers are looked at, and a warning says so. */
const MAX_SPRING_WORK = 2_000_000;
const OPEN_REASON = "a supertype outside the request may carry the mapping that the framework finds first, so the path or the request method of this route may differ";
const OVERLOAD_REASON = "the parameter types of this method and of a method it may override cannot be compared, so the mapping that the framework finds first may differ";

function signature(symbol: SymbolDecl): string {
  return `${symbol.name}/${String(symbol.arity ?? "?")}`;
}

function isConcreteClass(symbol: SymbolDecl): boolean {
  return symbol.kind === "Class" && symbol.abstractType !== true && symbol.annotationType !== true;
}

class Walk {
  private readonly orders = new Map<string, SymbolEntry[]>();
  private readonly members = new Map<OutlineFile, Map<string, SymbolDecl[]>>();
  private readonly seen = new Set<string>();
  private readonly texts = new Set<string>();
  private work = 0;
  readonly result: SpringRoutes = { routes: [], warnings: [], skipped: new Map() };

  constructor(
    private readonly index: SymbolIndex,
    private readonly hierarchy: Hierarchy,
    private readonly shouldStop: () => boolean,
  ) {}

  /** Counts `steps` of the walk against its own cap; false once the cap is passed. The functions that read the shared collections charge the budget of the request themselves; a spent budget does not stop the walk, its edges are downgraded instead (`budgetGuard`). */
  private tick(steps = 1): boolean {
    this.work += steps;
    return this.work <= MAX_SPRING_WORK;
  }

  private warn(file: OutlineFile, text: string): void {
    const key = `${file.path}\u0000${text}`;
    if (this.texts.has(key)) return;
    this.texts.add(key);
    this.result.warnings.push({ file, text });
  }

  private scan(entry: SymbolEntry, annotations: readonly RouteAnnotation[] | undefined): Scan {
    return annotations === undefined ? { unread: false } : scanAnnotations(this.index, entry, annotations);
  }

  /** The types a class search visits, in the order of the merged-annotation search: the class, then each interface (and its super-interfaces), then the superclass and what it brings. */
  private order(start: SymbolEntry): SymbolEntry[] {
    const key = entryKey(start);
    const known = this.orders.get(key);
    if (known !== undefined) return known;
    const found: SymbolEntry[] = [];
    const seen = new Set<string>();
    const visit = (entry: SymbolEntry): void => {
      this.index.budget.charge();
      if (found.length >= MAX_ORDER || seen.has(entryKey(entry)) || !this.tick()) return;
      seen.add(entryKey(entry));
      found.push(entry);
      const supertypes = this.hierarchy.supertypesOf(entry);
      for (const parent of supertypes.interfaces) visit(parent);
      if (supertypes.parent !== undefined) visit(supertypes.parent);
    };
    visit(start);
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

  /** The concrete classes that a stereotype reaches: the classes at or below a type that carries one. */
  private handlerClasses(): SymbolEntry[] {
    const types: SymbolEntry[] = [];
    const carriers: SymbolEntry[] = [];
    for (const file of this.index.files) {
      this.index.budget.charge(file.symbols.length);
      for (const symbol of file.symbols) {
        if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
        const entry = this.index.entryOf(file.path, symbol.qualifiedName);
        if (entry === undefined) continue;
        types.push(entry);
        if (symbol.annotations !== undefined && this.scan(entry, symbol.annotations).stereotype !== undefined) carriers.push(entry);
      }
    }
    if (carriers.length === 0) return [];
    const children = new Map<string, SymbolEntry[]>();
    for (const entry of types) {
      this.index.budget.charge();
      if (!this.tick()) return [];
      for (const parent of this.hierarchy.supertypesOf(entry).inset) {
        const list = children.get(entryKey(parent));
        if (list === undefined) children.set(entryKey(parent), [entry]);
        else list.push(entry);
      }
    }
    const reached = new Set<string>();
    const stack = [...carriers];
    const found: SymbolEntry[] = [];
    while (stack.length > 0) {
      const entry = stack.pop() as SymbolEntry;
      this.index.budget.charge();
      if (reached.has(entryKey(entry)) || !this.tick()) continue;
      reached.add(entryKey(entry));
      if (isConcreteClass(entry.symbol)) found.push(entry);
      stack.push(...(children.get(entryKey(entry)) ?? []));
    }
    return found;
  }

  /** The first mapping that the search over `order` finds: a request mapping anywhere before an exchange mapping. */
  private firstMapping(entries: readonly SymbolEntry[], scanOf: (entry: SymbolEntry) => Scan | undefined): { readonly mapping: Mapping; readonly origin: SymbolEntry } | undefined {
    let exchange: { mapping: Mapping; origin: SymbolEntry } | undefined;
    for (const entry of entries) {
      const mapping = scanOf(entry)?.mapping;
      if (mapping === undefined) continue;
      if (mapping.family === "request") return { mapping, origin: entry };
      exchange ??= { mapping, origin: entry };
    }
    return exchange;
  }

  private handle(handlerClass: SymbolEntry): void {
    const order = this.order(handlerClass);
    const stereotype = order.map((entry) => this.scan(entry, entry.symbol.annotations).stereotype).find((found) => found !== undefined);
    if (stereotype === undefined) return;
    const typeInfo = this.firstMapping(order, (entry) => this.scan(entry, entry.symbol.annotations));
    const upTo = typeInfo === undefined ? order : order.slice(0, order.indexOf(typeInfo.origin) + 1);
    const classUnread = upTo.some((entry) => this.scan(entry, entry.symbol.annotations).unread);
    const open = this.hierarchy.hasOpenChain(handlerClass);
    // Which method of each signature the class runs: a class method before an interface method, the nearest declaration first. Methods of one name and arity are told apart by their
    // parameter types: `find(String)` of a superclass is not overridden by `find(Long)`.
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
    for (const [sig, list] of candidates) {
      for (const group of methodGroups(this.index, list)) {
        const concrete = group.items.filter((item) => item.symbol.bodiless !== true);
        const chosen = concrete.find((item) => item.entry.symbol.kind === "Class") ?? concrete[0];
        if (chosen === undefined) continue;
        for (const item of group.items) if (item.entry === chosen.entry) this.route(handlerClass, stereotype, typeInfo, classUnread, open, item.entry, item.symbol, sig, group);
      }
    }
  }

  private route(
    handlerClass: SymbolEntry,
    stereotype: NonNullable<Scan["stereotype"]>,
    typeInfo: { readonly mapping: Mapping; readonly origin: SymbolEntry } | undefined,
    classUnread: boolean,
    open: boolean,
    owner: SymbolEntry,
    method: SymbolDecl,
    sig: string,
    group: MethodGroup,
  ): void {
    const handler = method.qualifiedName;
    const ownScan = this.scan(owner, method.annotations);
    if (ownScan.unread) {
      this.warn(owner.file, `the annotations of ${handler} were not read completely, so its routes were not emitted`);
      return;
    }
    let found = ownScan.mapping === undefined ? undefined : { mapping: ownScan.mapping, origin: owner };
    let overloadDoubt = group.unsure ? OVERLOAD_REASON : undefined;
    if (found === undefined) {
      // The methods that this one overrides or implements, searched as a class hierarchy is: the declaring class, its interfaces, then its superclass. A method of the same name and
      // arity whose parameter types are provably other ones is an overload, not an overridden method; one that may or may not be the same one makes the route `heuristic`.
      const overridden = this.order(owner).filter((entry) => entry !== owner);
      found = this.firstMapping(overridden, (entry) => {
        const same = this.declaredMethods(entry).filter((symbol) => signature(symbol) === sig);
        for (const symbol of same) {
          const relation = relationOf(this.index, { entry: owner, symbol: method }, { entry, symbol });
          if (relation === "different") continue;
          const scan = this.scan(entry, symbol.annotations);
          if (scan.mapping !== undefined) {
            if (relation === "maybe") overloadDoubt = OVERLOAD_REASON;
            return scan;
          }
        }
        return undefined;
      });
    }
    if (found === undefined) return;
    const mapping = found.mapping;
    if (classUnread || (typeInfo !== undefined && pathsOfMapping(typeInfo.mapping).dynamic)) {
      this.warn(
        owner.file,
        classUnread
          ? `the annotations of the class that holds ${handler} were not read completely, so its routes were not emitted`
          : `the class-level path of ${handler} is not a string literal, so its routes were not emitted`,
      );
      return;
    }
    const ownPaths = pathsOfMapping(mapping);
    if (ownPaths.dynamic) this.warn(owner.file, `a route path of ${handler} is not a string literal, so that route was not emitted`);
    const methodVerbs = verbsOfMapping(mapping);
    const classVerbs = typeInfo === undefined ? { verbs: [] as string[], dynamic: false } : verbsOfMapping(typeInfo.mapping);
    const dynamicVerb = methodVerbs.dynamic || classVerbs.dynamic;
    if (dynamicVerb) this.warn(owner.file, `a request method of ${handler} is not a known HTTP method name, so that method was not emitted`);
    const united = [...new Set([...classVerbs.verbs, ...methodVerbs.verbs])];
    const verbs = united.length === 0 && !dynamicVerb ? ["ANY"] : united;
    const paths = ownPaths.paths.length === 0 && !ownPaths.dynamic ? [""] : ownPaths.paths;
    const classPaths = typeInfo === undefined ? [""] : pathsOfMapping(typeInfo.mapping).paths;
    const prefixes = classPaths.length === 0 ? [""] : classPaths;
    const doubtful = open && !this.index.budget.spent && (ownScan.mapping === undefined || typeInfo?.origin !== handlerClass);
    const proven = stereotype.evidence === "verified" && mapping.evidence === "verified" && (typeInfo === undefined || typeInfo.mapping.evidence === "verified");
    // A mapping that rests on a composed annotation read in a way the Spring versions do not agree on is never verified.
    const mappingDoubt = mapping.doubt ?? typeInfo?.mapping.doubt ?? overloadDoubt;
    const classification = proven && !doubtful && mappingDoubt === undefined ? "verified" : "heuristic";
    const heads = classification === "verified" ? [...new Set([...stereotype.heads, ...(typeInfo?.mapping.heads ?? []), ...mapping.heads])] : [];
    const involved = [mapping.file, owner.file, handlerClass.file];
    if (involved.some((file) => file.unreadable === true)) {
      for (const file of new Set(involved.filter((entry) => entry.unreadable === true))) this.result.skipped.set(file, (this.result.skipped.get(file) ?? 0) + prefixes.length * paths.length * verbs.length);
      return;
    }
    let made = 0;
    for (const prefix of prefixes) {
      for (const path of paths) {
        const combined = combinePatterns(prefix, path);
        if (combined === undefined) {
          this.warn(owner.file, `the class-level and the method-level path of ${handler} cannot be combined by the rules that are modelled, so that route was not emitted`);
          continue;
        }
        for (const verb of verbs) {
          made += 1;
          if (made > MAX_ROUTES_PER_MEMBER) {
            this.warn(owner.file, `more than ${String(MAX_ROUTES_PER_MEMBER)} routes were declared for ${handler}; the rest were not emitted`);
            return;
          }
          const route: RouteDecl = {
            verb,
            path: combined === "" ? "/" : combined,
            handler: { kind: "symbol", qualifiedName: handler, file: owner.file.path },
            framework: "spring",
            classification,
            ...(heads.length === 0 ? {} : { qualifiedHeads: heads }),
            ...(mappingDoubt !== undefined ? { doubt: mappingDoubt } : doubtful ? { doubt: OPEN_REASON } : {}),
            line: mapping.use.line || method.span.startLine,
            endLine: mapping.use.endLine || method.span.endLine,
          };
          const key = [mapping.file.path, route.verb, route.path, owner.file.path, handler, String(route.line)].join("\u0000");
          if (this.seen.has(key)) continue;
          this.seen.add(key);
          this.result.routes.push({ file: mapping.file, route });
        }
      }
    }
  }

  run(): SpringRoutes {
    for (const handlerClass of this.handlerClasses()) {
      if (this.shouldStop()) break;
      if (this.work > MAX_SPRING_WORK) {
        this.warn(handlerClass.file, `the Spring routes of ${handlerClass.symbol.qualifiedName} and of the classes after it were not derived: the request is too large for the analysis of inherited mappings`);
        break;
      }
      this.handle(handlerClass);
    }
    return this.result;
  }
}

/** The Spring routes of the request (see the header). */
export function springRoutes(index: SymbolIndex, hierarchy: Hierarchy, shouldStop: () => boolean = () => false): SpringRoutes {
  // Spring is a JVM framework: a request in another language has no such routes and pays nothing for them.
  if (index.settings.language === "php") return { routes: [], warnings: [], skipped: new Map() };
  return new Walk(index, hierarchy, shouldStop).run();
}
