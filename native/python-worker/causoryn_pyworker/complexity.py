# -*- coding: utf-8 -*-
"""Cyclomatic complexity of a function body (WP9c, spec section 2).

``cyclomatic(def_node)`` is ``1 + D``, D being the decision points inside the
node's own body. The walk is iterative (an explicit stack, no recursion): the
depth of the tree cannot grow the interpreter stack, and the work is bounded
by the number of visited nodes (``MAX_COMPLEXITY_NODES``) and by the cap itself
(``MAX_CYCLOMATIC``), at which counting stops.
"""

from __future__ import annotations

import ast
from typing import Any, Dict, List, Optional, Union

# Documented cap of the metric (spec section 4): a value above it is reported
# as 100000, without a diagnostic.
MAX_CYCLOMATIC = 100_000

# Work budget per body: visited AST nodes. A file is at most 2,000,000 bytes
# and an AST node (apart from the shared singletons skipped below) spans at
# least one byte, so a valid file cannot reach it; it bounds the walk should an
# AST shape ever break that assumption. Exceeding it reports the cap.
MAX_COMPLEXITY_NODES = 4_000_000

# Shared singleton nodes (contexts and operators): never visited.
_SINGLETONS = (ast.expr_context, ast.boolop, ast.operator, ast.unaryop, ast.cmpop)

# Statements whose own scope is a separate node of the worker (a def or a class
# that is a direct statement of a body, see FileAnalyzer._declare).
_NESTED_NODES = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)

# One decision point each: if / elif, conditional expression, loops, except.
_ONE_POINT = (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler)

_MATCH_CASE = getattr(ast, "match_case", None)


def _is_wildcard_case(case: "ast.match_case") -> bool:
    """True for a wildcard-only pattern, ``case _``: it is no decision."""
    pattern = case.pattern
    return isinstance(pattern, ast.MatchAs) and pattern.pattern is None and pattern.name is None


def _enclosing_scope_children(statement: ast.AST) -> List[ast.AST]:
    """Children of a nested def/class that belong to the enclosing function:
    decorators, default values, annotations and base classes are evaluated in
    the enclosing scope; the nested node's own body is not."""
    return [
        child
        for field, value in ast.iter_fields(statement)
        if field != "body"
        for child in (value if isinstance(value, list) else [value])
        if isinstance(child, ast.AST) and not isinstance(child, _SINGLETONS)
    ]


def cyclomatic(function: Union[ast.FunctionDef, ast.AsyncFunctionDef], work_budget: int = MAX_COMPLEXITY_NODES) -> int:
    """Cyclomatic complexity of a FunctionDef/AsyncFunctionDef, ``1 <= n <= MAX_CYCLOMATIC``.

    A def or class that is a direct statement of the body is a separate node
    (its body is not counted here; its decorators, defaults and bases are). A
    lambda, a comprehension and any def/class under a nested block are no
    nodes: their decision points count toward `function`.
    """
    stack: List[ast.AST] = []
    for statement in function.body:
        if isinstance(statement, _NESTED_NODES):
            stack.extend(_enclosing_scope_children(statement))
        else:
            stack.append(statement)

    decisions = 0
    visited = 0
    while stack:
        node = stack.pop()
        visited += 1
        if visited > work_budget:
            return MAX_CYCLOMATIC
        if isinstance(node, _ONE_POINT):
            decisions += 1
        elif isinstance(node, ast.comprehension):
            decisions += 1 + len(node.ifs)
        elif isinstance(node, ast.BoolOp):
            decisions += len(node.values) - 1
        elif _MATCH_CASE is not None and isinstance(node, _MATCH_CASE):
            decisions += (0 if _is_wildcard_case(node) else 1) + (1 if node.guard is not None else 0)
        if decisions + 1 >= MAX_CYCLOMATIC:
            return MAX_CYCLOMATIC
        stack.extend(child for child in ast.iter_child_nodes(node) if not isinstance(child, _SINGLETONS))
    return decisions + 1


def merge_cyclomatic_attribute(target: Dict[str, Any], incoming: Optional[Dict[str, Any]]) -> None:
    """Folds a further declaration of the same node (a property getter and its
    setter, a redefined function) into `target`: ``1 + the sum of D`` of all its
    declarations, capped. Addition is commutative, so the result does not depend
    on the order in which the declarations are visited."""
    added = (incoming or {}).get("cyclomatic")
    if added is None:
        return
    current = target.get("cyclomatic")
    target["cyclomatic"] = added if current is None else min(MAX_CYCLOMATIC, current + added - 1)
