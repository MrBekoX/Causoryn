/**
 * Cyclomatic complexity of Java bodies: `1 + decision points`, counted during the single walk that
 * extracts the other facts. A decision point is an `if` (an `else if` is a nested `if`), `?:`, `for`
 * (also the enhanced form), `while`, `do`, a `case` label that is not `default`, a switch `guard`, a
 * `catch`, and each `&&` and `||`. `else`, `finally`, `try`, `break` and `default` do not count. A
 * lambda or an anonymous class body counts for the enclosing method: it is not a body of its own.
 */
import type { DecisionTable } from "../common/complexity.js";
import type { TreeCursorLike } from "../types.js";

function isShortCircuit(cursor?: TreeCursorLike): number {
  const operator = cursor?.currentNode.childForFieldName("operator")?.type;
  return operator === "&&" || operator === "||" ? 1 : 0;
}

/**
 * A `switch_label` counts when it is a `case` label. `default:` is an anonymous `default` token, and
 * `case null, default` carries an identifier named `default`; neither counts.
 */
function isCaseArm(cursor?: TreeCursorLike): number {
  if (cursor === undefined || !cursor.gotoFirstChild()) return 1;
  let arm = 1;
  try {
    do {
      const type = cursor.nodeType;
      if (type === "default" || (type === "identifier" && cursor.nodeText === "default")) {
        arm = 0;
        break;
      }
    } while (cursor.gotoNextSibling());
  } finally {
    cursor.gotoParent();
  }
  return arm;
}

/** Decision points by node type. */
export const JAVA_DECISIONS: DecisionTable = {
  if_statement: 1,
  ternary_expression: 1,
  for_statement: 1,
  enhanced_for_statement: 1,
  while_statement: 1,
  do_statement: 1,
  catch_clause: 1,
  guard: 1,
  switch_label: isCaseArm,
  binary_expression: isShortCircuit,
};
