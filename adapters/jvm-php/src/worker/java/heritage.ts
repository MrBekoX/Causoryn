/**
 * Supertypes of a class, record, enum or interface. `extends` of a class and of an interface is
 * INHERITS, `implements` is IMPLEMENTS; `permits` is not read. Generic arguments are removed, so
 * `Comparable<Order>` names the type `Comparable`.
 *
 * A clause the reader cannot read (a type node longer than the name limit, one with more annotations than are followed) or does not keep (more
 * types in one clause than `MAX_TYPES_PER_CLAUSE`) is not a clause that is absent: it is recorded as `HERITAGE_CUT`, so the type has an open
 * graph and no proof rests on its supertypes being all known.
 */
import { HERITAGE_CUT } from "../limits.js";
import type { HeritageDecl, TreeCursorLike } from "../types.js";
import { COMMENT_TYPES, eachChild, typeNameOf } from "./syntax.js";

/** Most supertypes read from one clause. */
const MAX_TYPES_PER_CLAUSE = 300;

/** The types a clause lists, in order; an item that cannot be read, or one past the cap, is `HERITAGE_CUT` (once). */
function typesOfList(cursor: TreeCursorLike): string[] {
  const names: string[] = [];
  let cut = false;
  eachChild(cursor, (list) => {
    if (list.nodeType !== "type_list") return true;
    eachChild(list, (item) => {
      if (!item.nodeIsNamed || COMMENT_TYPES.has(item.nodeType)) return true;
      if (names.length >= MAX_TYPES_PER_CLAUSE) {
        cut = true;
        return false;
      }
      const name = typeNameOf(item.currentNode);
      if (name === undefined) cut = true;
      else names.push(name);
      return true;
    });
    return false;
  });
  if (cut) names.push(HERITAGE_CUT);
  return names;
}

/** The supertype clauses of the declaration under `cursor`, owned by `owner`. */
export function readHeritage(cursor: TreeCursorLike, owner: string): HeritageDecl[] {
  const found: HeritageDecl[] = [];
  eachChild(cursor, (clause) => {
    const line = clause.startPosition.row + 1;
    switch (clause.nodeType) {
      case "superclass": {
        eachChild(clause, (item) => {
          if (!item.nodeIsNamed || COMMENT_TYPES.has(item.nodeType)) return true;
          found.push({ owner, edge: "INHERITS", target: typeNameOf(item.currentNode) ?? HERITAGE_CUT, line });
          return false;
        });
        break;
      }
      case "super_interfaces":
        for (const target of typesOfList(clause)) found.push({ owner, edge: "IMPLEMENTS", target, line });
        break;
      case "extends_interfaces":
        for (const target of typesOfList(clause)) found.push({ owner, edge: "INHERITS", target, line });
        break;
      default:
        break;
    }
  });
  return found;
}
