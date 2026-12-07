/** The extensions of a request (Kotlin) by name: the extension functions, and the extension properties, which a call reaches through `invoke`. */
import type { OutlineFile, SymbolDecl } from "../types.js";
import { extensionSegment, type SymbolEntry } from "./entries.js";

/** The extensions named by simple name. An extension property is given a declaration of its own that is not a node of the graph. */
export function buildExtensionTable(files: readonly OutlineFile[], join: (namespace: string, segment: string) => string): Map<string, SymbolEntry[]> {
  const table = new Map<string, SymbolEntry[]>();
  const push = (name: string, entry: SymbolEntry): void => {
    const list = table.get(name);
    if (list === undefined) table.set(name, [entry]);
    else list.push(entry);
  };
  for (const file of files) {
    for (const symbol of file.symbols) if (symbol.receiver !== undefined) push(symbol.name, { symbol, file });
    for (const property of file.extensionProperties ?? []) {
      const symbol: SymbolDecl = {
        kind: "Function",
        qualifiedName: join(property.namespace, extensionSegment(property.receiver, property.name)),
        name: property.name,
        span: { startLine: 1, endLine: 1 },
        namespace: property.namespace,
        receiver: property.receiver,
        ...(property.owner === undefined ? {} : { parent: property.owner }),
        ...(property.receiverAny === true ? { receiverAny: true as const } : {}),
        extensionProperty: true as const,
      };
      push(property.name, { symbol, file });
    }
  }
  return table;
}
