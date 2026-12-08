/**
 * PHP 8 attributes (`#[Route('/p', methods: ['GET'])]`) of a declaration, read with the cursor and
 * bounded: at most `MAX_ATTRIBUTES` attributes of one declaration and `MAX_ARGUMENTS` arguments of
 * one attribute are looked at. Attribute names are resolved through the `use` imports of the file.
 */
import { isExtraType } from "../extras.js";
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import type { PhpState } from "./state.js";
import { eachChild, lastSegment, nameOf } from "./syntax.js";

const MAX_ATTRIBUTES = 32;
const MAX_ARGUMENTS = 16;

/** One argument of an attribute: `path: '/x'` has the label `path`, `'/x'` has none. */
export interface AttributeArg {
  readonly label: string | undefined;
  readonly value: TreeNodeLike;
}

export interface AttributeInfo {
  /** The attribute name as written (a leading backslash is kept). */
  readonly written: string;
  readonly line: number;
  readonly endLine: number;
  readonly args: readonly AttributeArg[];
}

function readArguments(cursor: TreeCursorLike): AttributeArg[] {
  const args: AttributeArg[] = [];
  eachChild(cursor, (argument) => {
    if (argument.nodeType !== "argument") return;
    if (args.length >= MAX_ARGUMENTS) return false;
    const read: { label?: string; value?: TreeNodeLike } = {};
    eachChild(argument, (part) => {
      if (!part.nodeIsNamed || isExtraType(part.nodeType)) return;
      if (part.currentFieldName === "name") read.label = part.nodeText;
      else read.value ??= part.currentNode;
    });
    if (read.value !== undefined) args.push({ label: read.label, value: read.value });
  });
  return args;
}

function readAttribute(cursor: TreeCursorLike): AttributeInfo {
  const node = cursor.currentNode;
  const read: { written: string; args: AttributeArg[] } = { written: "", args: [] };
  eachChild(cursor, (part) => {
    const type = part.nodeType;
    if (read.written === "" && (type === "name" || type === "qualified_name")) read.written = nameOf(part.currentNode);
    else if (part.currentFieldName === "parameters") read.args = readArguments(part);
  });
  return { written: read.written, line: node.startPosition.row + 1, endLine: node.endPosition.row + 1, args: read.args };
}

/** The attributes of the declaration the cursor is on (empty when it has none). */
export function readAttributes(cursor: TreeCursorLike): AttributeInfo[] {
  const found: AttributeInfo[] = [];
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "attributes") return;
    eachChild(child, (group) => {
      eachChild(group, (attribute) => {
        if (attribute.nodeType !== "attribute") return;
        if (found.length >= MAX_ATTRIBUTES) return false;
        found.push(readAttribute(attribute));
      });
      return found.length < MAX_ATTRIBUTES;
    });
    return false;
  });
  return found;
}

/** What a class-like name written in this file stands for. */
export interface ResolvedName {
  /** The fully qualified name (without leading backslash) when the file's imports decide it. */
  readonly qualified: string;
  /** True when the name is absolute or an import of this file names it. */
  readonly proven: boolean;
}

/** Resolves a name written in this file through its `use` imports and its namespace. */
export function resolveWritten(state: PhpState, written: string): ResolvedName {
  if (written.startsWith("\\")) return { qualified: written.slice(1), proven: true };
  const head = written.split("\\", 1)[0] ?? written;
  const imported = state.uses.get(head);
  if (imported !== undefined) return { qualified: `${imported}${written.slice(head.length)}`, proven: true };
  return { qualified: state.namespace === "" ? written : `${state.namespace}\\${written}`, proven: false };
}

/**
 * How well `written` is known to be the class `expected`: `verified` when an import or an absolute
 * name proves it, `heuristic` when only the simple name matches, `undefined` when it is something else.
 */
export function identify(
  state: PhpState,
  written: string,
  expected: readonly string[],
): "verified" | "heuristic" | undefined {
  const resolved = resolveWritten(state, written);
  if (resolved.proven) return expected.includes(resolved.qualified) ? "verified" : undefined;
  // Written without an import: a fully qualified name in a file without a namespace is still exact.
  if (expected.includes(written)) return "verified";
  const simple = lastSegment(written);
  return !written.includes("\\") && expected.some((name) => lastSegment(name) === simple) ? "heuristic" : undefined;
}
