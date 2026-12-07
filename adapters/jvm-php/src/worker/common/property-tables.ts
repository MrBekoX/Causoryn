/** The properties of the types of a request (Kotlin), by name and by name and owner (see `SymbolIndex.propertiesNamed`). */
import type { OutlineFile, PropertyDecl } from "../types.js";
import { entryKey, type SymbolEntry } from "./entries.js";

/** A property together with the type that declares it. */
export interface PropertyEntry {
  readonly owner: SymbolEntry;
  readonly access: PropertyDecl["access"];
}

/** The properties by name, and by name and owner key, so that one receiver asks for its own types only. */
export interface PropertyTables {
  readonly byName: Map<string, PropertyEntry[]>;
  readonly byOwner: Map<string, PropertyEntry[]>;
}

function push(map: Map<string, PropertyEntry[]>, key: string, value: PropertyEntry): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

export function buildPropertyTables(files: readonly OutlineFile[], entryOf: (path: string, owner: string) => SymbolEntry | undefined): PropertyTables {
  const byName = new Map<string, PropertyEntry[]>();
  const byOwner = new Map<string, PropertyEntry[]>();
  for (const file of files) {
    for (const property of file.properties ?? []) {
      const owner = entryOf(file.path, property.owner);
      if (owner === undefined) continue;
      push(byName, property.name, { owner, access: property.access });
      push(byOwner, `${property.name}\u0000${entryKey(owner)}`, { owner, access: property.access });
    }
  }
  return { byName, byOwner };
}
