/**
 * The reader of the include map: what each file says about the files it loads (`noteInclude`) and the constants it defines (`noteConstants`), and the step of `finish` that marks the
 * declarations of the files that are loaded conditionally (`finishIncludedFiles`). The map itself, one request wide, is in `include-map.ts`.
 *
 * The rule, from the PHP manual (`include` and `require`, `include_path`, `define`, `const`) and php-src 8.3 (`Zend/zend_compile.c` `zend_compile_class_decl` and `zend_begin_func_decl`,
 * `Zend/zend_inheritance.c` `zend_do_link_class`, `main/fopen_wrappers.c` `php_resolve_path`, `Zend/zend_stream.c` and `Zend/zend_execute.c` `zend_include_or_eval`):
 * - The code of a file runs only when an include statement that names it runs, and a class or a function is declared when that code runs. A name that is already in use is a fatal error, so
 *   a guard (`if ( ! class_exists( 'X' ) )`, `if ( ! defined( 'X' ) )`, a `return`, a function a hook calls) is the only way another copy of the file's declarations is the one a name binds.
 * - A request holds more than one program. The entry points are the files that no include site may load (the main file of a plugin, `uninstall.php`, a command file, a page); PHP runs each of
 *   them alone. A file is sure only when every entry point that may reach it reaches it through sites that always run, in files that are sure in that program. A file that an entry point reaches
 *   through a site that may not run is conditional, whatever another entry point does (the second copy is a fatal error only inside one program). A file that a site names and no entry point
 *   reaches (a cycle) is conditional. A file with no site naming it is an entry point.
 * - The files of a `tests` or `test` directory run in a program of their own, which PHPUnit starts (its bootstrap includes the application's files, often from a function a hook calls). Their
 *   include sites and constants are not read, so a test bootstrap neither takes the main file of a plugin out of the entry points nor makes a file sure. Test code that calls into the
 *   application reads the flags of the application's files. The `bootstrap` attribute of a `phpunit.xml` is not read: the worker is given the PHP files only.
 * - A path that starts at a place PHP knows (`__DIR__`, `__FILE__`, `dirname( __FILE__ )`, `plugin_dir_path( __FILE__ )`) names one file. Any other path names the files that end like its literal
 *   end: a path that does not start with `/`, `./` or `../` is looked up in `include_path` (the working directory by default) and then in the directory of the calling script, and `./` and
 *   `../` are relative to the working directory (`php_resolve_path`), so the file may be any file whose path ends with it at a segment boundary. Such a site may only cap, never make a file
 *   sure, and only when it may not run: its place is conditional, or its file is not sure, or a constant it uses is not resolved (a site that always runs in a sure file names nothing: a
 *   dynamic include is how most plugins load their classes). A path that names no file of the request exactly falls back to its literal end the same way. The sure set and these caps depend on
 *   each other, so they are computed again until the set stops growing, `MAX_ROUNDS` times at most; past that every file is conditional and the request says so.
 * - A constant (`define( 'X', ... )`, a top-level `const X = ...;`) holds the value of the statement that ran first (`define()` of a name in use is a warning and keeps the old value). It is
 *   resolved when the request defines it once, outside any condition, in a file that is not conditional, with a value the reader knows (`__DIR__ . '/'`, `dirname( __FILE__ ) . '/'`,
 *   `plugin_dir_path( __FILE__ )`, another resolved constant and a literal), and when in the same file the definition comes before the use. A constant that the request defines and that is not
 *   resolved makes every site that uses it a conditional site with its literal end, wherever the site is. A constant that the request does not define (`ABSPATH`) is left as it was: the site keeps
 *   its own place. Limit: a constant that is also defined outside the request, before the request's statement runs, keeps the other value; the request cannot show it.
 * - An include on the right of `??=` is conditional (only that compound assignment short-circuits); the other operators of an assignment always evaluate the include.
 * When a file has more include sites than `MAX_INCLUDES`, the ones past it are not read, so any file may be loaded by them and no file is known to be an entry point: every file is read as loaded
 * conditionally, and the file says so in a warning.
 */
import type { OutlineFile, SymbolDecl, TreeNodeLike } from "../types.js";
import { conditionalFiles, hasNoMap } from "./include-map.js";
import { definedConstants, includeShape } from "./imports.js";
import { phpFacts, withoutFacts, type IncludeSite } from "./route-facts.js";
import { mayHaveReturned, warn, type PhpState } from "./state.js";

/** Most include sites one file keeps; a file that has more is not a file that loads a library, and the rest is not read. */
export const MAX_INCLUDES = 2048;

/** Most constants one file keeps; the ones past it are not read, so no constant of the request is resolved. */
export const MAX_CONSTANTS = 1024;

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
    // `$a ??= require 'x.php';` evaluates its right operand only when `$a` is null: the one compound assignment that short-circuits (PHP manual, Operators, Assignment).
    if (!UNCONDITIONAL_PARENTS.has(type) || (type === "augmented_assignment_expression" && state.coalesceAt[at] === true)) return true;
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
    ...(shape.uses === undefined ? {} : { uses: shape.uses }),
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
    state.constants.push({ name: constant.name, value: constant.value, ...(constant.via === undefined ? {} : { via: constant.via }), conditional, line: node.startPosition.row + 1 });
  }
}

/** The warning of the request when the map of which file loads which could not be settled (too many rounds, too many steps, or an include site that was not read). */
const MAP_CUT_WARNING = "the include map of this request could not be settled within its bounds, so every file of the request is read as loaded conditionally";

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
  if (hasNoMap(facts)) return outlines;
  const map = conditionalFiles(outlines, facts);
  return outlines.map((outline, at) => {
    const marked = map.conditional.has(at) && outline.symbols.length > 0 ? { ...outline, symbols: outline.symbols.map(markedConditional) } : outline;
    const warned = map.cut && at === 0 ? { ...marked, warnings: [...marked.warnings, MAP_CUT_WARNING] } : marked;
    return withoutFacts(warned, ["includes", "includesCut", "constants", "constantsCut"]);
  });
}

export type { IncludeSite };
