/**
 * Supertypes of a class-like declaration, from its `delegation_specifiers`. A constructor call
 * (`Base(args)`) names the superclass: INHERITS. A bare type is a class or an interface and is left
 * to the target (`AUTO`) unless the owner is an interface, whose supertypes are always interfaces
 * (INHERITS). `Foo by expr` is a delegation, not proof of the relation: IMPLEMENTS, heuristic.
 */
import { HERITAGE_CUT } from "../limits.js";
import type { HeritageDecl, TreeNodeLike } from "../types.js";
import { kidsScan, kidOfType, startLine, typeNameOf } from "./shapes.js";

/** Most supertypes read from one declaration. */
const MAX_SUPERTYPES = 256;

/** What `readHeritage` found. */
export interface Heritage {
  readonly decls: HeritageDecl[];
  /** Supertype names as written, in order. */
  readonly names: string[];
}

/** The supertype a specifier names, or `undefined` when its type cannot be read (a function type, a name that is too long): the clause then stands for a supertype that is not known. */
function specifierTarget(specifier: TreeNodeLike, owner: string, ownerIsInterface: boolean): { readonly name: string; readonly decl: HeritageDecl } | undefined {
  const line = startLine(specifier);
  const invocation = kidOfType(specifier, ["constructor_invocation"], 4);
  if (invocation !== undefined) {
    const name = typeNameOf(kidOfType(invocation, ["user_type"], 4));
    return name === undefined ? undefined : { name, decl: { owner, edge: "INHERITS", target: name, line } };
  }
  const delegation = kidOfType(specifier, ["explicit_delegation"], 4);
  if (delegation !== undefined) {
    const name = typeNameOf(kidOfType(delegation, ["user_type", "nullable_type"], 4));
    return name === undefined ? undefined : { name, decl: { owner, edge: "IMPLEMENTS", target: name, heuristic: true, line } };
  }
  const name = typeNameOf(kidOfType(specifier, ["user_type", "nullable_type"], 4));
  if (name === undefined) return undefined;
  return { name, decl: { owner, edge: ownerIsInterface ? "INHERITS" : "AUTO", target: name, line } };
}

/** The supertypes declared by the `delegation_specifiers` of `declaration` (a class, object or companion node). */
export function readHeritage(declaration: TreeNodeLike, owner: string, ownerIsInterface: boolean): Heritage {
  const list = kidOfType(declaration, ["delegation_specifiers"], 12);
  const decls: HeritageDecl[] = [];
  const names: string[] = [];
  if (list === undefined) return { decls, names };
  const limit = MAX_SUPERTYPES * 2 + 4;
  // A list that was not read to its end (more specifiers than are read, or a flood of comments that ended the scan) leaves a supertype that is not known.
  const scan = kidsScan(list, limit + 1);
  let cut = !scan.complete || scan.kids.length > limit;
  for (const specifier of scan.kids.slice(0, limit)) {
    if (specifier.type !== "delegation_specifier") continue;
    const found = specifierTarget(specifier, owner, ownerIsInterface);
    if (found === undefined) {
      // A supertype that is there and cannot be read is not an absent one: it may declare any member (see `Supertypes.cut`).
      cut = true;
      continue;
    }
    if (decls.length >= MAX_SUPERTYPES) {
      cut = true;
      break;
    }
    decls.push(found.decl);
    names.push(found.name);
  }
  // A supertype past the cap is not read: one clause stands for the rest and leaves the graph of the type open (see `Supertypes.cut`).
  if (cut) decls.push({ owner, edge: "AUTO", target: HERITAGE_CUT, line: startLine(list) });
  return { decls, names };
}
