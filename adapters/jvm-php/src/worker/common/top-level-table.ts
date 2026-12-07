/**
 * The files that declare a top-level name of a namespace, by namespace and name. Both are keyed with `fold` (ASCII case folded in a language whose names ignore case, PHP),
 * so a lookup written in another case finds the declaration.
 */
import type { OutlineFile } from "../types.js";

/**
 * Builds the table: for each namespace and name, the files that declare it. A declaration counts for its own namespace (`symbol.namespace`, which a later namespace block of
 * a PHP file overrides), not for the first namespace of its file.
 */
export function buildTopLevelTable(files: readonly OutlineFile[], fold: (name: string) => string): Map<string, Map<string, OutlineFile[]>> {
  const table = new Map<string, Map<string, OutlineFile[]>>();
  const add = (namespaceName: string, written: string, file: OutlineFile): void => {
    const namespace = fold(namespaceName);
    const name = fold(written);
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
    for (const name of file.topLevelNames ?? []) add(file.namespace, name, file);
    for (const symbol of file.symbols) if (symbol.parent === undefined) add(symbol.namespace ?? file.namespace, symbol.name, file);
  }
  return table;
}
