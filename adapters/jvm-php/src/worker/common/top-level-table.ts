/**
 * The files that declare a top-level name of a namespace, by namespace, kind and name. The namespace is keyed with `fold` (ASCII case folded in a language whose names
 * ignore case, PHP), and so is a class or function name; a constant name keeps its case (PHP manual, Namespaces, Using namespaces: classes, functions and constants are
 * imported into three separate tables, and only constants are case-sensitive).
 */
import type { ImportDecl, OutlineFile } from "../types.js";

/** What a top-level name declares: `class` (a class, interface, trait or enum), `function`, or `const` (a constant, property or type alias: anything else). */
export type TopLevelKind = "class" | "function" | "const";

const KINDS: readonly TopLevelKind[] = ["class", "function", "const"];

/** The kind that an import of the language names, or `undefined` when its language has one table for all of them (Java, Kotlin). */
export function importedKind(decl: ImportDecl, foldsNames: boolean): TopLevelKind | undefined {
  if (!foldsNames) return undefined;
  return decl.importKind === "function" ? "function" : decl.importKind === "const" ? "const" : "class";
}

/** The table: namespace, then kind and name, then the files. */
export type TopLevelTable = ReadonlyMap<string, ReadonlyMap<string, readonly OutlineFile[]>>;

function nameKey(kind: TopLevelKind, name: string, fold: (name: string) => string): string {
  return `${kind}\u0000${kind === "const" ? name : fold(name)}`;
}

/**
 * Builds the table: for each namespace, kind and name, the files that declare it. A declaration counts for its own namespace (`symbol.namespace`, which a later namespace
 * block of a PHP file overrides), not for the first namespace of its file.
 */
export function buildTopLevelTable(files: readonly OutlineFile[], fold: (name: string) => string): Map<string, Map<string, OutlineFile[]>> {
  const table = new Map<string, Map<string, OutlineFile[]>>();
  const add = (namespaceName: string, kind: TopLevelKind, written: string, file: OutlineFile): void => {
    const namespace = fold(namespaceName);
    const name = nameKey(kind, written, fold);
    let names = table.get(namespace);
    if (names === undefined) {
      names = new Map();
      table.set(namespace, names);
    }
    const declaring = names.get(name);
    if (declaring === undefined) names.set(name, [file]);
    else if (declaring[declaring.length - 1] !== file) declaring.push(file);
  };
  for (const file of files) {
    for (const name of file.topLevelNames ?? []) add(file.namespace, "const", name, file);
    for (const symbol of file.symbols) {
      if (symbol.parent !== undefined) continue;
      add(symbol.namespace ?? file.namespace, symbol.kind === "Class" || symbol.kind === "Interface" ? "class" : symbol.kind === "Function" ? "function" : "const", symbol.name, file);
    }
  }
  return table;
}

/** The files that declare `name` in `namespace` as a top-level name of `kind` (every kind when it is not given). */
export function findTopLevel(table: TopLevelTable, fold: (name: string) => string, namespace: string, name: string, kind?: TopLevelKind): readonly OutlineFile[] {
  const names = table.get(fold(namespace));
  if (names === undefined) return [];
  if (kind !== undefined) return names.get(nameKey(kind, name, fold)) ?? [];
  const files: OutlineFile[] = [];
  const seen = new Set<OutlineFile>();
  for (const each of KINDS) {
    for (const file of names.get(nameKey(each, name, fold)) ?? []) {
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
    }
  }
  // The requested files come in path order, as the files of the index do.
  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}
