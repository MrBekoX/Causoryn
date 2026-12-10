/**
 * Syntax-tree shapes of tree-sitter-kotlin 1.1.0 that the Kotlin analyzer relies on. Each shape was
 * confirmed by parsing small samples with the installed runtime and the pinned grammar.
 *
 * Declarations
 * - `class_declaration` covers classes, interfaces and enum classes. The keyword is an anonymous
 *   child (`class` or `interface`); `fun interface` has `fun` and `interface` anonymous children.
 *   `data`, `sealed`, `enum`, `annotation`, `inner` are `class_modifier` tokens in `modifiers`;
 *   `expect` and `actual` are `platform_modifier` tokens. The name is the field `name`.
 * - `object_declaration` (field `name`), `companion_object` (optional field `name`), `object_literal`
 *   (anonymous object; delegation_specifiers and class_body, no name), `type_alias` (its name is kept in `topLevelNames`).
 * - `function_declaration`: field `name`; a receiver type is a `user_type` or `nullable_type` child
 *   BEFORE the name; `function_body` (block or expression) is absent for abstract, interface and
 *   `expect` members. `secondary_constructor` has `constructor_delegation_call` (anonymous `this` or
 *   `super` plus `value_arguments`).
 * - `function_value_parameters` is flat: `parameter` (identifier, type) children, optional
 *   `parameter_modifiers` (`vararg`) before a parameter, and a default value is an expression
 *   sibling that FOLLOWS its parameter.
 * - `primary_constructor` > `class_parameters` > `class_parameter` (identifier, type, anonymous `val`
 *   or `var`; a default value is an anonymous `=` and an expression INSIDE the same node).
 * - Backtick names are kept in the identifier text; `unquote` strips them.
 *
 * Heritage: `delegation_specifiers` > `delegation_specifier` > `constructor_invocation` (class
 * supertype with arguments), a bare `user_type` (class or interface), or `explicit_delegation`
 * (`Foo by expr`: user_type and the delegate expression).
 *
 * Imports: `import` > `qualified_identifier` (identifier children), an anonymous `*` for a wildcard,
 * and a direct `identifier` child after the anonymous `as` for an alias. `package_header` >
 * `qualified_identifier`.
 *
 * Calls: `call_expression` children are [callee, type_arguments?, value_arguments?, annotated_lambda*].
 * The callee is an `identifier`, or a `navigation_expression` (receiver expression, then the member
 * identifier; `?.` and `.` are anonymous). A trailing lambda on a call that already has arguments
 * makes an OUTER `call_expression` whose first child is the inner `call_expression`. Kotest's string
 * builder `"name" { }` is a `call_expression` whose callee is a `string_literal`. `this_expression`
 * and `super_expression` (optionally labelled) are the implicit receivers. `x!!` is a
 * `unary_expression` (field `argument`). A generic constructor call such as `Foo<Int>(3)` can be
 * parsed as comparisons by this grammar; `emptyList<Int>()` is a regular call with `type_arguments`.
 *
 * Strings: `string_literal` and `multiline_string_literal` hold `string_content` (never facts) and
 * `interpolation` nodes; the expression inside an interpolation is code and is walked.
 *
 * Complexity: `if_expression` (an else-if is a nested one), `when_entry` (the field `condition` is
 * absent for `else`), `for_statement`, `while_statement`, `do_while_statement`, `catch_block`, and
 * `binary_expression` whose field `operator` is `&&` or `||`.
 *
 * Annotations: `modifiers` > `annotation` > `user_type` (no arguments) or `constructor_invocation`
 * (`user_type` and `value_arguments`); `value_argument` is [identifier name, expression] when named.
 * Array arguments are `collection_literal`.
 *
 * Known grammar limit: a class body written on one line that is followed by another declaration can
 * make the parser produce an ERROR subtree. Such a file is analyzed from the parts that parsed and
 * gets a warning.
 */
import { codeKids, isExtraType, MAX_SCAN, scanKids, scanLedger, type KidScan } from "../extras.js";
import { boundedName, compactCode, digest12 } from "../names.js";
import type { TreeNodeLike } from "../types.js";

/** Most children of one node that are inspected by index (`child(i)` is linear in `i`). */
export const MAX_CHILDREN = 512;

/**
 * The non-comment children of `node`, at most `limit` of them. Comments are extras (see `extras.ts`): they stand between any two tokens and are not counted against `limit`,
 * so a comment never pushes a child out of the read. At most `limit + MAX_SCAN` children are read, so a node with a flood of comments costs a bounded scan.
 */
export function kids(node: TreeNodeLike, limit: number = MAX_CHILDREN): TreeNodeLike[] {
  return codeKids(node, limit);
}

/** The same read as `kids`, with whether it reached the end of the node (`complete`): a list that stopped at `limit` or in a window of comments is not the whole list. */
export function kidsScan(node: TreeNodeLike, limit: number = MAX_CHILDREN): KidScan {
  return scanKids(node, limit);
}

/**
 * The first non-comment child of one of the given types, among the first `limit` non-comment children. `undefined` means that there is none only when the node was read to its end or
 * to `limit` code children (the grammar gives a node of this shape no more); a scan that ended in the window of comments, with children left unread, counts in the `scanLedger`
 * (the file has an unknown part, see `markUnreadable`).
 */
export function kidOfType(node: TreeNodeLike, types: readonly string[], limit: number = 16): TreeNodeLike | undefined {
  const count = Math.min(node.childCount, limit + MAX_SCAN);
  let seen = 0;
  let index = 0;
  for (; index < count && seen < limit; index += 1) {
    const child = node.child(index);
    if (child === null || isExtraType(child.type)) continue;
    if (types.includes(child.type)) return child;
    seen += 1;
  }
  if (seen < limit && index < node.childCount) scanLedger.unreadScans += 1;
  return undefined;
}

/** True when `node` has a direct child with the given type (named or anonymous). */
export function hasToken(node: TreeNodeLike, token: string, limit: number = 16): boolean {
  return kidOfType(node, [token], limit) !== undefined;
}

/** An identifier text without the backticks of a quoted name. */
export function unquote(text: string): string {
  return text.length >= 2 && text.startsWith("`") && text.endsWith("`") ? text.slice(1, -1) : text;
}

/** The declared or written name of an identifier node: unquoted and bounded. */
export function nameOf(node: TreeNodeLike | null | undefined): string | undefined {
  return node === null || node === undefined ? undefined : boundedName(unquote(node.text));
}

/** Most children of a name node that are read. */
const MAX_NAME_CHILDREN = 64;

/** Joins the identifier children of a `qualified_identifier` or `user_type` with dots; `undefined` for a name that is too long to be read whole. */
export function dottedText(node: TreeNodeLike): string | undefined {
  // A name with more children than are read is not a name the worker can give: a cut name would be another name.
  if (node.childCount > MAX_NAME_CHILDREN) return undefined;
  const parts: string[] = [];
  for (const child of kids(node, MAX_NAME_CHILDREN)) {
    if (child.type === "identifier") parts.push(unquote(child.text));
  }
  return parts.length === 0 ? undefined : parts.join(".");
}

const TYPE_WRAPPERS: readonly string[] = ["user_type", "nullable_type", "parenthesized_type", "non_nullable_type"];

/** The class type a type node names, as written without type arguments, or undefined (function types, `dynamic`). */
export function typeNameOf(node: TreeNodeLike | null | undefined): string | undefined {
  let current: TreeNodeLike | null | undefined = node;
  for (let hops = 0; current !== null && current !== undefined && hops < 8; hops += 1) {
    if (current.type === "user_type") return dottedText(current);
    if (current.type === "nullable_type" || current.type === "parenthesized_type" || current.type === "non_nullable_type") {
      current = kidOfType(current, TYPE_WRAPPERS);
      continue;
    }
    return undefined;
  }
  return undefined;
}

/** The receiver kept for an extension on a function type: no declaration of the request has that name, so only a function type reaches it. */
export const FUNCTION_RECEIVER = "kotlin.Function";

/** Starts the receiver kept for an extension whose receiver type the worker does not read: it may name any type, so the extension applies to every receiver. */
export const UNREADABLE_RECEIVER = "unreadable#";

/** The wrapper types that are followed to a receiver type, and how far. */
const RECEIVER_WRAPPER_HOPS = 8;

/** Most source characters of a receiver type that are read for the digest of an unreadable one (see `receiverNameOf`). */
const MAX_DIGEST_SOURCE = 1_024;

/**
 * What an extension receiver type stands for, as the text that the declaration keeps: the class it names, `kotlin.Function` for a function type (found by following the
 * wrappers to their end), and otherwise a receiver that is not read (more wrappers than are followed, or a type the reader does not know): it may be any type, never a library
 * type (Kotlin specification, Types: parenthesized types and type nullability).
 */
export function receiverNameOf(node: TreeNodeLike): string {
  const named = typeNameOf(node);
  if (named !== undefined) return named;
  let current: TreeNodeLike | null | undefined = node;
  for (let hops = 0; current !== null && current !== undefined && hops < RECEIVER_WRAPPER_HOPS; hops += 1) {
    if (current.type === "function_type") return FUNCTION_RECEIVER;
    if (current.type !== "nullable_type" && current.type !== "parenthesized_type" && current.type !== "non_nullable_type") break;
    current = kidOfType(current, [...TYPE_WRAPPERS, "function_type"]);
  }
  // A type of many characters is digested as written: reading it token by token costs its length for a name that only tells one unreadable receiver from another, and two spellings of one
  // very long type may then be two names, which is no more than an unreadable receiver is.
  const written = node.endIndex - node.startIndex > MAX_DIGEST_SOURCE ? node.text : compactCode(node.text, "kotlin");
  return `${UNREADABLE_RECEIVER}${digest12(written)}`;
}

/** Most nesting of type arguments that is read into a parameter type; deeper types are unreadable. */
const MAX_TYPE_DEPTH = 8;

/**
 * A type as it is compared in an overload: the dotted name, the type arguments in angle brackets (`Map<String,List<Int?>>`, with `in`/`out`
 * before a projection and `*` for a star) and a `?` after a nullable type. `String?` is not `String` and `List<Int>` is not `List<String>`
 * for the argument that selects a function (Kotlin specification, Types, Type nullability; Overload resolution, Determining function
 * applicability), so both stay in the text. `undefined` for a type the worker does not read: a function type, `dynamic`, a definitely
 * non-null type (`T & Any`), or a type with type arguments on a segment that is not the last (`Outer<A>.Inner`).
 */
export function typeTextOf(node: TreeNodeLike | null | undefined, depth: number = 0): string | undefined {
  if (node === null || node === undefined || depth > MAX_TYPE_DEPTH) return undefined;
  if (node.type === "nullable_type") {
    const inner = typeTextOf(kidOfType(node, TYPE_WRAPPERS), depth);
    return inner === undefined ? undefined : `${inner}?`;
  }
  if (node.type === "parenthesized_type") return typeTextOf(kidOfType(node, TYPE_WRAPPERS), depth);
  if (node.type !== "user_type") return undefined;
  const parts = kids(node, 64);
  const lastIdentifier = parts.reduce((last, part, at) => (part.type === "identifier" ? at : last), -1);
  const head = dottedText(node);
  if (head === undefined) return undefined;
  const argumentLists = parts.filter((part) => part.type === "type_arguments");
  if (argumentLists.length === 0) return head;
  const list = argumentLists[0];
  if (argumentLists.length > 1 || list === undefined || parts.indexOf(list) < lastIdentifier) return undefined;
  const written: string[] = [];
  for (const projection of kids(list, 64)) {
    if (projection.type !== "type_projection") continue;
    const variance = kidOfType(projection, ["variance_modifier"], 4)?.text;
    const inner = kidOfType(projection, TYPE_WRAPPERS, 8);
    if (inner === undefined) {
      if (!hasToken(projection, "*", 4)) return undefined;
      written.push("*");
      continue;
    }
    const text = typeTextOf(inner, depth + 1);
    if (text === undefined) return undefined;
    written.push(variance === undefined ? text : `${variance} ${text}`);
  }
  return written.length === 0 ? undefined : `${head}<${written.join(",")}>`;
}

/** The first child that is a type node. */
export function typeKid(node: TreeNodeLike): TreeNodeLike | undefined {
  return kidOfType(node, TYPE_WRAPPERS, 24);
}

/** True for a name that looks like a type (starts with an upper-case letter). */
export function looksLikeType(name: string): boolean {
  return /^\p{Lu}/u.test(unquote(name));
}

/** 1-based first line of a node. */
export function startLine(node: TreeNodeLike): number {
  return node.startPosition.row + 1;
}

/** 1-based last line of a node. */
export function endLine(node: TreeNodeLike): number {
  return node.endPosition.row + 1;
}

/** A line range that never ends before it starts. */
export function spanOf(node: TreeNodeLike): { readonly startLine: number; readonly endLine: number } {
  const first = startLine(node);
  return { startLine: first, endLine: Math.max(first, endLine(node)) };
}
