import type { SymbolEntry } from "./symbols.js";

/** The direct supertypes of a type. */
export interface Supertypes {
  readonly inset: readonly SymbolEntry[];
  readonly external: readonly { readonly name: string; readonly established: boolean }[];
  /** True when a supertype of the request was bound through a wildcard import (a declaration of the same name in a file that was not analyzed would win). */
  readonly wildcard: boolean;
  /** The superclass in the request (the link of the class chain), when the clause names one. */
  readonly parent: SymbolEntry | undefined;
  /** The interfaces in the request (Java and PHP). */
  readonly interfaces: readonly SymbolEntry[];
  /** The traits in the request that the type uses (PHP `use`). */
  readonly traits: readonly SymbolEntry[];
  /** True when the superclass link is not proven: a superclass outside the request, or, in an incomplete request, one bound through a wildcard import. */
  readonly unknownParent: boolean;
  /** True when an interface of the type is outside the request, or in an incomplete request bound through a wildcard import. */
  readonly unknownInterface: boolean;
  /** True when a trait the type uses is outside the request, or in an incomplete request bound through a wildcard import. */
  readonly unknownTrait: boolean;
  /** True when a trait `use` of the type has an adaptation block (PHP `insteadof`, `as`), whose rules are not read. */
  readonly adapted: boolean;
  /** True when the clauses of the type were not all read (more than `MAX_HERITAGE_PER_OWNER`): the dropped ones may name any supertype, so the graph is open at this type. */
  readonly cut: boolean;
  /** True when a name of a clause stands for more than one declaration of the request (two files declare the type of that name): the link to the supertype is not one type. */
  readonly ambiguous: boolean;
}
