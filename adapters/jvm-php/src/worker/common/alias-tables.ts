/**
 * The type aliases of a request (Kotlin): a classifier that has no node. Each table is built on the first question about it and holds at most one string per alias
 * of the request.
 */
import type { OutlineFile } from "../types.js";
import type { SymbolEntry, TypeResolution } from "./entries.js";

/** The separator of the parts of a key (an owner and a name). */
const NUL = String.fromCharCode(0);

/** Maximum alias chain hops followed when resolving Kotlin aliased supertypes. */
const MAX_ALIAS_HOPS = 8;

interface AliasDef {
  readonly file: OutlineFile;
  readonly target: string;
  readonly owner?: string;
}

/** Minimal index interface needed to follow a Kotlin typealias in heritage position. */
export interface AliasIndex {
  readonly settings: { readonly language?: string; readonly separator: string };
  readonly aliases: AliasTables;
  entryOf(path: string, qualifiedName: string): SymbolEntry | undefined;
  resolveTypeName(from: SymbolEntry, written: string, at?: number): TypeResolution;
  typeAt(qualifiedName: string, from?: SymbolEntry): TypeResolution | undefined;
  join(namespace: string, name: string): string;
}

export class AliasTables {
  private topLevelNames: Set<string> | undefined;
  private packageAliases: Set<string> | undefined;
  private nestedAliases: Set<string> | undefined;
  private aliasNames: Set<string> | undefined;
  private targets: Map<string, AliasDef[]> | undefined;

  constructor(private readonly files: () => readonly OutlineFile[]) {}

  /** Target declarations of a Kotlin typealias by its qualified name (e.g. `app.BaseAlias` or `app.Outer.Alias`). */
  targetsOf(qualifiedName: string): readonly AliasDef[] {
    if (this.targets === undefined) {
      const map = new Map<string, AliasDef[]>();
      for (const file of this.files()) {
        for (const entry of file.typeAliasTargets ?? []) {
          const key = entry.owner !== undefined ? `${entry.owner}.${entry.name}` : file.namespace === "" ? entry.name : `${file.namespace}.${entry.name}`;
          const list = map.get(key);
          const def: AliasDef = { file, target: entry.target, ...(entry.owner === undefined ? {} : { owner: entry.owner }) };
          if (list === undefined) map.set(key, [def]);
          else list.push(def);
        }
      }
      this.targets = map;
    }
    return this.targets.get(qualifiedName) ?? [];
  }

  /** A file of the request declares a type alias `name` in the package `namespace`. */
  inPackage(namespace: string, name: string): boolean {
    if (this.packageAliases === undefined) {
      const names = new Set<string>();
      for (const file of this.files()) for (const alias of file.typeAliases ?? []) names.add(`${file.namespace}${NUL}${alias}`);
      this.packageAliases = names;
    }
    return this.packageAliases.has(`${namespace}${NUL}${name}`);
  }

  /** A type alias of the request, top-level or nested, has the simple name `name` (a property or a constant of that name is not one). */
  anywhere(name: string): boolean {
    if (this.aliasNames === undefined) {
      const names = new Set<string>();
      for (const file of this.files()) {
        for (const alias of file.typeAliases ?? []) names.add(alias);
        for (const declared of file.nestedTypeAliases ?? []) names.add(declared.slice(declared.indexOf(NUL) + 1));
      }
      this.aliasNames = names;
    }
    return this.aliasNames.has(name);
  }

  /** A top-level property, constant or type alias, or a nested type alias, has the simple name `name`. */
  topLevel(name: string): boolean {
    if (this.topLevelNames === undefined) {
      const names = new Set<string>();
      for (const file of this.files()) {
        for (const declared of file.topLevelNames ?? []) names.add(declared);
        for (const declared of file.nestedTypeAliases ?? []) names.add(declared.slice(declared.indexOf(NUL) + 1));
      }
      this.topLevelNames = names;
    }
    return this.topLevelNames.has(name);
  }

  /** The type with qualified name `owner` declares a nested type alias `name` (an alias declared in a body has no owner and is not listed). */
  nested(owner: string, name: string): boolean {
    if (this.nestedAliases === undefined) {
      const aliases = new Set<string>();
      for (const file of this.files()) for (const declared of file.nestedTypeAliases ?? []) if (!declared.startsWith(NUL)) aliases.add(declared);
      this.nestedAliases = aliases;
    }
    return this.nestedAliases.size > 0 && this.nestedAliases.has(`${owner}${NUL}${name}`);
  }
}

/**
 * Resolves a heritage supertype name, following Kotlin `typealias` chains (bounded and cycle-safe)
 * when `resolveTypeName` stopped at an unfollowed type alias.
 */
export function resolveHeritageTarget(index: AliasIndex, owner: SymbolEntry, target: string, at?: number): TypeResolution {
  let resolved = index.resolveTypeName(owner, target, at);
  if (index.settings.language !== "kotlin" || resolved.kind === "inset") return resolved;
  const seen = new Set<string>();
  let wildcard = resolved.byWildcard === true;
  let open = resolved.open === true;
  for (let hops = 0; hops < MAX_ALIAS_HOPS && resolved.kind === "external"; hops += 1) {
    const aliasName = resolved.name;
    if (seen.has(aliasName)) break;
    seen.add(aliasName);
    const defs = index.aliases.targetsOf(aliasName);
    const def = defs[0];
    if (def === undefined) break;
    if (defs.length > 1) open = true;
    const anchor: SymbolEntry =
      (def.owner === undefined ? undefined : index.entryOf(def.file.path, def.owner)) ??
      { file: def.file, symbol: { kind: "Class", qualifiedName: aliasName, name: aliasName, span: { startLine: 1, endLine: 1 } } };
    resolved = index.resolveTypeName(anchor, def.target);
    if (resolved.kind === "inset") {
      return {
        ...resolved,
        ...(wildcard || resolved.byWildcard === true ? { byWildcard: true as const } : {}),
        ...(open || resolved.open === true ? { open: true as const } : {}),
      };
    }
    if (resolved.open === true) open = true;
    if (resolved.byWildcard === true) wildcard = true;
  }
  return resolved;
}
