/** The import tables of a file scope (see `SymbolIndex.scopeOf`). */
import type { ImportDecl, OutlineFile } from "../types.js";

/** The imports of one name table: one lookup by local name (see `foldName`). */
export interface ImportTable {
  get(name: string): readonly ImportDecl[] | undefined;
}

/** The imports of one file, grouped by how a name is looked up. */
export interface FileScope {
  /** Local name (see `foldName`) -> explicit imports of a type (and, outside PHP, of a function). */
  readonly explicit: ImportTable;
  /** Local name (see `foldName`) -> explicit imports that name a function: `explicit` outside PHP, `use function` in PHP (functions and classes are separate namespaces). */
  readonly callables: ImportTable;
  readonly wildcards: readonly ImportDecl[];
  /** Imported static member name -> imports (`import static a.b.C.m`). */
  readonly staticMembers: ImportTable;
  /** `import static a.b.C.*` and `import a.b.C.*` of a type. */
  readonly staticWildcards: readonly ImportDecl[];
  /** True when an import of the file could not be read (`OutlineFile.unreadableImport`): a name may be bound by it before the package and the imports on demand. */
  readonly unreadable: boolean;
}

/** A file scope as it is built: the tables are plain maps. */
export interface MutableScope {
  readonly explicit: Map<string, ImportDecl[]>;
  readonly callables: Map<string, ImportDecl[]>;
  readonly wildcards: ImportDecl[];
  readonly staticMembers: Map<string, ImportDecl[]>;
  readonly staticWildcards: ImportDecl[];
  readonly unreadable: boolean;
}

/** The imports of a table that are written before the offset `at` (the imports of one name are few, so the question costs its list). */
export function tableBefore(table: Map<string, ImportDecl[]>, at: number): ImportTable {
  return {
    get: (name) => {
      const kept = table.get(name)?.filter((decl) => decl.at === undefined || decl.at < at);
      return kept === undefined || kept.length === 0 ? undefined : kept;
    },
  };
}

function push(map: Map<string, ImportDecl[]>, key: string, value: ImportDecl): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

/**
 * The tables of one file (and, in PHP, of one namespace block): `nameOf` gives the local name an import binds.
 * PHP manual, Namespaces, Using namespaces: `use`, `use function` and `use const` import into three separate namespaces.
 */
export function buildImportScope(outline: OutlineFile | undefined, block: number | undefined, php: boolean, nameOf: (decl: ImportDecl) => string): MutableScope {
  const scope: MutableScope = { explicit: new Map(), callables: new Map(), wildcards: [], staticMembers: new Map(), staticWildcards: [], unreadable: outline?.unreadableImport === true };
  for (const decl of outline?.imports ?? []) {
    if (block !== undefined && (decl.block ?? 0) !== block) continue;
    if (decl.form === "wildcard") scope.wildcards.push(decl);
    else if (decl.form === "static") {
      if (decl.member === "*") scope.staticWildcards.push(decl);
      else if (decl.member !== undefined) push(scope.staticMembers, decl.alias ?? decl.member, decl);
    } else if (decl.form === "type") {
      if (decl.importKind === "const") continue;
      const name = nameOf(decl);
      if (decl.importKind !== "function") push(scope.explicit, name, decl);
      if (decl.importKind === "function" || !php) push(scope.callables, name, decl);
    }
  }
  return scope;
}

/** The offsets of the `use` statements of the namespace block `block`, in order. */
export function importMarksOf(outline: OutlineFile | undefined, block: number): number[] {
  return (outline?.imports ?? []).flatMap((decl) => ((decl.block ?? 0) === block && decl.at !== undefined ? [decl.at] : [])).sort((a, b) => a - b);
}

/** How many of the sorted `marks` are before the offset `at` (a binary search). */
export function countBefore(marks: readonly number[], at: number): number {
  let low = 0;
  let high = marks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((marks[middle] as number) < at) low = middle + 1;
    else high = middle;
  }
  return low;
}
