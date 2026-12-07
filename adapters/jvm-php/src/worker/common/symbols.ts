/**
 * The symbol index of one request and the name scoping rules that are the same in every language:
 * which declarations exist, which names a file can see through its imports and its namespace, and
 * which type a written name stands for. Everything is derived from outlines, in pure JavaScript.
 */
import type { NodeKind, NodeRef } from "../facts.js";
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import type { ImportDecl, OutlineFile, PropertyDecl, SymbolDecl, TestDecl, TreeSitterLanguage } from "../types.js";

/** Bound of the memo of bound type names; it is cleared when it is full. */
const MAX_TYPE_NAME_CACHE = 200_000;

/** Language settings the resolvers need. */
export interface ResolverSettings {
  /**
   * The language of the request. It selects the visibility and receiver rules of the language
   * (`MemberAccess`, Kotlin receivers and extensions, PHP magic methods and import kinds). Absent means
   * that no language rule is modelled (every declaration is accessible, imports share one namespace).
   */
  readonly language?: TreeSitterLanguage;
  /** Separator between namespace segments. */
  readonly separator: "." | "\\";
  /** True when an unknown function in a namespace is looked up in the global namespace (PHP). */
  readonly globalFunctionFallback: boolean;
  /**
   * False when a call without a receiver never reaches a method of the enclosing type or its
   * supertypes (PHP needs `$this->`, `self::` or `static::`); the call is a function call. Absent means true.
   */
  readonly bareCallsReachMembers?: boolean;
  /** True when a constructor is inherited by the subtypes (PHP `__construct`); Java and Kotlin constructors are not. Absent means false. */
  readonly inheritedConstructors?: boolean;
  /**
   * True when a trait a class uses beats the members the class inherits from its parent (PHP), which
   * decides the order of the lookup that picks the target of a call. Absent means false.
   */
  readonly traitsOverrideInherited?: boolean;
  /**
   * True when a call reaches the declaration of its name whatever the number of arguments (PHP has no
   * overloading and accepts extra arguments), so a candidate is chosen by name only. Absent means false.
   */
  readonly matchByName?: boolean;
  /** True when method and function names are compared without regard to ASCII case (PHP). Absent means false. */
  readonly foldNames?: boolean;
  /**
   * True when the request is known to miss files (the host withheld some, or some were skipped): a
   * resolution whose proof is the absence of a closer declaration is then capped at `heuristic`. Absent means false.
   */
  readonly incomplete?: boolean;
}

/** A declaration together with the file it is in. */
export interface SymbolEntry {
  readonly symbol: SymbolDecl;
  readonly file: OutlineFile;
}

/** What a type name written in a file stands for. */
export type TypeResolution =
  /** A type declared in the request; `others` lists more declarations with the same qualified name. */
  | {
      readonly kind: "inset";
      readonly entry: SymbolEntry;
      readonly others: readonly SymbolEntry[];
      /** True when the name was bound through a wildcard import: a declaration of the same name in a file that was not analyzed would win. */
      readonly byWildcard?: true;
    }
  /** A type outside the request. `established` is true when an import names it. */
  | { readonly kind: "external"; readonly name: string; readonly established: boolean };

/** The imports of one file, grouped by how a name is looked up. */
interface FileScope {
  /** Local name (see `foldName`) -> explicit imports of a type (and, outside PHP, of a function). */
  readonly explicit: Map<string, ImportDecl[]>;
  /** Local name (see `foldName`) -> explicit imports that name a function: `explicit` outside PHP, `use function` in PHP (functions and classes are separate namespaces). */
  readonly callables: Map<string, ImportDecl[]>;
  readonly wildcards: ImportDecl[];
  /** Imported static member name -> imports (`import static a.b.C.m`). */
  readonly staticMembers: Map<string, ImportDecl[]>;
  /** `import static a.b.C.*` and `import a.b.C.*` of a type. */
  readonly staticWildcards: ImportDecl[];
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** True when a call with `callArity` arguments (`-1`: not countable) fits the parameters of `symbol`. */
export function arityAccepts(symbol: SymbolDecl, callArity: number): boolean {
  if (callArity < 0 || symbol.arity === undefined) return true;
  const minimum = symbol.minArity ?? (symbol.variadic === true ? Math.max(0, symbol.arity - 1) : symbol.arity);
  return callArity >= minimum && (symbol.variadic === true || callArity <= symbol.arity);
}

/** Key of a declaration: its file and qualified name. */
export function entryKey(entry: SymbolEntry): string {
  return `${entry.file.path}\u0000${entry.symbol.qualifiedName}`;
}

/**
 * What a call needs to know about the declarations it can reach: how many distinct nodes there are,
 * and the first `MAX_AMBIGUITY_CANDIDATES` of them in canonical (`entryKey`) order. Overloads share
 * one node, so they count once. Holding only these keeps the result of one call site small however
 * many overloads a name has.
 */
export interface Selection {
  readonly count: number;
  readonly first: readonly SymbolEntry[];
}

/** The selection of no declaration. */
export const NO_SELECTION: Selection = { count: 0, first: [] };

/**
 * Selects the canonical first declarations of `entries` in one pass: the result is the same as
 * sorting the distinct nodes by `entryKey` and slicing, without sorting them. A node that appears
 * more than once (overloads share one) is counted once and keeps its first entry.
 */
export function selectFirst(entries: Iterable<SymbolEntry>, limit: number = MAX_AMBIGUITY_CANDIDATES): Selection {
  const keys: string[] = [];
  const first: SymbolEntry[] = [];
  const seen = new Set<string>();
  let count = 0;
  for (const entry of entries) {
    const key = entryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    count += 1;
    if (limit <= 0) continue;
    if (first.length === limit && key >= (keys[limit - 1] ?? "")) continue;
    let at = first.length;
    while (at > 0 && key < (keys[at - 1] ?? "")) at -= 1;
    first.splice(at, 0, entry);
    keys.splice(at, 0, key);
    if (first.length > limit) {
      first.pop();
      keys.pop();
    }
  }
  return count === 0 ? NO_SELECTION : { count, first };
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** A property together with the type that declares it. */
export interface PropertyEntry {
  readonly owner: SymbolEntry;
  readonly access: PropertyDecl["access"];
}

/** The index over all outlines of a request. */
export class SymbolIndex {
  readonly files: readonly OutlineFile[];
  private readonly byQualifiedName = new Map<string, SymbolEntry[]>();
  private readonly membersByOwner = new Map<string, Map<string, SymbolEntry[]>>();
  /** The companion object of a class by the qualified name of the class (Kotlin). */
  private readonly companions = new Map<string, SymbolEntry>();
  private readonly byFile = new Map<string, Map<string, SymbolEntry>>();
  private readonly namespaces = new Map<string, OutlineFile[]>();
  /** Every namespace of a file and each of its parents, so `hasNamespace` is one lookup. */
  private readonly namespacePrefixes = new Set<string>();
  private readonly typeNames = new Map<string, TypeResolution>();
  private readonly scopes = new Map<string, FileScope>();
  private readonly testKeys = new Set<string>();
  private readonly outlines = new Map<string, OutlineFile>();
  /** Per namespace and name, the files that declare that top-level name in that namespace; built on the first question. */
  private topLevelByNamespace: Map<string, Map<string, OutlineFile[]>> | undefined;
  /** The extension functions (Kotlin) by name; built on the first question. */
  private extensionTable: Map<string, SymbolEntry[]> | undefined;
  /** The properties of the types (Kotlin) by name; built on the first question. */
  private propertyTable: Map<string, PropertyEntry[]> | undefined;
  /** The same properties by name and owner key, so that one receiver asks for its own types only; built with `propertyTable`. */
  private propertiesByOwner: Map<string, PropertyEntry[]> | undefined;
  /** The folded implicit member names of each declaration that has any, so that a question is one lookup (a record may have many components). */
  private readonly implicitNames = new WeakMap<readonly string[], Set<string>>();
  /** Every simple name that a top-level property, constant or type alias of the request declares; built on the first question. */
  private topLevelNameSet: Set<string> | undefined;
  /** The function and method declarations by simple name (constructors and tests left out); built on the first question. */
  private callableTable: Map<string, SymbolEntry[]> | undefined;
  /** The functions by their qualified name with ASCII case folded (only when `foldNames` is set); built on the first question. */
  private functionsFolded: Map<string, SymbolEntry[]> | undefined;

  constructor(
    files: readonly OutlineFile[],
    readonly settings: ResolverSettings,
  ) {
    this.files = [...files].sort((left, right) => compare(left.path, right.path));
    for (const file of this.files) {
      this.outlines.set(file.path, file);
      push(this.namespaces, file.namespace, file);
      this.addNamespacePrefixes(file.namespace);
      for (const symbol of file.symbols) this.addEntry({ symbol, file });
    }
  }

  private addNamespacePrefixes(namespace: string): void {
    let current = namespace;
    while (current !== "" && !this.namespacePrefixes.has(current)) {
      this.namespacePrefixes.add(current);
      const cut = current.lastIndexOf(this.settings.separator);
      current = cut < 0 ? "" : current.slice(0, cut);
    }
  }

  /** The key of a method or function name: the name itself, or in a language whose names ignore case (PHP) with ASCII upper case folded. */
  foldName(name: string): string {
    return this.settings.foldNames === true ? name.replace(/[A-Z]+/gu, (upper) => upper.toLowerCase()) : name;
  }

  private addEntry(entry: SymbolEntry): void {
    const { symbol, file } = entry;
    push(this.byQualifiedName, symbol.qualifiedName, entry);
    let local = this.byFile.get(file.path);
    if (local === undefined) {
      local = new Map();
      this.byFile.set(file.path, local);
    }
    if (!local.has(symbol.qualifiedName)) local.set(symbol.qualifiedName, entry);
    if (symbol.parent !== undefined) {
      let members = this.membersByOwner.get(symbol.parent);
      if (members === undefined) {
        members = new Map();
        this.membersByOwner.set(symbol.parent, members);
      }
      push(members, this.foldName(symbol.name), entry);
      if (symbol.companion === true && !this.companions.has(symbol.parent)) this.companions.set(symbol.parent, entry);
    }
  }

  /**
   * Records which declarations are tests: a replacing test turns the declaration with its qualified
   * name into a Test; any other test adds a new declaration.
   */
  registerTests(accepted: readonly { readonly file: OutlineFile; readonly test: TestDecl }[]): void {
    for (const { file, test } of accepted) {
      const key = `${file.path}\u0000${test.qualifiedName}`;
      this.testKeys.add(key);
      if (test.replaces && this.byFile.get(file.path)?.has(test.qualifiedName) === true) continue;
      const symbol: SymbolDecl = {
        kind: "Method",
        qualifiedName: test.qualifiedName,
        name: test.name,
        ...(test.parent === undefined ? {} : { parent: test.parent }),
        span: test.span,
      };
      this.addEntry({ symbol, file });
    }
  }

  /** Graph kind of a declaration (a test is a `Test`). */
  kindOf(entry: SymbolEntry): NodeKind {
    return this.testKeys.has(entryKey(entry)) ? "Test" : entry.symbol.kind;
  }

  /** True for a declaration that is a test. */
  isTest(entry: SymbolEntry): boolean {
    return this.testKeys.has(entryKey(entry));
  }

  /** Reference to the node of a declaration. */
  refOf(entry: SymbolEntry): NodeRef {
    return { kind: this.kindOf(entry), qualifiedName: entry.symbol.qualifiedName, relativePath: entry.file.path };
  }

  /** True when a call with `callArity` arguments can reach `symbol`: its parameters fit, or the language chooses a declaration by name only (PHP). */
  accepts(symbol: SymbolDecl, callArity: number): boolean {
    return this.settings.matchByName === true || arityAccepts(symbol, callArity);
  }

  /**
   * True when a constructor call with `callArity` arguments can reach `symbol`. Where a call reaches the
   * declaration of its name whatever the argument count (PHP accepts extra arguments), the call still
   * needs the parameters that have no default: fewer arguments do not match.
   */
  acceptsConstructor(symbol: SymbolDecl, callArity: number): boolean {
    if (this.settings.matchByName !== true) return arityAccepts(symbol, callArity);
    if (callArity < 0 || symbol.arity === undefined) return true;
    return callArity >= (symbol.minArity ?? (symbol.variadic === true ? Math.max(0, symbol.arity - 1) : symbol.arity));
  }

  /** Declarations with a qualified name, in path order. */
  lookup(qualifiedName: string): readonly SymbolEntry[] {
    return this.byQualifiedName.get(qualifiedName) ?? [];
  }

  /** Types (classes and interfaces) with a qualified name. */
  lookupTypes(qualifiedName: string): SymbolEntry[] {
    return this.lookup(qualifiedName).filter((entry) => entry.symbol.kind === "Class" || entry.symbol.kind === "Interface");
  }

  /** The declaration of a qualified name inside one file. */
  entryOf(path: string, qualifiedName: string): SymbolEntry | undefined {
    return this.byFile.get(path)?.get(qualifiedName);
  }

  /** Members named `name` (see `foldName`) that are declared in the type with qualified name `owner`. */
  membersOf(owner: string, name: string): readonly SymbolEntry[] {
    return this.membersByOwner.get(owner)?.get(this.foldName(name)) ?? [];
  }

  /** The functions with the qualified name `qualifiedName`; in PHP the namespace and the name ignore ASCII case. */
  lookupFunctions(qualifiedName: string): readonly SymbolEntry[] {
    if (this.settings.foldNames !== true) return this.lookup(qualifiedName).filter((entry) => entry.symbol.kind === "Function");
    if (this.functionsFolded === undefined) {
      const table = new Map<string, SymbolEntry[]>();
      for (const [name, entries] of this.byQualifiedName) {
        for (const entry of entries) if (entry.symbol.kind === "Function") push(table, this.foldName(name), entry);
      }
      this.functionsFolded = table;
    }
    return this.functionsFolded.get(this.foldName(qualifiedName)) ?? [];
  }

  /**
   * The extensions named `name` that the request declares (Kotlin): the extension functions (a function with a
   * receiver type) and the extension properties, which a call reaches through `invoke`. An extension property is
   * given a declaration of its own that is not a node of the graph.
   */
  extensionsNamed(name: string): readonly SymbolEntry[] {
    if (this.extensionTable === undefined) {
      const table = new Map<string, SymbolEntry[]>();
      for (const file of this.files) {
        for (const symbol of file.symbols) if (symbol.receiver !== undefined) push(table, symbol.name, { symbol, file });
        for (const property of file.extensionProperties ?? []) {
          const symbol: SymbolDecl = {
            kind: "Function",
            qualifiedName: this.join(property.namespace, `${property.receiver}.${property.name}`),
            name: property.name,
            span: { startLine: 1, endLine: 1 },
            namespace: property.namespace,
            receiver: property.receiver,
            ...(property.receiverAny === true ? { receiverAny: true as const } : {}),
          };
          push(table, property.name, { symbol, file });
        }
      }
      this.extensionTable = table;
    }
    return this.extensionTable.get(name) ?? [];
  }

  /** True when a top-level property, constant or type alias of the request has the simple name `name`: an extension written on it may be on a type alias. */
  declaresTopLevelName(name: string): boolean {
    if (this.topLevelNameSet === undefined) {
      const names = new Set<string>();
      for (const file of this.files) for (const declared of file.topLevelNames ?? []) names.add(declared);
      this.topLevelNameSet = names;
    }
    return this.topLevelNameSet.has(name);
  }

  /** The functions and methods of the request named `name`, constructors and tests left out. */
  callablesNamed(name: string): readonly SymbolEntry[] {
    if (this.callableTable === undefined) {
      const table = new Map<string, SymbolEntry[]>();
      for (const file of this.files) {
        for (const symbol of file.symbols) {
          if ((symbol.kind === "Function" || symbol.kind === "Method") && symbol.isConstructor !== true) push(table, symbol.name, { symbol, file });
        }
      }
      this.callableTable = table;
    }
    return this.callableTable.get(name) ?? [];
  }

  /** True when the type `entry` has a member named `name` that it does not declare (see `SymbolDecl.implicitMembers`). */
  hasImplicitMember(entry: SymbolEntry, name: string): boolean {
    const implicit = entry.symbol.implicitMembers;
    if (implicit === undefined) return false;
    let folded = this.implicitNames.get(implicit);
    if (folded === undefined) {
      folded = new Set(implicit.map((member) => this.foldName(member)));
      this.implicitNames.set(implicit, folded);
    }
    return folded.has(this.foldName(name));
  }

  /** The properties named `name` that the types of the request declare (Kotlin); a call may reach one through `invoke`. */
  propertiesNamed(name: string): readonly PropertyEntry[] {
    return this.propertyTables().byName.get(name) ?? [];
  }

  /** The properties named `name` that the type `owner` itself declares (Kotlin). */
  propertiesOf(name: string, owner: SymbolEntry): readonly PropertyEntry[] {
    return this.propertyTables().byOwner.get(`${name}\u0000${entryKey(owner)}`) ?? [];
  }

  private propertyTables(): { readonly byName: Map<string, PropertyEntry[]>; readonly byOwner: Map<string, PropertyEntry[]> } {
    if (this.propertyTable === undefined || this.propertiesByOwner === undefined) {
      const byName = new Map<string, PropertyEntry[]>();
      const byOwner = new Map<string, PropertyEntry[]>();
      for (const file of this.files) {
        for (const property of file.properties ?? []) {
          const owner = this.entryOf(file.path, property.owner);
          if (owner === undefined) continue;
          push(byName, property.name, { owner, access: property.access });
          push(byOwner, `${property.name}\u0000${entryKey(owner)}`, { owner, access: property.access });
        }
      }
      this.propertyTable = byName;
      this.propertiesByOwner = byOwner;
    }
    return { byName: this.propertyTable, byOwner: this.propertiesByOwner };
  }

  /** The companion object of a class, when the request declares one: its members are implicit receivers inside the class. */
  companionOf(type: SymbolEntry): SymbolEntry | undefined {
    return this.companions.get(type.symbol.qualifiedName);
  }

  /** Every member declared in the type with qualified name `owner`. */
  allMembersOf(owner: string): readonly SymbolEntry[] {
    return [...(this.membersByOwner.get(owner)?.values() ?? [])].flat();
  }

  /** Files whose namespace is exactly `namespace`. */
  filesOfNamespace(namespace: string): readonly OutlineFile[] {
    return this.namespaces.get(namespace) ?? [];
  }

  /**
   * Files that declare, in `namespace`, a top-level name `name` without it being a node of that exact
   * qualified name: an extension function (named by its receiver), a property, a constant or a type alias.
   * A declaration counts for its own namespace (`symbol.namespace`, which a later namespace block of a
   * PHP file overrides), not for the first namespace of its file.
   */
  filesDeclaringTopLevel(namespace: string, name: string): readonly OutlineFile[] {
    this.topLevelByNamespace ??= this.buildTopLevelTable();
    return this.topLevelByNamespace.get(namespace)?.get(name) ?? [];
  }

  private buildTopLevelTable(): Map<string, Map<string, OutlineFile[]>> {
    const table = new Map<string, Map<string, OutlineFile[]>>();
    const add = (namespace: string, name: string, file: OutlineFile): void => {
      let names = table.get(namespace);
      if (names === undefined) {
        names = new Map();
        table.set(namespace, names);
      }
      const files = names.get(name);
      if (files === undefined) names.set(name, [file]);
      else if (files[files.length - 1] !== file) files.push(file);
    };
    for (const file of this.files) {
      for (const name of file.topLevelNames ?? []) add(file.namespace, name, file);
      for (const symbol of file.symbols) if (symbol.parent === undefined) add(symbol.namespace ?? file.namespace, symbol.name, file);
    }
    return table;
  }

  /** True when some file declares `namespace` or a namespace below it. */
  hasNamespace(namespace: string): boolean {
    return this.namespacePrefixes.has(namespace);
  }

  outlineOf(path: string): OutlineFile | undefined {
    return this.outlines.get(path);
  }

  /** Types that enclose a declaration, innermost first. */
  enclosingTypes(entry: SymbolEntry): SymbolEntry[] {
    const chain: SymbolEntry[] = [];
    const seen = new Set<string>();
    let parent = entry.symbol.parent;
    while (parent !== undefined && !seen.has(parent)) {
      seen.add(parent);
      const found = this.entryOf(entry.file.path, parent);
      if (found === undefined) break;
      if (found.symbol.kind === "Class" || found.symbol.kind === "Interface") chain.push(found);
      parent = found.symbol.parent;
    }
    return chain;
  }

  /** Namespace that names written in the scope of a declaration are relative to. */
  namespaceOf(entry: SymbolEntry): string {
    let current: SymbolEntry = entry;
    const seen = new Set<string>();
    for (;;) {
      if (current.symbol.namespace !== undefined) return current.symbol.namespace;
      const parent = current.symbol.parent;
      if (parent === undefined || seen.has(parent)) return entry.file.namespace;
      seen.add(parent);
      const next = this.entryOf(entry.file.path, parent);
      if (next === undefined) return entry.file.namespace;
      current = next;
    }
  }

  scopeOf(path: string): FileScope {
    const cached = this.scopes.get(path);
    if (cached !== undefined) return cached;
    const scope: FileScope = { explicit: new Map(), callables: new Map(), wildcards: [], staticMembers: new Map(), staticWildcards: [] };
    const separate = this.settings.language === "php";
    for (const decl of this.outlines.get(path)?.imports ?? []) {
      if (decl.form === "wildcard") scope.wildcards.push(decl);
      else if (decl.form === "static") {
        if (decl.member === "*") scope.staticWildcards.push(decl);
        else if (decl.member !== undefined) push(scope.staticMembers, decl.alias ?? decl.member, decl);
      } else if (decl.form === "type") {
        // PHP manual, Namespaces, Using namespaces: `use`, `use function` and `use const` import into three separate namespaces.
        if (decl.importKind === "const") continue;
        const key = this.foldName(decl.alias ?? this.lastSegment(decl.target));
        if (decl.importKind !== "function") push(scope.explicit, key, decl);
        if (decl.importKind === "function" || !separate) push(scope.callables, key, decl);
      }
    }
    this.scopes.set(path, scope);
    return scope;
  }

  /** Last segment of a qualified path. */
  lastSegment(target: string): string {
    return target.slice(target.lastIndexOf(this.settings.separator) + 1);
  }

  /** Joins a namespace and a name with the separator of the language. */
  join(namespace: string, name: string): string {
    return namespace === "" ? name : `${namespace}${this.settings.separator}${name}`;
  }

  private typeAt(qualifiedName: string): TypeResolution | undefined {
    const found = this.lookupTypes(qualifiedName);
    const first = found[0];
    return first === undefined ? undefined : { kind: "inset", entry: first, others: found.slice(1) };
  }

  /**
   * Binds a type name written inside the declaration `from`. Order: nested types of the enclosing
   * types, explicit imports, the namespace of the declaration, wildcard imports, and (for languages
   * whose separator is a dot) the written name as a qualified name.
   */
  resolveTypeName(from: SymbolEntry, written: string): TypeResolution {
    // The answer depends on the file, the enclosing declaration chain, the namespace and the name only.
    const key = `${from.file.path}\u0000${from.symbol.parent ?? ""}\u0000${from.symbol.namespace ?? ""}\u0000${written}`;
    const known = this.typeNames.get(key);
    if (known !== undefined) return known;
    const resolved = this.bindTypeName(from, written);
    if (this.typeNames.size >= MAX_TYPE_NAME_CACHE) this.typeNames.clear();
    this.typeNames.set(key, resolved);
    return resolved;
  }

  private bindTypeName(from: SymbolEntry, written: string): TypeResolution {
    const separator = this.settings.separator;
    const name = written.trim();
    if (name.startsWith(separator)) {
      const absolute = name.slice(1);
      return this.typeAt(absolute) ?? { kind: "external", name: absolute, established: false };
    }
    const head = name.split(separator, 1)[0] ?? name;
    const tail = name.slice(head.length);
    for (const outer of this.enclosingTypes(from)) {
      const nested = this.typeAt(`${outer.symbol.qualifiedName}.${name}`);
      if (nested !== undefined) return nested;
    }
    const scope = this.scopeOf(from.file.path);
    let external: TypeResolution | undefined;
    for (const decl of scope.explicit.get(this.foldName(head)) ?? []) {
      const resolved = this.typeAt(`${decl.target}${tail}`);
      if (resolved !== undefined) return resolved;
      external ??= { kind: "external", name: `${decl.target}${tail}`, established: true };
    }
    const sameNamespace = this.typeAt(this.join(this.namespaceOf(from), name));
    if (sameNamespace !== undefined) return sameNamespace;
    for (const decl of scope.wildcards) {
      const resolved = this.typeAt(`${decl.target}${separator}${name}`);
      if (resolved?.kind === "inset") return { ...resolved, byWildcard: true };
    }
    for (const decl of scope.staticWildcards) {
      const resolved = this.typeAt(`${decl.target}.${name}`);
      if (resolved?.kind === "inset") return { ...resolved, byWildcard: true };
    }
    if (separator === ".") {
      const qualified = this.typeAt(name);
      if (qualified !== undefined) return qualified;
    }
    return external ?? { kind: "external", name, established: false };
  }
}
