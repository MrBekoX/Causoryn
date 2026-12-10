/**
 * The small expressions that the reader keeps of an attribute that may be a class that extends Symfony's `Route`, and of the constructor of such a class: a string literal, a parameter,
 * strings joined with `.`, and a list of those (`methods: ['GET']`). Anything else is `unknown`, never a guess. The request-wide step (`common/php-route-attributes.ts`) puts the
 * pieces together: it needs the usage of the attribute, which a file shows, and the constructor of the class, which another file holds.
 *
 * Bounds: an expression is read to `MAX_DEPTH` levels, a concatenation to `MAX_PARTS` parts and a list to `MAX_ITEMS` items; a constructor keeps `MAX_PARAMS` parameters and `MAX_CALL_ARGS`
 * arguments of its `parent::__construct` call.
 */
import { codeChild, codeChildCount } from "../extras.js";
import type { ArgExpr, AttributeUsage, ConstructorForward, TreeCursorLike, TreeNodeLike, WrittenArg } from "../types.js";
import type { AttributeInfo } from "./attributes.js";
import { eachChild, literalString } from "./syntax.js";

const MAX_DEPTH = 4;
const MAX_PARTS = 8;
const MAX_ITEMS = 16;
const MAX_PARAMS = 16;
const MAX_CALL_ARGS = 16;
/** Longest string literal, label and parameter name that are kept; a longer one is `unknown`, never a cut text. */
const MAX_TEXT = 4096;
const MAX_NAME = 64;
/** Longest constructor body (in characters) whose text is searched for a second call to the parent constructor. */
const MAX_BODY_CHARS = 20_000;
const UNKNOWN: ArgExpr = { kind: "unknown" };
const PARENT_CALL = /parent\s*::\s*__construct/giu;

function concatParts(node: TreeNodeLike, depth: number, out: ArgExpr[]): boolean {
  if (node.type === "binary_expression") {
    if (node.childForFieldName("operator")?.text !== ".") return false;
    const left = node.childForFieldName("left");
    const right = node.childForFieldName("right");
    return left !== null && right !== null && concatParts(left, depth, out) && concatParts(right, depth, out);
  }
  if (out.length >= MAX_PARTS) return false;
  out.push(exprOf(node, depth + 1));
  return true;
}

/** The expression of a node: a literal string, a variable, strings joined with `.`, a list of expressions; `unknown` for anything else. */
export function exprOf(node: TreeNodeLike | null | undefined, depth = 0): ArgExpr {
  if (node === null || node === undefined || depth > MAX_DEPTH) return UNKNOWN;
  const text = literalString(node);
  if (text !== undefined) return text.length > MAX_TEXT ? UNKNOWN : { kind: "text", text };
  if (node.type === "variable_name") return /^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(node.text) ? { kind: "param", name: node.text.slice(1) } : UNKNOWN;
  if (node.type === "parenthesized_expression") return exprOf(codeChild(node, 0), depth + 1);
  if (node.type === "binary_expression") {
    const parts: ArgExpr[] = [];
    return concatParts(node, depth, parts) && parts.length > 1 ? { kind: "concat", parts } : UNKNOWN;
  }
  if (node.type === "array_creation_expression") {
    const count = codeChildCount(node);
    if (count > MAX_ITEMS) return UNKNOWN;
    const items: ArgExpr[] = [];
    for (let at = 0; at < count; at += 1) {
      const element = codeChild(node, at);
      // An element with a key (or a spread) is not a plain item: the list is not read.
      if (element === null || element.type !== "array_element_initializer" || codeChildCount(element) !== 1) return UNKNOWN;
      items.push(exprOf(codeChild(element, 0), depth + 1));
    }
    return { kind: "list", items };
  }
  return UNKNOWN;
}

/** The label of an argument; a label longer than `MAX_NAME` is one that no parameter has, and stands for itself as a name that matches nothing. */
function labelOf(label: string | undefined): { label?: string } {
  return label === undefined ? {} : { label: label.length > MAX_NAME ? "\u0000long" : label };
}

/** The attribute as a usage of a class that may extend `Route` (see `AttributeUsage`). */
export function usageOf(attribute: AttributeInfo): AttributeUsage {
  const spread = attribute.args.some((arg) => arg.value.type === "variadic_unpacking");
  return {
    written: attribute.written,
    at: attribute.at,
    args: attribute.args.map((arg) => ({ ...labelOf(arg.label), value: exprOf(arg.value) })),
    cut: attribute.argsCut === true || spread,
    line: attribute.line,
    endLine: attribute.endLine,
  };
}

function paramsOf(cursor: TreeCursorLike): ConstructorForward["params"] | undefined {
  const params: Array<ConstructorForward["params"][number]> = [];
  let overflow = false;
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "parameters") return;
    eachChild(child, (param) => {
      const kind = param.nodeType;
      if (kind !== "simple_parameter" && kind !== "variadic_parameter" && kind !== "property_promotion_parameter") return;
      if (params.length >= MAX_PARAMS) {
        overflow = true;
        return false;
      }
      const node = param.currentNode;
      const name = node.childForFieldName("name")?.text.replace(/^\$/u, "");
      if (name === undefined || name.length > MAX_NAME) {
        overflow = true;
        return false;
      }
      const fallback = node.childForFieldName("default_value");
      params.push({ name, ...(kind === "variadic_parameter" ? { variadic: true as const } : {}), ...(fallback === null ? {} : { byDefault: exprOf(fallback) }) });
    });
    return false;
  });
  return overflow ? undefined : params;
}

/** The arguments of a `parent::__construct(...)` call, or `null` when one of them is a spread or more than are read. */
function callArgsOf(call: TreeNodeLike): WrittenArg[] | null {
  const list = call.childForFieldName("arguments");
  if (list === null) return null;
  const args: WrittenArg[] = [];
  const count = Math.min(list.namedChildCount, MAX_CALL_ARGS + 1);
  for (let at = 0; at < count; at += 1) {
    const argument = list.namedChild(at);
    if (argument === null || argument.type !== "argument") return null;
    if (args.length >= MAX_CALL_ARGS) return null;
    const label = argument.childForFieldName("name")?.text;
    let value: TreeNodeLike | null = null;
    for (let part = 0; part < argument.namedChildCount; part += 1) {
      const child = argument.namedChild(part);
      if (child !== null && child !== argument.childForFieldName("name") && child.type !== "comment") value = child;
    }
    if (value === null || value.type === "variadic_unpacking") return null;
    args.push({ ...labelOf(label), value: exprOf(value) });
  }
  return args;
}

/** True when the statement only sets a property of `$this` (`$this->x = $y;`): it leaves the parameters alone. */
function setsOwnProperty(statement: TreeNodeLike): boolean {
  const assignment = codeChild(statement, 0);
  if (statement.type !== "expression_statement" || assignment === null || assignment.type !== "assignment_expression") return false;
  const target = assignment.childForFieldName("left");
  const object = target?.childForFieldName("object");
  return target?.type === "member_access_expression" && object?.text === "$this";
}

/** The call `parent::__construct(...)` that the body of the constructor is made of: the only call of its text, a statement of the body (the other statements only set properties of `$this`). */
function parentCallOf(body: TreeNodeLike): WrittenArg[] | null {
  if (body.text.length > MAX_BODY_CHARS || (body.text.match(PARENT_CALL)?.length ?? 0) !== 1) return null;
  const count = codeChildCount(body);
  if (count > MAX_PARAMS * 2) return null;
  let call: WrittenArg[] | null = null;
  for (let at = 0; at < count; at += 1) {
    const statement = codeChild(body, at);
    if (statement === null) return null;
    const inner = statement.type === "expression_statement" ? codeChild(statement, 0) : null;
    if (inner !== null && inner.type === "scoped_call_expression" && inner.childForFieldName("scope")?.text === "parent" && inner.childForFieldName("name")?.text.toLowerCase() === "__construct") {
      call = callArgsOf(inner);
      if (call === null) return null;
    } else if (!setsOwnProperty(statement)) return null;
  }
  return call;
}

/** What the constructor under the cursor passes to the constructor of its parent; `undefined` when its parameters were not all read. */
export function forwardOf(cursor: TreeCursorLike): ConstructorForward | undefined {
  const params = paramsOf(cursor);
  if (params === undefined) return undefined;
  const body = cursor.currentNode.childForFieldName("body");
  return { params, call: body === null ? null : parentCallOf(body) };
}
