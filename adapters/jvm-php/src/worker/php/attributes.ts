/**
 * PHP 8 attributes (`#[Route('/p', methods: ['GET'])]`) of a declaration, read with the cursor and
 * bounded: at most `MAX_ATTRIBUTES` attributes of one declaration and `MAX_ARGUMENTS` arguments of
 * one attribute are looked at. Attribute names are resolved through the `use` imports of the file.
 */
import { isExtraType, scanLedger } from "../extras.js";
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import type { PhpState } from "./state.js";
import { asciiLower, eachChild, lastSegment, nameOf } from "./syntax.js";

const MAX_ATTRIBUTES = 32;
const MAX_ARGUMENTS = 16;

/** The written name of the entry that ends the attributes of a declaration that has more than `MAX_ATTRIBUTES`: the attributes past the cap were not read, so they are unknown, never absent. */
export const UNREAD_ATTRIBUTE = "\u0000unread";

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
  /** The offset of the attribute in the file (the `use` declarations before it bind its name). */
  readonly at: number;
  readonly args: readonly AttributeArg[];
  /** True when the attribute has more arguments than are read (`MAX_ARGUMENTS`): an argument that is not among `args` may still be written. */
  readonly argsCut?: true;
}

function readArguments(cursor: TreeCursorLike): { readonly args: AttributeArg[]; readonly cut: boolean } {
  const args: AttributeArg[] = [];
  let cut = false;
  eachChild(cursor, (argument) => {
    if (argument.nodeType !== "argument") return;
    if (args.length >= MAX_ARGUMENTS) {
      cut = true;
      return false;
    }
    const read: { label?: string; value?: TreeNodeLike } = {};
    eachChild(argument, (part) => {
      if (!part.nodeIsNamed || isExtraType(part.nodeType)) return;
      if (part.currentFieldName === "name") read.label = part.nodeText;
      else read.value ??= part.currentNode;
    });
    if (read.value !== undefined) args.push({ label: read.label, value: read.value });
  });
  return { args, cut };
}

function readAttribute(cursor: TreeCursorLike): AttributeInfo {
  const node = cursor.currentNode;
  const read: { written: string; args: AttributeArg[]; cut: boolean } = { written: "", args: [], cut: false };
  eachChild(cursor, (part) => {
    const type = part.nodeType;
    if (read.written === "" && (type === "name" || type === "qualified_name")) read.written = nameOf(part.currentNode);
    else if (part.currentFieldName === "parameters") {
      const arguments_ = readArguments(part);
      read.args = arguments_.args;
      read.cut = arguments_.cut;
    }
  });
  return { written: read.written, line: node.startPosition.row + 1, endLine: node.endPosition.row + 1, at: node.startIndex, args: read.args, ...(read.cut ? { argsCut: true as const } : {}) };
}

/** True when the attributes of a declaration end with the entry of an unread part. */
export function hasUnreadAttributes(attributes: readonly AttributeInfo[]): boolean {
  return attributes.some((attribute) => attribute.written === UNREAD_ATTRIBUTE);
}

/** The attributes of the declaration the cursor is on (empty when it has none); a declaration with more than the cap ends with an entry named `UNREAD_ATTRIBUTE`. */
export function readAttributes(cursor: TreeCursorLike): AttributeInfo[] {
  const found: AttributeInfo[] = [];
  let overflow = false;
  eachChild(cursor, (child) => {
    if (child.currentFieldName !== "attributes") return;
    eachChild(child, (group) => {
      eachChild(group, (attribute) => {
        if (attribute.nodeType !== "attribute") return;
        if (found.length >= MAX_ATTRIBUTES) {
          // An attribute past the cap is not read, so it is not absent: the file has an unknown part (see `markUnreadable`).
          overflow = true;
          scanLedger.unreadScans += 1;
          return false;
        }
        found.push(readAttribute(attribute));
      });
      return !overflow;
    });
    return false;
  });
  if (overflow) found.push({ written: UNREAD_ATTRIBUTE, line: 0, endLine: 0, at: 0, args: [] });
  return found;
}

/** What a class-like name written in this file stands for. */
export interface ResolvedName {
  /** The fully qualified name (without leading backslash) when the file's imports decide it. */
  readonly qualified: string;
  /** True when the name is absolute or an import of this file names it. */
  readonly proven: boolean;
}

/**
 * Resolves a name written in this file through its `use` imports and its namespace (PHP manual, Namespaces, Name resolution rules). The first segment of a name is looked up
 * among the imports without regard to case (class names and aliases are not case-sensitive); an import wins over a class of the namespace that has the same name.
 */
export function resolveWritten(state: PhpState, written: string): ResolvedName {
  if (written.startsWith("\\")) return { qualified: written.slice(1), proven: true };
  const head = written.split("\\", 1)[0] ?? written;
  const imported = state.uses.get(asciiLower(head));
  if (imported !== undefined) return { qualified: `${imported}${written.slice(head.length)}`, proven: true };
  return { qualified: state.namespace === "" ? written : `${state.namespace}\\${written}`, proven: false };
}

/** True when `name` is one of `expected` (class names are compared without regard to ASCII case, as PHP does). */
export function isOneOf(name: string, expected: readonly string[]): boolean {
  const folded = asciiLower(name);
  return expected.some((candidate) => asciiLower(candidate) === folded);
}

/** What `identify` accepts besides a proven name. */
export interface IdentifyOptions {
  /** True when the framework registers a global alias for the class (the Laravel `Route` alias): an unqualified name of a file without a namespace may then be the class. */
  readonly globalAlias?: boolean;
}

/**
 * How well `written` is known to be the class `expected`: `verified` when the name resolves to it by the rules of PHP, `heuristic` when only an alias or an import the reader could not
 * read may make it so, `undefined` when it is something else. The manual (Namespaces, Name resolution rules) resolves a written name like this:
 * - a name with a leading backslash is absolute, and an import of its first segment replaces that segment (`resolveWritten`, `proven`);
 * - any other name is prefixed with the namespace of the file, so a qualified name written in a namespaced file is `Namespace\written`, never `written`: it is the expected class only
 *   when the namespace itself supplies the prefix, and in a file without a namespace `Namespace` is empty, so the written name is the answer;
 * - an unqualified name that no import binds is `Namespace\name`, a class that is not the expected one (`#[Route]` and `#[Test]` without an import are no attributes of the frameworks).
 *   The two exceptions are a file with a `use` the reader could not read, which may bind the name, and a global alias (`options.globalAlias`) in a file without a namespace.
 */
export function identify(
  state: PhpState,
  written: string,
  expected: readonly string[],
  options: IdentifyOptions = {},
): "verified" | "heuristic" | undefined {
  const resolved = resolveWritten(state, written);
  if (resolved.proven || written.includes("\\")) return isOneOf(resolved.qualified, expected) ? "verified" : undefined;
  if (isOneOf(resolved.qualified, expected)) return "verified";
  const simple = asciiLower(lastSegment(written));
  if (!expected.some((name) => asciiLower(lastSegment(name)) === simple)) return undefined;
  return state.unreadableImport || (options.globalAlias === true && state.namespace === "") ? "heuristic" : undefined;
}
