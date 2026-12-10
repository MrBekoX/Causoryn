/**
 * The flags of a class declared with `#[Attribute(...)]` (PHP manual, Attributes, `Attribute`): `Attribute::TARGET_CLASS` 1, `TARGET_FUNCTION` 2, `TARGET_METHOD` 4, `TARGET_PROPERTY` 8,
 * `TARGET_CLASS_CONSTANT` 16, `TARGET_PARAMETER` 32, `TARGET_ALL` 63 (the default) and `IS_REPEATABLE` 64, added up with `|`. A class whose attribute does not say what the flags are
 * (a variable, a constant of another class, any other operator) has flags that are not read. PHP does not inherit the attribute from a parent: only the class that declares it is
 * an attribute class, so a class that extends `Route` is one that a method may carry only when it declares `#[Attribute]` itself.
 */
import { codeChild } from "../extras.js";
import type { TreeNodeLike } from "../types.js";
import { identify, type AttributeInfo } from "./attributes.js";
import type { PhpState } from "./state.js";
import { compact } from "./syntax.js";

const ATTRIBUTE_CLASS: readonly string[] = ["Attribute"];
const MAX_DEPTH = 4;
const ALL_TARGETS = 63;

const CONSTANTS: Readonly<Record<string, number>> = {
  TARGET_CLASS: 1,
  TARGET_FUNCTION: 2,
  TARGET_METHOD: 4,
  TARGET_PROPERTY: 8,
  TARGET_CLASS_CONSTANT: 16,
  TARGET_PARAMETER: 32,
  TARGET_ALL: 63,
  IS_REPEATABLE: 64,
};

function flagsOf(node: TreeNodeLike | null, depth: number): number | null {
  if (node === null || depth > MAX_DEPTH) return null;
  if (node.type === "integer") return /^[0-9]{1,6}$/u.test(node.text) ? Number(node.text) : null;
  if (node.type === "parenthesized_expression") return flagsOf(codeChild(node, 0), depth + 1);
  if (node.type === "class_constant_access_expression") {
    const scope = codeChild(node, 0);
    const name = codeChild(node, 1);
    if (scope === null || name === null || compact(scope.text).replace(/^\\/u, "").toLowerCase() !== "attribute") return null;
    return Object.hasOwn(CONSTANTS, name.text) ? (CONSTANTS[name.text] as number) : null;
  }
  if (node.type === "binary_expression" && node.childForFieldName("operator")?.text === "|") {
    const left = flagsOf(node.childForFieldName("left"), depth + 1);
    const right = flagsOf(node.childForFieldName("right"), depth + 1);
    return left === null || right === null ? null : left | right;
  }
  return null;
}

/** The flags of the class whose attributes are `attributes`: `undefined` for a class that is not declared with `#[Attribute]`, `null` when its flags are not read. */
export function attributeFlagsOf(state: PhpState, attributes: readonly AttributeInfo[]): number | null | undefined {
  const attribute = attributes.find((candidate) => identify(state, candidate.written, ATTRIBUTE_CLASS) === "verified");
  if (attribute === undefined) return undefined;
  if (attribute.args.length === 0) return attribute.argsCut === true ? null : ALL_TARGETS;
  const first = attribute.args[0];
  if (attribute.args.length > 1 || attribute.argsCut === true || first === undefined || (first.label !== undefined && first.label !== "flags")) return null;
  return flagsOf(first.value, 0);
}
