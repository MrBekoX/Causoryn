/**
 * Cyclomatic complexity of Kotlin bodies: `1 + decision points`, counted during the single walk that
 * extracts the other facts. A decision point is an `if` (an `else if` is a nested `if`), each `when`
 * entry that has a condition (the `else` entry has none), `for`, `while`, `do..while`, `catch`, and
 * each `&&` and `||`. The Elvis operator, `?.`, `!!`, `else`, `finally` and `try` do not count. A
 * lambda counts for the enclosing function: it is not a body of its own.
 */
import type { DecisionTable } from "../common/complexity.js";
import type { TreeCursorLike } from "../types.js";

function isShortCircuit(cursor?: TreeCursorLike): number {
  const operator = cursor?.currentNode.childForFieldName("operator")?.type;
  return operator === "&&" || operator === "||" ? 1 : 0;
}

/** A `when_entry` counts when it has a condition; the `else` entry has none. */
function hasCondition(cursor?: TreeCursorLike): number {
  return cursor?.currentNode.childForFieldName("condition") === null ? 0 : 1;
}

/** Decision points by node type. */
export const KOTLIN_DECISIONS: DecisionTable = {
  if_expression: 1,
  when_entry: hasCondition,
  for_statement: 1,
  while_statement: 1,
  do_while_statement: 1,
  catch_block: 1,
  binary_expression: isShortCircuit,
};
