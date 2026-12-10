/**
 * Where the code of a function body, a method or a file may leave early: a `return`, a `throw` (a statement or an expression), an `exit` or `die`, a `goto`. A statement that follows one of
 * them in the same body runs only if that one was not taken, and the one that is not at the top of the body (`if (...) { return; }`) may be taken or not. The reader does not decide which,
 * so a route, or the load of a routes file, that follows such a point may not be registered: it is read as a statement under a condition (`route-context.ts`).
 * The walk is in document order, so "follows" is "was read before"; a `return` of a closure or a function of its own leaves that closure only (`PhpState.exits` has a frame for each).
 * Two things are kept apart: a `return`, a `throw` and a `goto` leave the file and the code that included it goes on (`PhpState.returns`: a class that follows one may not be declared, and the
 * declaration of another file may take its place, see `enterType`); `exit` and `die` end the process, so nothing runs after a taken one.
 */
import type { TreeCursorLike, TreeNodeLike } from "../types.js";
import { noteLeave, type PhpState } from "./state.js";

/** The node types that leave the code they are in without ending the process: the includer of a file goes on after them (`exit_statement` ends it, see `noteLeavingNode`). */
const RETURNING: ReadonlySet<string> = new Set(["return_statement", "throw_expression", "goto_statement"]);

/** True for the name of a language construct that ends the script: `die` and `exit` are written like a call or like a constant (`die;`). */
function endsScript(name: string): boolean {
  const lower = name.replace(/^\\/u, "").toLowerCase();
  return lower === "die" || lower === "exit";
}

/** Called for every node the walk enters (by its type only): remembers that the body it is in may leave. */
export function noteLeavingNode(state: PhpState, type: string): void {
  if (RETURNING.has(type)) noteLeave(state, "return");
  else if (type === "exit_statement") noteLeave(state, "exit");
}

/** Called for a call: `die('x')` is a call in the grammar. */
export function noteExitCall(state: PhpState, call: TreeNodeLike): void {
  const callee = call.childForFieldName("function");
  if (callee !== null && (callee.type === "name" || callee.type === "qualified_name") && endsScript(callee.text)) noteLeave(state, "exit");
}

/**
 * The nodes whose child `die` or `exit`, written without parentheses, is an expression: a statement (`die;`), an operand (`defined('X') or exit;`, `$ok ?: die`, `$a && exit`), a branch
 * (`fn () => exit`, `default => die`) or an argument. The name of a member, of a scoped call or of a constant (`$o->exit`, `Foo::exit()`) is a child of another node and is no exit.
 */
const EXIT_OPERAND_PARENTS: ReadonlySet<string> = new Set([
  "expression_statement",
  "binary_expression",
  "conditional_expression",
  "parenthesized_expression",
  "assignment_expression",
  "augmented_assignment_expression",
  "unary_op_expression",
  "argument",
  "array_element_initializer",
  "arrow_function",
  "match_default_expression",
  "match_conditional_expression",
]);

/**
 * Called for a name that is an expression of its own (`die;`, `x or exit;`: `die` and `exit` are written like a constant). The name of a named argument (`make_app(exit: false)`, PHP 8.0
 * accepts any identifier, a reserved word too) is the `name` field of its `argument`: it is a label, and the call does not end the script. Only the value of an argument can be an exit.
 */
export function noteBareExit(state: PhpState, cursor: TreeCursorLike, depth: number): void {
  const parent = state.kinds[depth - 1];
  if (parent === undefined || !EXIT_OPERAND_PARENTS.has(parent) || !endsScript(cursor.nodeText)) return;
  if (parent === "argument" && cursor.currentFieldName === "name") return;
  noteLeave(state, "exit");
}
