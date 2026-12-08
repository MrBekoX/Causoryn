/**
 * The namespaces in which a file that was not read completely may declare more than it was seen to. An unreadable file may declare top-level types and functions that the parser did
 * not see (an escape or a CR that ends a comment, a tail of the file that was skipped), and they are declarations of its package. A file that shows no package (Java and Kotlin: the
 * clause may be the hidden part) may declare them in any package. Such a declaration is in scope in every compilation unit of the namespace and shadows what a type-import-on-demand or
 * the platform packages supply (JLS 6.4.1, 7.5.2; Kotlin: the package before the star imports and the default imports; PHP: a function of the namespace before the global one), so
 * a name that a file of the namespace resolves past its own package is not proven. A single-type import is not affected (JLS 6.4.1).
 */
import type { OutlineFile } from "../types.js";
import type { TypeResolution } from "./entries.js";

export class OpenNamespaces {
  /** The namespaces, folded, of the files that were not read completely. */
  private readonly open = new Set<string>();
  /** True when an unreadable file of Java or Kotlin did not show its package. */
  private every = false;

  constructor(
    private readonly fold: (name: string) => string,
    private readonly isPhp: () => boolean,
  ) {}

  /** Records an unreadable file. */
  note(file: OutlineFile): void {
    this.open.add(this.fold(file.namespace));
    for (const symbol of file.symbols) if (symbol.namespace !== undefined) this.open.add(this.fold(symbol.namespace));
    if (file.namespace === "" && !this.isPhp()) this.every = true;
  }

  /** True when a file of the request that was not read completely may declare, in `namespace`, a top-level type or function that the request does not show. */
  has(namespace: string): boolean {
    return this.every || this.open.has(this.fold(namespace));
  }

  /** True when `bound` was found past the package (an import on demand, or a fully qualified name) and a file of that package that was not read may hide a type of the name. */
  hides(namespace: string, bound: TypeResolution, written: string): boolean {
    if (this.isPhp() || bound.kind !== "inset" || bound.open === true || !this.has(namespace)) return false;
    return bound.byWildcard === true || (bound.entry.symbol.parent === undefined && written.includes("."));
  }
}
