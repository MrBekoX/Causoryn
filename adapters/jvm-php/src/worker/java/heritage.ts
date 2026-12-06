/**
 * Supertypes of a class, record, enum or interface. `extends` of a class and of an interface is
 * INHERITS, `implements` is IMPLEMENTS; `permits` is not read. Generic arguments are removed, so
 * `Comparable<Order>` names the type `Comparable`.
 */
import type { HeritageDecl, TreeCursorLike } from "../types.js";
import { eachChild, typeNameOf } from "./syntax.js";

/** Most supertypes read from one clause. */
const MAX_TYPES_PER_CLAUSE = 300;

function typesOfList(cursor: TreeCursorLike): string[] {
  const names: string[] = [];
  eachChild(cursor, (list) => {
    if (list.nodeType !== "type_list") return true;
    eachChild(list, (item) => {
      if (!item.nodeIsNamed || item.nodeType === "line_comment" || item.nodeType === "block_comment") return true;
      const name = typeNameOf(item.currentNode);
      if (name !== undefined) names.push(name);
      return names.length < MAX_TYPES_PER_CLAUSE;
    });
    return false;
  });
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
          if (!item.nodeIsNamed) return true;
          const target = typeNameOf(item.currentNode);
          if (target !== undefined) found.push({ owner, edge: "INHERITS", target, line });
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
