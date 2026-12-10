/**
 * Parameters of a function, method or closure: how many arguments it accepts and which variables
 * have a declared class type. Only a single class type counts (`Repo`, `?Repo`, `self`); unions,
 * intersections and built-in types give no usable type, so such a variable shadows an outer one.
 */
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import { compact, eachChild, writtenName } from "./syntax.js";
import { codeChild } from "../extras.js";

/** Most variables remembered per parameter list. */
const MAX_TRACKED_PARAMETERS = 256;

export interface ParamInfo {
  /** Largest accepted argument count. */
  arity: number;
  /** Smallest accepted argument count. */
  minArity: number;
  variadic: boolean;
  /** `$name` -> declared class type as written (`\\Own\\Class` for `self`), `null` for no usable type. */
  readonly vars: Map<string, string | null>;
  /** True when parameters past `MAX_TRACKED_PARAMETERS` were not recorded in `vars`: a variable not found there may be one of them. */
  overflow: boolean;
  /** Constructor parameters that also declare a property. */
  readonly promoted: Array<{ readonly name: string; readonly type: string }>;
}

/** The class type of a type node, or `null`. `selfName` is the qualified name of the enclosing class. */
export function typeNameOf(node: TreeNodeLike | null, selfName: string | undefined, namespace: string): string | null {
  if (node === null) return null;
  if (node.type === "optional_type") return typeNameOf(codeChild(node, 0), selfName, namespace);
  if (node.type !== "named_type") return null;
  const inner = codeChild(node, 0);
  if (inner === null) return null;
  const text = compact(inner.text);
  if (text === "self" || text === "static") return selfName === undefined ? null : `\\${selfName}`;
  if (text === "parent") return null;
  return writtenName(inner, namespace);
}

/** Reads the `parameters` of the declaration the cursor is on. */
export function readParams(cursor: TreeCursorLike, selfName: string | undefined, namespace: string): ParamInfo {
  const info: ParamInfo = { arity: 0, minArity: 0, variadic: false, vars: new Map(), overflow: false, promoted: [] };
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "parameters") return;
    eachChild(child, (param) => {
      const kind = param.nodeType;
      if (kind !== "simple_parameter" && kind !== "variadic_parameter" && kind !== "property_promotion_parameter") return;
      const node = param.currentNode;
      info.arity += 1;
      if (kind === "variadic_parameter") info.variadic = true;
      else if (node.childForFieldName("default_value") === null) info.minArity += 1;
      const declared = kind === "variadic_parameter" ? null : typeNameOf(node.childForFieldName("type"), selfName, namespace);
      const name = node.childForFieldName("name")?.text;
      if (name !== undefined && info.vars.size < MAX_TRACKED_PARAMETERS) info.vars.set(name, declared);
      else if (name !== undefined) info.overflow = true;
      if (kind === "property_promotion_parameter" && declared !== null && name !== undefined) {
        info.promoted.push({ name, type: declared });
      }
    });
    return false;
  });
  return info;
}
