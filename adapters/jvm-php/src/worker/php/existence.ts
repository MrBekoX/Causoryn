/**
 * Names that the request itself checks for existence: `class_exists('X')`, `interface_exists`, `trait_exists`, `enum_exists` and `function_exists`. A file that asks whether a name exists says
 * that the name may be declared by code outside the request (another plugin, a vendor copy, the framework), or not at all, and says how to get one declaration when it is missing:
 * `if (! class_exists('X')) { require __DIR__ . '/X.php'; }`, a `return` guard, a polyfill. The declaration of the request is then not proven to be the one a call binds: when another
 * declaration of the name is loaded first, the guarded `require` is skipped and the other body runs (php 8.3: a top-level class whose name is in use is declared by an opcode at its place,
 * and a top-level function whose name is in use is a fatal error only when its file is compiled, which a skipped `require` never does). A class-like or a function of the request that a file
 * of the request checks is `SymbolDecl.conditional`, and so is every call into it (`finishCheckedNames`); the files that such a guard loads are marked by the include map (`includes.ts`).
 * A file that checks more names than `MAX_CHECKED` keeps the first ones and warns: the rest are unknown, so every class-like and function of the request is conditional.
 * Read: a string literal (`'Acme\X'`, leading backslash allowed) or `X::class` resolved by the rules of PHP, as the first argument or the named one. Any other argument is not read.
 */
import { boundedQualifiedName } from "../names.js";
import { codeChild, codeChildCount } from "../extras.js";
import type { OutlineFile, TreeNodeLike } from "../types.js";
import { classConstant } from "./route-args.js";
import { phpFacts, withoutFacts } from "./route-facts.js";
import { warn, type PhpState } from "./state.js";
import { asciiLower, literalString } from "./syntax.js";

/** The functions that ask whether a name exists, with the kind of name and the label of their first parameter. */
const CHECKS: ReadonlyMap<string, { readonly kind: "c" | "f"; readonly label: string }> = new Map([
  ["class_exists", { kind: "c", label: "class" }],
  ["interface_exists", { kind: "c", label: "interface" }],
  ["trait_exists", { kind: "c", label: "trait" }],
  ["enum_exists", { kind: "c", label: "enum" }],
  ["function_exists", { kind: "f", label: "function" }],
]);

/** Most checked names a file keeps; a file that checks more is rare. The names past the cap are not read, so any class-like or function of the request may be one of them (see `finishCheckedNames`). */
export const MAX_CHECKED = 1024;

/** The key of a checked name: its kind, a colon, and the lower-cased name (PHP folds the case of class and function names). */
function keyOf(kind: "c" | "f", name: string): string {
  return `${kind}:${asciiLower(boundedQualifiedName(name.replace(/^\\/u, "")))}`;
}

/** The argument value that names the checked type or function: the first argument, or the one written with the label of the parameter. */
function checkedArgument(call: TreeNodeLike, label: string): TreeNodeLike | undefined {
  const list = call.childForFieldName("arguments");
  if (list === null) return undefined;
  const count = Math.min(codeChildCount(list), 8);
  for (let at = 0; at < count; at += 1) {
    const item = codeChild(list, at);
    if (item === null || item.type !== "argument") continue;
    const written = item.childForFieldName("name");
    if (written === null) return at === 0 ? (codeChild(item, 0) ?? undefined) : undefined;
    if (written.text.toLowerCase() === label) return codeChild(item, 1) ?? undefined;
  }
  return undefined;
}

/** Keeps the key of a checked name; past the cap the name is dropped, and the file says so (`checkedCut`). */
function keep(state: PhpState, key: string): void {
  if (state.checked.has(key)) return;
  if (state.checked.size < MAX_CHECKED) {
    state.checked.add(key);
    return;
  }
  if (!state.checkedCut) {
    state.checkedCut = true;
    warn(state, `more than ${String(MAX_CHECKED)} names are checked for existence in this file; the rest were not read, so every class-like and function of the request is read as conditional`);
  }
}

/** Called for a function call: remembers the name that `class_exists('X')` and its kin ask about, when the argument is a literal or `X::class`. */
export function noteExistenceCheck(state: PhpState, call: TreeNodeLike): void {
  const callee = call.childForFieldName("function");
  if (callee === null || (callee.type !== "name" && callee.type !== "qualified_name")) return;
  const check = CHECKS.get(asciiLower(callee.text.replace(/^\\/u, "")));
  // `Acme\class_exists` is a function of the namespace, not the built-in one.
  if (check === undefined || (callee.type === "qualified_name" && !callee.text.startsWith("\\"))) return;
  const value = checkedArgument(call, check.label);
  if (value === undefined) return;
  const literal = literalString(value);
  if (literal !== undefined) {
    if (literal !== "") keep(state, keyOf(check.kind, literal));
    return;
  }
  if (check.kind !== "c") return;
  const named = classConstant(state, value);
  if (named === undefined) return;
  keep(state, keyOf("c", named));
}

/**
 * The step of `finish` that joins the checks of the files: a class-like or a function of the request whose name some file checks is made `conditional`, and the facts the reader
 * kept for it are removed from the outlines (the route step reads the others). A file that checked more names than it keeps makes every class-like and function of the request
 * `conditional`: a name that was dropped may be any of them. The same array when no file checks a name.
 */
export function finishCheckedNames(outlines: OutlineFile[]): OutlineFile[] {
  const checked = new Set<string>();
  let cut = false;
  for (const outline of outlines) {
    const facts = phpFacts(outline.routeLoads);
    cut ||= facts?.checkedCut === true;
    for (const key of facts?.checkedNames ?? []) checked.add(key);
  }
  if (checked.size === 0 && !cut) return outlines;
  return outlines.map((outline) => {
    const symbols = outline.symbols.map((symbol) => {
      if (symbol.conditional === true) return symbol;
      const kind = symbol.kind === "Class" || symbol.kind === "Interface" ? "c" : symbol.kind === "Function" ? "f" : undefined;
      return kind !== undefined && (cut || checked.has(`${kind}:${asciiLower(symbol.qualifiedName)}`)) ? { ...symbol, conditional: true as const } : symbol;
    });
    return withoutFacts(symbols.some((symbol, at) => symbol !== outline.symbols[at]) ? { ...outline, symbols } : outline, ["checkedNames", "checkedCut"]);
  });
}
