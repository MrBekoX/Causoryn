/**
 * Decision points of PHP for the cyclomatic count: `if`, `elseif` (an `else if` is an `if` inside an
 * `else`), the conditional operator in both forms, the loops, each `case` except `default`, each
 * `match` arm except `default`, `catch`, and the short-circuit operators `&&`, `||`, `and`, `or`.
 * Not counted: `else`, `finally`, `??`, `?->`, `xor` (it does not short-circuit).
 *
 * Closures, arrow functions and anonymous classes have no node of their own, so their decision
 * points belong to the enclosing function or method. A named function declared inside a body has
 * its own count.
 */
import type { DecisionTable } from "../common/complexity.js";

const SHORT_CIRCUIT_OPERATORS: ReadonlySet<string> = new Set(["&&", "||", "and", "or"]);

export const PHP_DECISIONS: DecisionTable = {
  if_statement: 1,
  else_if_clause: 1,
  conditional_expression: 1,
  for_statement: 1,
  foreach_statement: 1,
  while_statement: 1,
  do_statement: 1,
  case_statement: 1,
  match_conditional_expression: 1,
  catch_clause: 1,
  binary_expression: (cursor) => {
    const operator = cursor?.currentNode.childForFieldName("operator");
    return operator !== null && operator !== undefined && SHORT_CIRCUIT_OPERATORS.has(operator.type) ? 1 : 0;
  },
};
