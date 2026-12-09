/**
 * The map of which file loads which. The code of a file runs only when an `include` or `require` statement that names it runs (PHP manual, `include` and `require`), and a file that is never
 * included is never compiled (php-src 8.3 `Zend/zend_compile.c`, `zend_compile_class_decl`: a class is declared by compiling or running its file). So a guard that decides whether an include
 * runs (`if (! class_exists('X')) { require __DIR__ . '/x.php'; }`, `if (! defined('PLUGIN_LOADED')) { ... }`, a `return` before it, a function that a hook calls) decides every class-like and
 * every function that the included file declares, not only the name the guard asks about: when the guard says no, another copy of the file (another plugin, a vendor copy) is the one whose
 * declarations are bound, and the call goes there.
 *
 * Each file records its include sites with the place of each (`noteInclude`): conditional or not. The step that runs after every file is read (`finishIncludedFiles`) resolves them to files of the
 * request, the same way the IMPORTS edge does (`includeTarget`), and decides:
 * - a file that no include site of the request resolves to is an entry point, or is loaded by an autoloader: it keeps the rule it had (nothing makes it conditional);
 * - a file that has include sites is loaded conditionally unless an unconditional site of a file that is not itself loaded conditionally names it, so a file included both conditionally and
 *   unconditionally is not, a file that only conditional sites name is, and so is a file that only an unconditional site of such a file names (the chain is followed);
 * - every class-like and function that a file loaded conditionally declares is `SymbolDecl.conditional`;
 * - an include whose path is not read at all (`require $path`, `ABSPATH . 'x.php'`) loads some file of the request or none: it makes no file conditional and no file sure. Capping every file for it
 *   would cap nearly every project (a dynamic include is the usual way a plugin loads its classes), and the oracle shows no way to tell which file it loads. This is an `unsupportedConstructs`
 *   entry, and so is a file whose walk was cut. Two rules read more of such a path:
 *   1. A constant that the request defines is read like the literal it holds. `define( 'X', plugin_dir_path( __FILE__ ) )`, `define( 'X', __DIR__ . '/' )`, `define( 'X', dirname( __FILE__ ) . '/' )`
 *      and a top-level `const X = __DIR__ . '/';` give `X . 'lib/a.php'` the path of the file. The constant must have exactly one definition in the request, outside any condition, with a value the
 *      map reads, and in the same file the definition must come before the include. A constant that is defined twice (an `if` and its `else`), under a condition, in a namespace (a namespaced constant
 *      is another name), or with a value that is not read, is not resolved, and neither is any constant when a file defines more constants than it keeps.
 *   2. The literal end of a path whose beginning is not read (`$base . 'lib/a.php'`, `"{$dir}/lib/a.php"`, a constant that rule 1 did not resolve) names a file but not its directory. Such a site
 *      can only cap, never make a file sure: when it is conditional, every file of the request whose path is that end, or ends with it after a `/`, is not an entry point, so it is conditional unless
 *      an unconditional site that names it exactly (rule 1 or a literal path) is reached from a sure file. The end must name a file (a name before the extension: `.php` alone, a trailing `/`, or a
 *      path with `..` inside caps nothing). A site that is not conditional caps nothing and does not take its file out of the entry points, so the usual plugin that loads its classes with a dynamic
 *      path stays as it was. The limit: a file that one unconditional site of this kind loads and a conditional site of the same kind also names is capped (cautious: the unconditional site is not read,
 *      so the conditional one may be the only include that reaches it).
 * When a file has more include sites than the cap, the ones past it are not read, so any file of the request may be loaded by them and no file is known to be an entry point: every file is then
 * read as loaded conditionally, and the file says so in a warning.
 */
import type { OutlineFile, SymbolDecl, TreeNodeLike } from "../types.js";
import { definedConstants, includePathOf, includeShape } from "./imports.js";
import { phpFacts, withoutFacts, type ConstantDefinition, type IncludeSite, type PhpRouteFacts } from "./route-facts.js";
import { mayHaveReturned, warn, type PhpState } from "./state.js";

/** Most include sites one file keeps; a file that has more is not a file that loads a library, and the rest is not read. */
export const MAX_INCLUDES = 2048;

/** Most constants one file keeps; the ones past it are not read, so no constant of the request is resolved. */
export const MAX_CONSTANTS = 1024;

/** Most steps the files that the literal ends of the include paths match may cost; past it, no file is known to be sure. */
const MAX_TAIL_STEPS = 1_000_000;

/**
 * The ancestors of an include that do not make it depend on anything: the include is evaluated whenever the statement around it is. An operand of a binary or a conditional expression, a branch
 * of `match`, a body of an `if`, a loop, a `try`, a function or a closure is not in this list: the include there runs only if the rest of that code does.
 */
const UNCONDITIONAL_PARENTS: ReadonlySet<string> = new Set([
  "expression_statement",
  "error_suppression_expression",
  "assignment_expression",
  "augmented_assignment_expression",
  "parenthesized_expression",
  "return_statement",
  "echo_statement",
  "argument",
  "arguments",
  "function_call_expression",
  "member_call_expression",
  "scoped_call_expression",
  "object_creation_expression",
  "array_creation_expression",
  "array_element_initializer",
  "unary_op_expression",
  "cast_expression",
  "sequence_expression",
  "namespace_definition",
  "declare_statement",
]);

/** True when the include that the walk entered at `depth` runs only if other code does (see `IncludeSite.conditional`). */
function isConditionalInclude(state: PhpState, depth: number): boolean {
  if (mayHaveReturned(state)) return true;
  for (let at = depth - 1; at >= 0; at -= 1) {
    const type = state.kinds[at] ?? "";
    if (type === "program") return false;
    // The braces of a `namespace X { ... }` block are no condition.
    if (type === "compound_statement" && state.kinds[at - 1] === "namespace_definition") continue;
    if (!UNCONDITIONAL_PARENTS.has(type)) return true;
  }
  return false;
}

/** Called for `require`, `include` and their `_once` forms: keeps the file the statement names and whether it runs only under a condition. */
export function noteInclude(state: PhpState, node: TreeNodeLike, depth: number): void {
  if (state.includes.length >= MAX_INCLUDES) {
    if (!state.includesCut) {
      state.includesCut = true;
      warn(state, `more than ${String(MAX_INCLUDES)} include statements in this file; the rest were not read, so any file of the request may be loaded by them, and every file of the request is read as loaded conditionally`);
    }
    return;
  }
  const shape = includeShape(state, node);
  state.includes.push({
    target: shape.target,
    line: node.startPosition.row + 1,
    conditional: isConditionalInclude(state, depth),
    ...(shape.constant === undefined ? {} : { constant: shape.constant }),
    ...(shape.tail === undefined ? {} : { tail: shape.tail }),
  });
}

/** Called for a `define()` call and a `const` statement: keeps the constants it defines, and whether the statement runs only under a condition. A `const` of a class is no constant of the file. */
export function noteConstants(state: PhpState, node: TreeNodeLike, depth: number): void {
  if (node.type === "const_declaration" && state.kinds.slice(0, depth).some((type) => type === "declaration_list" || type === "enum_declaration_list")) return;
  const defined = definedConstants(state, node);
  if (defined.length === 0) return;
  const conditional = isConditionalInclude(state, depth);
  for (const constant of defined) {
    if (state.constants.length >= MAX_CONSTANTS) {
      if (!state.constantsCut) {
        state.constantsCut = true;
        warn(state, `more than ${String(MAX_CONSTANTS)} constants are defined in this file; the rest were not read, so no constant of the request is used to read an include path`);
      }
      return;
    }
    state.constants.push({ name: constant.name, value: constant.value, conditional, line: node.startPosition.row + 1 });
  }
}

/** The path that the literal end of an include expression asks for, without a leading `./`, `../` or `/`; `undefined` when it names no file (an end that is only an extension or a separator, or a path with a `..` inside). */
function tailPath(tail: string): string | undefined {
  if (tail.includes("\\")) return undefined;
  const parts = tail.split("/");
  while (parts.length > 0 && (parts[0] === "" || parts[0] === "." || parts[0] === "..")) parts.shift();
  if (parts.length === 0 || parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  const name = parts[parts.length - 1] as string;
  return name.replace(/\.[^.]*$/u, "") === "" ? undefined : parts.join("/");
}

/** The value of a constant that the request defines exactly once, without a condition, as a path the map reads; `undefined` otherwise. */
function constantValueOf(definitions: ReadonlyMap<string, readonly { readonly file: number; readonly definition: ConstantDefinition }[]>, name: string, file: number, line: number): string | undefined {
  const found = definitions.get(name);
  if (found === undefined || found.length !== 1) return undefined;
  const { file: at, definition } = found[0] as { readonly file: number; readonly definition: ConstantDefinition };
  if (definition.conditional || definition.value === undefined) return undefined;
  // Within one file the constant is defined by the statement that comes before the include; across files the order is not known, and the single definition is taken.
  return at === file && definition.line > line ? undefined : definition.value;
}

/**
 * The files of the request that are loaded conditionally, by the index of the outline. A file is surely loaded when it has no include site in the request (an entry point, or one an autoloader loads:
 * the rule it had) or when an unconditional include of a file that is surely loaded names it; every other file that has a site is loaded conditionally. A file that sites of its own enter (a cycle)
 * and that no sure file enters is therefore conditional too. Time and memory: one pass over the include sites, plus the files that the literal ends of the conditional sites match.
 */
export function conditionalFiles(outlines: readonly OutlineFile[], facts: readonly (PhpRouteFacts | undefined)[]): ReadonlySet<number> {
  const indexOf = new Map(outlines.map((outline, at) => [outline.path, at] as const));
  const entered: number[] = outlines.map(() => 0);
  const leaving: number[][] = outlines.map(() => []);
  let cut = false;
  // The constants of the request, by name, with the files that define them.
  const definitions = new Map<string, { readonly file: number; readonly definition: ConstantDefinition }[]>();
  facts.forEach((entry, file) => {
    cut ||= entry?.includesCut === true;
    for (const definition of entry?.constants ?? []) definitions.set(definition.name, [...(definitions.get(definition.name) ?? []), { file, definition }]);
  });
  const constantsKnown = !facts.some((entry) => entry?.constantsCut === true);
  // The files that a conditional site names by the literal end of its path only (`tailPath`): never sure on their own account, so never an entry point.
  const named = new Set<number>();
  const byName = new Map<string, number[]>();
  const tails = new Set<string>();
  let steps = 0;
  const nameByTail = (tail: string): void => {
    const wanted = tailPath(tail);
    if (wanted === undefined || tails.has(wanted)) return;
    tails.add(wanted);
    if (byName.size === 0) {
      outlines.forEach((outline, at) => {
        const name = outline.path.slice(outline.path.lastIndexOf("/") + 1);
        byName.set(name, [...(byName.get(name) ?? []), at]);
      });
    }
    const candidates = byName.get(wanted.slice(wanted.lastIndexOf("/") + 1)) ?? [];
    steps += candidates.length + 1;
    if (steps > MAX_TAIL_STEPS) {
      cut = true;
      return;
    }
    for (const at of candidates) {
      const file = (outlines[at] as OutlineFile).path;
      if (file === wanted || file.endsWith(`/${wanted}`)) named.add(at);
    }
  };
  facts.forEach((entry, from) => {
    for (const site of entry?.includes ?? []) {
      let target = site.target;
      if (target === undefined && site.constant !== undefined && constantsKnown) {
        const value = constantValueOf(definitions, site.constant.name, from, site.line);
        target = value === undefined ? undefined : includePathOf(value + site.constant.tail);
      }
      if (target === undefined) {
        // The path is not known, but its end may be: a conditional include that names a file by its end may be the only include of it, so the file is not an entry point. An include that runs
        // whenever its file does caps nothing: it does not say that the file it names is loaded, and it does not stop another site from making it sure.
        if (site.conditional && site.tail !== undefined) nameByTail(site.tail);
        continue;
      }
      const to = indexOf.get(target);
      if (to === undefined || to === from) continue;
      entered[to] = (entered[to] as number) + 1;
      if (!site.conditional) (leaving[from] as number[]).push(to);
    }
  });
  // Sites that were not read may enter any file, so no file is known to be an entry point: only the files that a sure file enters unconditionally are sure, and there is none to start from.
  const sure = new Set<number>();
  const queue: number[] = [];
  if (!cut) {
    outlines.forEach((_outline, file) => {
      if (entered[file] === 0 && !named.has(file)) {
        sure.add(file);
        queue.push(file);
      }
    });
  }
  for (let at = 0; at < queue.length; at += 1) {
    for (const to of leaving[queue[at] as number] as number[]) {
      if (sure.has(to)) continue;
      sure.add(to);
      queue.push(to);
    }
  }
  return new Set(outlines.flatMap((_outline, file) => (sure.has(file) ? [] : [file])));
}

/** The symbol made conditional, when its kind is one that a call binds by name. */
function markedConditional(symbol: SymbolDecl): SymbolDecl {
  return symbol.conditional === true || (symbol.kind !== "Class" && symbol.kind !== "Interface" && symbol.kind !== "Function") ? symbol : { ...symbol, conditional: true as const };
}

/**
 * The step of `finish` that reads the include map: every class-like and function of a file that is loaded conditionally is made `conditional` (see `SymbolDecl.conditional`), and the include
 * facts are removed from the outlines. The same array when no file holds an include.
 */
export function finishIncludedFiles(outlines: OutlineFile[]): OutlineFile[] {
  const facts = outlines.map((outline) => phpFacts(outline.routeLoads));
  if (facts.every((entry) => entry?.includes === undefined && entry?.constants === undefined)) return outlines;
  const loaded = conditionalFiles(outlines, facts);
  return outlines.map((outline, at) => {
    const marked = loaded.has(at) && outline.symbols.length > 0 ? { ...outline, symbols: outline.symbols.map(markedConditional) } : outline;
    return withoutFacts(marked, ["includes", "includesCut", "constants", "constantsCut"]);
  });
}

export type { IncludeSite };
