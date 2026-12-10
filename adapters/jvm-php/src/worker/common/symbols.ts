/**
 * The symbol index of one request and the name scoping rules that are the same in every language:
 * which declarations exist, which names a file can see through its imports and its namespace, and
 * which type a written name stands for. Everything is derived from outlines, in pure JavaScript.
 */
import type { NodeKind, NodeRef } from "../facts.js";
import type { ImplicitMember, ImportDecl, OutlineFile, SymbolDecl, TestDecl, TreeSitterLanguage } from "../types.js";
import { AnonymousScope } from "./anonymous-scope.js";
import { buildTopLevelTable, findTopLevel, type TopLevelKind } from "./top-level-table.js";
import { bindJavaName, walkMemberTypes } from "./java-names.js";
import { arityAccepts, entryKey, type DeclaringTypes, type InheritedTypes, type SymbolEntry, type TypeResolution } from "./entries.js";
import { OpenNamespaces } from "./open-namespaces.js";
import { WorkBudget } from "./work-budget.js";
import { FileTypeNames, MemberTypeOwners, memberTypesNamed } from "./member-types.js";
import { bindTypeName } from "./type-binding.js";
import { LocalHiding } from "./local-hiding.js";
import { buildExtensionTable } from "./extension-table.js";
import { buildImportScope, countBefore, importMarksOf, tableBefore, type FileScope, type MutableScope } from "./import-tables.js";
import { AliasTables } from "./alias-tables.js";
import { NamespaceTree, type NamespaceFiles } from "./namespace-tree.js";
import { buildPropertyTables, type PropertyEntry, type PropertyTables } from "./property-tables.js";
import { innermostLocalType, orderLocalTypes, type LocalRanges } from "./local-ranges.js";
import { sourceSetSees } from "./source-sets.js";

export type { PropertyEntry } from "./property-tables.js";
export { NO_SELECTION, arityAccepts, entryKey, selectFirst, type DeclaringTypes, type InheritedTypes, type Selection, type SymbolEntry, type TypeResolution } from "./entries.js";

const NO_IMPLICIT: readonly ImplicitMember[] = [];

const NO_DECLARING: DeclaringTypes = { list: [], ids: [], keys: new Set() };

function isType(entry: SymbolEntry): boolean {
  return entry.symbol.kind === "Class" || entry.symbol.kind === "Interface";
}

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
  /** The steps the work budget of the request takes; absent means `MAX_REQUEST_WORK` (a test shortens it to meet the budget with a small input). */
  readonly workLimit?: number;
  /** The work budget of the request when a step before the resolvers (the `finish` step of a language support) has already paid from it; absent means a new one of `workLimit` steps. */
  readonly budget?: WorkBudget;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/** The index over all outlines of a request. */
export class SymbolIndex {
  readonly files: readonly OutlineFile[];
  /** The work budget of the request: every walk the input controls pays its steps here (see `WorkBudget`). */
  readonly budget: WorkBudget;
  private readonly byQualifiedName = new Map<string, SymbolEntry[]>();
  private readonly membersByOwner = new Map<string, Map<string, SymbolEntry[]>>();
  /** The companion object of a class by the qualified name of the class (Kotlin). */
  private readonly companions = new Map<string, SymbolEntry>();
  private readonly byFile = new Map<string, Map<string, SymbolEntry>>();
  private readonly namespaces = new Map<string, OutlineFile[]>();
  /** Every namespace of a file and each of its parents, so `hasNamespace` is one lookup. */
  private readonly namespacePrefixes = new Set<string>();
  private namespaceTree: NamespaceTree | undefined;
  private readonly typeNames = new Map<string, TypeResolution>();
  /** Java: the member types a class inherits (set by the hierarchy, which this index cannot import). */
  private inheritedTypes: ((outer: SymbolEntry, name: string) => InheritedTypes) | undefined;
  private mayInherit: ((outer: SymbolEntry) => boolean) | undefined;
  private readonly localHiding = new LocalHiding(this);
  private readonly memberOwners = new MemberTypeOwners(() => this.membersByOwner, (name) => this.foldName(name), () => this.settings.language);
  /** The local types of each file by simple name (key: file, then name); only a name that has one takes the slower path of `resolveTypeName`. */
  private readonly localTypes = new Map<string, SymbolEntry[]>();
  /** The same local types ordered by block, built for a key on its first question. */
  private readonly localRanges = new Map<string, LocalRanges<SymbolEntry>>();
  /** The complete import tables of a file (PHP: of one namespace block of it); `at` is applied to them when a name is looked up, so the memory is one table per block whatever the number of questions. */
  private readonly scopes = new Map<string, MutableScope>();
  /** PHP: the offsets of the `use` statements of one namespace block of one file, ascending (key: file, then block); the key of a bound type name counts the ones before it. */
  private readonly importMarks = new Map<string, number[]>();
  private readonly testKeys = new Set<string>();
  private readonly outlines = new Map<string, OutlineFile>();
  /** The names (folded as the language folds method names) of the declarations whose header a file could not parse (`OutlineFile.damagedNames`), of the whole request. */
  private readonly damagedNames = new Set<string>();
  /** The names of the declarations that a file did not read completely (`OutlineFile.unreadNames`), of the whole request. */
  private readonly unreadNames = new Set<string>();
  /** The namespaces in which a file that was not read completely may declare more than it was seen to (see `OpenNamespaces`). */
  readonly openNamespaces = new OpenNamespaces((name) => this.foldName(name), () => this.settings.language === "php");
  /** Per namespace and name, the files that declare that top-level name in that namespace; built on the first question. */
  private topLevelByNamespace: Map<string, Map<string, OutlineFile[]>> | undefined;
  /** What the supertypes of the anonymous classes around a name put in scope (Java). */
  readonly anonymous = new AnonymousScope(this);
  /** Java: whether the supertype graph of a type is closed (set by the hierarchy, which this index cannot import). */
  private closedGraph: ((entry: SymbolEntry) => boolean) | undefined;
  private readonly fileTypeNames = new FileTypeNames();
  /** The extension functions (Kotlin) by name; built on the first question. */
  private extensionTable: Map<string, SymbolEntry[]> | undefined;
  /** The type aliases of the request (Kotlin); built on the first question. */
  readonly aliases = new AliasTables(() => this.files);
  /** The properties of the types (Kotlin) by name; built on the first question. */
  private propertyTable: PropertyTables | undefined;
  /** The implicit members of each declaration that has any by folded name, so that a question is one lookup (a record may have many components). */
  private readonly implicitNames = new WeakMap<readonly ImplicitMember[], Map<string, ImplicitMember[]>>();
  /** The namespace of each declaration asked, by entry key: one string per declaration, so at most the number of declarations of the request. */
  private readonly declarationNamespaces = new WeakMap<SymbolEntry, string>();
  /** The declaration that holds each declaration asked (`parentOf`); `undefined` for none. */
  private readonly parents = new WeakMap<SymbolEntry, SymbolEntry | undefined>();
  /** The function and method declarations by simple name (constructors and tests left out); built on the first question. */
  private callableTable: Map<string, SymbolEntry[]> | undefined;
  /** The types by their qualified name with ASCII case folded (only when `foldNames` is set); built on the first question. */
  private typesFolded: Map<string, SymbolEntry[]> | undefined;
  /** The functions by their qualified name with ASCII case folded (only when `foldNames` is set); built on the first question. */
  private functionsFolded: Map<string, SymbolEntry[]> | undefined;
  /** The classes and interfaces that declare a member, by folded member name; built on the first question, one entry per declaration. */
  private declaringTable: Map<string, { list: SymbolEntry[]; ids: string[]; keys: Set<string> }> | undefined;

  constructor(
    files: readonly OutlineFile[],
    readonly settings: ResolverSettings,
  ) {
    this.budget = settings.budget ?? new WorkBudget(settings.workLimit);
    this.files = [...files].sort((left, right) => compare(left.path, right.path));
    for (const file of this.files) {
      this.outlines.set(file.path, file);
      for (const name of file.damagedNames ?? []) this.damagedNames.add(this.foldName(name));
      for (const name of file.unreadNames ?? []) this.unreadNames.add(this.foldName(name));
      push(this.namespaces, file.namespace, file);
      if (file.unreadable === true) this.openNamespaces.note(file);
      this.addNamespacePrefixes(file.namespace);
      for (const symbol of file.symbols) this.addEntry({ symbol, file });
    }
  }

  private addNamespacePrefixes(namespace: string): void {
    let current = namespace;
    // A namespace name ignores ASCII case where class names do (PHP), so the prefixes are kept folded.
    while (current !== "" && !this.namespacePrefixes.has(this.foldName(current))) {
      this.namespacePrefixes.add(this.foldName(current));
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
    if (symbol.visible !== undefined) push(this.localTypes, `${file.path}\u0000${symbol.name}`, entry);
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
   * True when a call of `written` (the callee as written, qualified or not; its last segment is looked up) is not proven where it is written, because some file of the request holds a
   * declaration of that name that it could not read: the parser could not read its header (`OutlineFile.damagedNames`), or a bound of the reader cut its signature (`unreadNames`).
   */
  isUnread(written: string): boolean {
    if (this.damagedNames.size === 0 && this.unreadNames.size === 0) return false;
    const cut = Math.max(written.lastIndexOf("."), written.lastIndexOf("\\"));
    const name = this.foldName(cut < 0 ? written : written.slice(cut + 1));
    return this.damagedNames.has(name) || this.unreadNames.has(name);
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

  /** Types (classes and interfaces) with a qualified name; in a language whose names ignore case (PHP) the ASCII case of the name does not matter. */
  lookupTypes(qualifiedName: string): SymbolEntry[] {
    if (this.settings.foldNames !== true) return this.lookup(qualifiedName).filter(isType);
    if (this.typesFolded === undefined) {
      this.typesFolded = new Map();
      for (const [name, entries] of this.byQualifiedName) {
        for (const entry of entries) if (isType(entry)) push(this.typesFolded, this.foldName(name), entry);
      }
    }
    return this.typesFolded.get(this.foldName(qualifiedName)) ?? [];
  }

  /** The declaration of a qualified name inside one file. */
  entryOf(path: string, qualifiedName: string): SymbolEntry | undefined {
    return this.byFile.get(path)?.get(qualifiedName);
  }

  /** Members named `name` (see `foldName`) that are declared in the type with qualified name `owner`. */
  membersOf(owner: string, name: string): readonly SymbolEntry[] {
    return this.membersByOwner.get(owner)?.get(this.foldName(name)) ?? [];
  }

  /**
   * The classes and interfaces of the request that declare a member named `name` (see `foldName`). The table is built once for all names, and its size is the
   * number of member declarations, so a question is one lookup and holds no list of its own.
   */
  typesDeclaring(name: string): DeclaringTypes {
    if (this.declaringTable === undefined) {
      const table = new Map<string, { list: SymbolEntry[]; ids: string[]; keys: Set<string> }>();
      for (const file of this.files) {
        for (const symbol of file.symbols) {
          if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
          const entry = this.entryOf(file.path, symbol.qualifiedName);
          if (entry === undefined) continue;
          const id = entryKey(entry);
          for (const member of this.membersByOwner.get(symbol.qualifiedName)?.keys() ?? []) {
            const found = table.get(member);
            if (found === undefined) table.set(member, { list: [entry], ids: [id], keys: new Set([id]) });
            else if (!found.keys.has(id)) {
              found.list.push(entry);
              found.ids.push(id);
              found.keys.add(id);
            }
          }
        }
      }
      this.declaringTable = table;
    }
    return this.declaringTable.get(this.foldName(name)) ?? NO_DECLARING;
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
    this.extensionTable ??= buildExtensionTable(this.files, (namespace, segment) => this.join(namespace, segment));
    return this.extensionTable.get(name) ?? [];
  }

  /** True when a file of the request declares a type alias `name` in the package `namespace` (Kotlin): a classifier of that package that has no node. */
  declaresTypeAlias(namespace: string, name: string): boolean {
    return this.aliases.inPackage(namespace, name);
  }

  /** True when a top-level property, constant or type alias, or a nested type alias, of the request has the simple name `name`: an extension written on it may be on a type alias. */
  declaresTopLevelName(name: string): boolean {
    return this.aliases.topLevel(name);
  }

  /**
   * True when the type with qualified name `owner` declares a nested type alias `name` (Kotlin): a classifier of the type's own scope, which is nearer than the
   * classifiers of its package and its imports, and stands for a type the worker does not follow.
   */
  declaresNestedAlias(owner: string, name: string): boolean {
    return this.aliases.nested(owner, name);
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

  /**
   * The members of the type `entry` named `name` that it does not declare and that a call with `arity` arguments can reach
   * (see `SymbolDecl.implicitMembers`); `staticOnly` keeps the static ones, which are all an on-demand static import brings in.
   */
  implicitMembersOf(entry: SymbolEntry, name: string, arity = -1, staticOnly = false): readonly ImplicitMember[] {
    const implicit = entry.symbol.implicitMembers;
    if (implicit === undefined) return NO_IMPLICIT;
    let byName = this.implicitNames.get(implicit);
    if (byName === undefined) {
      byName = new Map();
      for (const member of implicit) push(byName, this.foldName(member.name), member);
      this.implicitNames.set(implicit, byName);
    }
    const named = byName.get(this.foldName(name));
    if (named === undefined) return NO_IMPLICIT;
    // A language that picks a declaration by name only (PHP) has no arity to compare.
    const any = this.settings.matchByName === true || arity < 0;
    return named.filter((member) => (!staticOnly || member.isStatic === true) && (any || member.arity < 0 || member.arity === arity));
  }

  /** True when the type `entry` has a member named `name` that it does not declare (see `SymbolDecl.implicitMembers`). */
  hasImplicitMember(entry: SymbolEntry, name: string, arity = -1, staticOnly = false): boolean {
    return this.implicitMembersOf(entry, name, arity, staticOnly).length > 0;
  }

  /** The properties named `name` that the types of the request declare (Kotlin); a call may reach one through `invoke`. */
  propertiesNamed(name: string): readonly PropertyEntry[] {
    return this.propertyTables().byName.get(name) ?? [];
  }

  /** True when the request declares a property named `name` (Kotlin); a per-call question, answered without handing out the list. */
  hasPropertyNamed(name: string): boolean {
    return this.propertyTables().byName.has(name);
  }

  /** The properties named `name` that the type `owner` itself declares (Kotlin). */
  propertiesOf(name: string, owner: SymbolEntry): readonly PropertyEntry[] {
    return this.propertyTables().byOwner.get(`${name}\u0000${entryKey(owner)}`) ?? [];
  }

  private propertyTables(): PropertyTables {
    this.propertyTable ??= buildPropertyTables(this.files, (path, owner) => this.entryOf(path, owner));
    return this.propertyTable;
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
  filesDeclaringTopLevel(namespace: string, name: string, kind?: TopLevelKind): readonly OutlineFile[] {
    this.topLevelByNamespace ??= buildTopLevelTable(this.files, (written) => this.foldName(written));
    return findTopLevel(this.topLevelByNamespace, (written) => this.foldName(written), namespace, name, kind);
  }

  /** The files whose namespace is `namespace` or lies below it, at most `limit` (the case of the names is folded where the language ignores it). */
  filesUnderNamespace(namespace: string, limit: number): NamespaceFiles {
    this.namespaceTree ??= new NamespaceTree(() => this.files, (name) => this.foldName(name), this.settings.separator);
    return this.namespaceTree.under(namespace, limit);
  }

  /** True when some file declares `namespace` or a namespace below it. */
  hasNamespace(namespace: string): boolean {
    return this.namespacePrefixes.has(this.foldName(namespace));
  }

  outlineOf(path: string): OutlineFile | undefined {
    return this.outlines.get(path);
  }

  /** Types that enclose a declaration, innermost first; a chain that the work budget cut is shorter (ask `enclosingChain` when the answer must tell). */
  enclosingTypes(entry: SymbolEntry): SymbolEntry[] {
    return this.enclosingChain(entry).types;
  }

  /**
   * The types that enclose a declaration, innermost first, and whether the walk was cut: the chain is paid for, step by step, and a spent work budget leaves the part that was
   * read with `cut: true`. A reader that goes on to a farther scope (the package, an import) after a cut chain has not seen the types it skipped, so its answer is not proven.
   */
  enclosingChain(entry: SymbolEntry): { readonly types: SymbolEntry[]; readonly cut: boolean } {
    const types: SymbolEntry[] = [];
    const seen = new Set<SymbolEntry>();
    let found = this.parentOf(entry);
    while (found !== undefined && !seen.has(found)) {
      if (!this.budget.charge()) return { types, cut: true };
      seen.add(found);
      if (found.symbol.kind === "Class" || found.symbol.kind === "Interface") types.push(found);
      found = this.parentOf(found);
    }
    return { types, cut: false };
  }

  /** The nearest type that encloses a declaration (the type whose body holds it), whatever lies between them. */
  holderOf(entry: SymbolEntry): SymbolEntry | undefined {
    const seen = new Set<SymbolEntry>();
    for (let found = this.parentOf(entry); found !== undefined && !seen.has(found); found = this.parentOf(found)) {
      seen.add(found);
      if (found.symbol.kind === "Class" || found.symbol.kind === "Interface") return found;
    }
    return undefined;
  }

  /** The declaration that holds `entry` (its `parent`), asked once per declaration: one reference per declaration of the request. */
  private parentOf(entry: SymbolEntry): SymbolEntry | undefined {
    if (this.parents.has(entry)) return this.parents.get(entry);
    const parent = entry.symbol.parent;
    const found = parent === undefined ? undefined : this.entryOf(entry.file.path, parent);
    this.parents.set(entry, found);
    return found;
  }

  /** Namespace that names written in the scope of a declaration are relative to. */
  namespaceOf(entry: SymbolEntry): string {
    const known = this.declarationNamespaces.get(entry);
    if (known !== undefined) return known;
    const namespace = this.namespaceOfUncached(entry);
    this.declarationNamespaces.set(entry, namespace);
    return namespace;
  }

  private namespaceOfUncached(entry: SymbolEntry): string {
    let current: SymbolEntry = entry;
    const seen = new Set<SymbolEntry>();
    for (;;) {
      if (current.symbol.namespace !== undefined) return current.symbol.namespace;
      const next = this.parentOf(current);
      if (next === undefined || seen.has(next)) return entry.file.namespace;
      seen.add(next);
      current = next;
    }
  }

  /**
   * The imports that bind names in the file `path`; in PHP those of the namespace block `block` only (each `namespace` declaration
   * resets the import tables, so a `use` of one block does not apply to the next), and, when `at` is given, only those written before
   * that offset: PHP compiles a file top-down and a name is bound with the import table in effect where it is written. The table of
   * the block is built once; the offset is applied by the lookup, so a file whose `use` statements are interleaved with its code
   * costs no more memory than one that has them at the top.
   */
  scopeOf(path: string, block = 0, at?: number): FileScope {
    const php = this.settings.language === "php";
    const key = php ? `${path}\u0000${String(block)}` : path;
    let scope = this.scopes.get(key);
    if (scope === undefined) {
      scope = this.buildScope(path, php ? block : undefined);
      this.scopes.set(key, scope);
    }
    if (!php || at === undefined) return scope;
    const before = (decl: ImportDecl): boolean => decl.at === undefined || decl.at < at;
    return {
      explicit: tableBefore(scope.explicit, at),
      callables: tableBefore(scope.callables, at),
      wildcards: scope.wildcards.filter(before),
      staticMembers: tableBefore(scope.staticMembers, at),
      staticWildcards: scope.staticWildcards.filter(before),
      unreadable: scope.unreadable,
    };
  }

  private buildScope(path: string, block: number | undefined): MutableScope {
    return buildImportScope(this.outlines.get(path), block, this.settings.language === "php", (decl) => this.foldName(decl.alias ?? this.lastSegment(decl.target)));
  }

  /** PHP: how many `use` statements of the namespace block `block` of the file `path` are written before the offset `at`. */
  private importsBefore(path: string, block: number, at: number): number {
    const markKey = `${path}\u0000${String(block)}`;
    let marks = this.importMarks.get(markKey);
    if (marks === undefined) {
      marks = importMarksOf(this.outlines.get(path), block);
      this.importMarks.set(markKey, marks);
    }
    return countBefore(marks, at);
  }

  /** Last segment of a qualified path. */
  lastSegment(target: string): string {
    return target.slice(target.lastIndexOf(this.settings.separator) + 1);
  }

  /** Joins a namespace and a name with the separator of the language. */
  join(namespace: string, name: string): string {
    return namespace === "" ? name : `${namespace}${this.settings.separator}${name}`;
  }

  /** Registers the lookup of inherited member types (Java: JLS 8.5). */
  useInheritedTypes(lookup: (outer: SymbolEntry, name: string) => InheritedTypes, mayInherit: (outer: SymbolEntry) => boolean): void {
    this.inheritedTypes = lookup;
    this.mayInherit = mayInherit;
  }

  /** True when the class or interface `outer` may inherit member types (Java): it names a supertype, or is an enum. Nothing else can make `inheritedMemberTypes` answer. */
  mayInheritMemberTypes(outer: SymbolEntry): boolean {
    return this.settings.language === "java" && (this.mayInherit?.(outer) ?? false);
  }

  /** The qualified names of the types that declare a member type under the simple name `name`; undefined for a name that the reader cut or rewrote, which the table cannot answer. */
  memberTypeOwners(name: string): readonly string[] | undefined {
    return this.memberOwners.of(name);
  }

  /** True when a type alias (nested or not) is declared under the simple name somewhere in the request. */
  mayHaveTypeAlias(name: string): boolean {
    return this.aliases.topLevel(name);
  }

  memberTypeKey(name: string): string | undefined {
    return this.memberOwners.keyOf(name);
  }

  /** The keys of the member types that `owner` declares itself, for the table of `memberTypeOwners`. */
  declaredMemberTypeKeys(owner: SymbolEntry): readonly string[] {
    return this.memberOwners.declaredBy(owner.symbol.qualifiedName);
  }

  /** The classes around a read of `head` in `from` that can change what the head is bound to (see `LocalHiding.enclosingScopes`); `undefined` when the work budget could not pay. */
  enclosingScopes(from: SymbolEntry, head: string, inside: boolean): SymbolEntry[] | undefined {
    return this.localHiding.enclosingScopes(from, head, inside);
  }

  /** Registers the test of a closed supertype graph (Java anonymous bodies). */
  useClosedGraph(closed: (entry: SymbolEntry) => boolean): void {
    this.closedGraph = closed;
  }

  /** True when the supertype graph of `entry` is closed; `false` when it is not known to be (no hierarchy is registered). */
  hasClosedGraph(entry: SymbolEntry): boolean {
    return this.closedGraph?.(entry) ?? false;
  }

  /** How many classes and interfaces the file of `from` declares under the simple name (members and local classes included), and whether a declaration of the file has a type variable of that name. */
  declarationsOfName(from: SymbolEntry, name: string): { readonly types: number; readonly variable: boolean } {
    return this.fileTypeNames.count(from.file, name);
  }

  /** The member types named `name` that `owner` declares (not the ones it inherits), found by their link to the owner when a cut name hides the concatenation. */
  memberTypesNamed(owner: SymbolEntry, name: string): SymbolEntry[] {
    return memberTypesNamed(this, owner, name);
  }

  /** The member type `name` of `owner` as `typeAt` answers it for a qualified name. */
  memberTypeAt(owner: SymbolEntry, name: string, from?: SymbolEntry): TypeResolution | undefined {
    const found = this.visibleOf(this.memberTypesNamed(owner, name), from);
    const first = found[0];
    return first === undefined ? undefined : { kind: "inset", entry: first, others: found.slice(1) };
  }

  /** The member types that `outer` inherits under `name`; none for a language whose member types are not inherited. */
  inheritedMemberTypes(outer: SymbolEntry, name: string): InheritedTypes | undefined {
    return this.settings.language === "java" ? this.inheritedTypes?.(outer, name) : undefined;
  }

  /** True when a local type of the name is declared somewhere in the file of `from` (it may then hide a type variable or a member type; Java and Kotlin). */
  declaresLocalType(from: SymbolEntry, name: string): boolean {
    return this.localTypes.has(`${from.file.path}\u0000${name}`);
  }

  /** The types with the qualified name that the compilation of `from` sees (Kotlin: `sourceSetSees`; the other languages see all of them). */
  visibleTypes(qualifiedName: string, from: SymbolEntry | undefined): SymbolEntry[] {
    return this.visibleOf(this.lookupTypes(qualifiedName), from);
  }

  private visibleOf(all: SymbolEntry[], from: SymbolEntry | undefined): SymbolEntry[] {
    // A private top-level class of Kotlin is visible in its own file only: a star import does not bring it in, and an explicit import of it is an error.
    return from === undefined || this.settings.language !== "kotlin"
      ? all
      : all.filter((entry) => sourceSetSees(from.file.path, entry.file.path) !== "no" && !(entry.symbol.access === "private" && entry.symbol.parent === undefined && entry.file.path !== from.file.path));
  }

  typeAt(qualifiedName: string, from?: SymbolEntry): TypeResolution | undefined {
    const found = this.visibleTypes(qualifiedName, from);
    const first = found[0];
    return first === undefined ? undefined : { kind: "inset", entry: first, others: found.slice(1) };
  }

  /**
   * Binds a type name written inside the declaration `from`. Order: nested types of the enclosing
   * types, explicit imports, the namespace of the declaration, wildcard imports, and (for languages
   * whose separator is a dot) the written name as a qualified name.
   */
  resolveTypeName(from: SymbolEntry, written: string, at?: number): TypeResolution {
    return this.resolveTypeNameIn(from, written, at, false);
  }

  /** Java: what `written` stands for where it is written in the body of the type `holder` (the member types of `holder` come first). */
  resolveTypeNameInside(holder: SymbolEntry, written: string, at?: number): TypeResolution {
    return this.resolveTypeNameIn(holder, written, at, true);
  }

  private resolveTypeNameIn(from: SymbolEntry, written: string, at: number | undefined, inside: boolean): TypeResolution {
    const local = this.localTypeAt(from, written, at, inside);
    if (local !== undefined) return local;
    // The answer depends on the file, the enclosing declaration chain, the namespace, the name and (PHP) the `use` statements written before it only.
    const imports = this.settings.language === "php" && at !== undefined ? this.importsBefore(from.file.path, from.symbol.block ?? 0, at) : "";
    // A Java method or constructor with type parameters binds a name its own way (a type variable is nearer than any type), so it is a key of its own.
    const own = inside || from.symbol.typeVariables !== undefined || from.symbol.enclosingVariables !== undefined || from.symbol.outerScope !== undefined ? from.symbol.qualifiedName : "";
    const key = `${from.file.path}\u0000${from.symbol.parent ?? ""}\u0000${from.symbol.namespace ?? ""}\u0000${String(from.symbol.block ?? 0)}\u0000${String(imports)}\u0000${own}\u0000${inside ? "inside" : "header"}\u0000${written}`;
    const known = this.typeNames.get(key);
    if (known !== undefined) return known;
    const bound = this.settings.language === "java" ? bindJavaName(this, from, written, at, inside) : bindTypeName(this, from, written, at);
    // An import that was not read may bind the name before the package and the imports on demand do: a top-level type found that way is not proven.
    const unreadImport: TypeResolution = bound.kind === "inset" && bound.open !== true && bound.entry.symbol.parent === undefined && this.outlines.get(from.file.path)?.unreadableImport === true ? { ...bound, open: true } : bound;
    // A top-level type that an unreadable file of the package hides binds before an import on demand: a type found past the package is not proven.
    const resolved: TypeResolution = this.openNamespaces.hides(this.namespaceOf(from), unreadImport, written) ? { ...unreadImport, open: true } : unreadImport;
    if (this.typeNames.size >= MAX_TYPE_NAME_CACHE) this.typeNames.clear();
    this.typeNames.set(key, resolved);
    return resolved;
  }

  /**
   * The local type that the name `written` stands for at the offset `at` of the file of `from` (Java and Kotlin): the
   * innermost local type of that name whose block holds the offset. A local type is visible from its declaration to the end of its
   * block (JLS 6.3, Kotlin specification, Scopes and identifiers) and nowhere else, and it hides the types of the same name
   * outside. A declaration that is itself a local type is read at its own start. The rest of the name is a member type of it (Java: the
   * ones it declares and inherits; Kotlin: the ones it declares).
   */
  private localTypeAt(from: SymbolEntry, written: string, at: number | undefined, inside: boolean): TypeResolution | undefined {
    const separator = this.settings.separator;
    const head = written.trim().split(separator, 1)[0] ?? written;
    const found = this.localHeadAt(from, head, at, inside);
    if (found?.kind !== "inset") return undefined;
    const tail = written.trim().slice(head.length);
    if (this.settings.language === "java") return walkMemberTypes(this, from, found, tail === "" ? [] : tail.slice(1).split("."));
    // The head is the local class: the rest is read in it, and a rest that is not a nested type of it is a name that is not followed, never a farther head.
    const resolved: TypeResolution = tail === "" ? found : (this.typeAt(`${found.entry.symbol.qualifiedName}${tail}`, from) ?? { kind: "external", name: `${found.entry.symbol.qualifiedName}${tail}`, established: false });
    return resolved.kind === "inset" && found.open === true ? { ...resolved, open: true } : resolved;
  }

  /** The local type `head` stands for where `from` reads it at `at` (`open` when a supertype outside the request may declare a member type that hides it). */
  private localHeadAt(from: SymbolEntry, head: string, at: number | undefined, inside: boolean): TypeResolution | undefined {
    const key = `${from.file.path}\u0000${head}`;
    const candidates = this.localTypes.get(key);
    if (candidates === undefined) return undefined;
    const position = at ?? this.localAnchor(from);
    if (position === undefined) return undefined;
    let ranges = this.localRanges.get(key);
    if (ranges === undefined) {
      ranges = orderLocalTypes(candidates);
      this.localRanges.set(key, ranges);
    }
    const best = innermostLocalType(ranges, position);
    if (best === undefined) return undefined;
    const hiding = this.hiddenByMember(from, best, head, inside);
    if (hiding === "member") return undefined;
    return { kind: "inset", entry: best, others: [], ...(hiding === "maybe" ? { open: true as const } : {}) };
  }

  private hiddenByMember(from: SymbolEntry, local: SymbolEntry, head: string, inside: boolean): "member" | "maybe" | undefined {
    return this.localHiding.hiddenBy(from, local, head, inside);
  }

  /**
   * Where a name written in `from` is read when the caller gives no offset: the start of the declaration itself when it is a
   * local type, otherwise the start of the nearest local type around it (a member type of a local class sees what the local
   * class sees, JLS 6.3, 6.4.1), or nothing.
   */
  private localAnchor(from: SymbolEntry): number | undefined {
    return this.localHiding.nearestLocalStart(from);
  }
}
