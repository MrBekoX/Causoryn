/** The import tables of a file scope (see `SymbolIndex.scopeOf`). */
import type { ImportDecl } from "../types.js";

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

