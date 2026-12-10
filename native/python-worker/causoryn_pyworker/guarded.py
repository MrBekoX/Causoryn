# -*- coding: utf-8 -*-
"""Definitions that sit under a condition and redefine a name that the same body
defines directly.

`def f` under `if sys.version_info >= (3, 9):` after an unconditional `def f` is
one qualified name with several definitions (the table rule: "both defs have one
qualified name, so the edge target is the same node either way"). The node of
that name covers every definition, so an edit to the guarded body maps to it.
A conditional definition of a name that no direct definition declares gets no
node here (as before).
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, List, Tuple

from .protocol import MAX_AST_DEPTH, bounded_name, declaration_span

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

_COMPOUND_BODIES = ("body", "orelse", "handlers", "finalbody", "cases")


def widen_guarded_definitions(analyzer: FileAnalyzer) -> None:
    """Widens the node of every directly defined name to cover its definitions
    under `if`, `try`, `with`, `for`, `while` and `match` at module or class level."""
    collector = analyzer.collector
    # (statement, qualified prefix, nested below a compound statement, depth)
    stack: List[Tuple[ast.stmt, str, bool, int]] = [
        (statement, analyzer.module, False, 1) for statement in reversed(analyzer.tree.body)
    ]
    while stack:
        statement, prefix, guarded, depth = stack.pop()
        if depth > MAX_AST_DEPTH:
            return
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if guarded:
                qualified = bounded_name(f"{prefix}.{statement.name}")
                kinds = ("Class",) if isinstance(statement, ast.ClassDef) else ("Function", "Method", "Test")
                for kind in kinds:
                    if collector.has_node(kind, qualified, analyzer.path):
                        collector.add_node(kind, qualified, analyzer.path, span=declaration_span(statement))
                        break
            if isinstance(statement, ast.ClassDef):
                qualified = bounded_name(f"{prefix}.{statement.name}")
                stack.extend((child, qualified, False, depth + 1) for child in reversed(statement.body))
            continue
        for field in _COMPOUND_BODIES:
            for child in reversed(getattr(statement, field, None) or []):
                if isinstance(child, ast.stmt):
                    stack.append((child, prefix, True, depth + 1))
                else:  # an `except` clause or a `match` case: its own body
                    stack.extend((inner, prefix, True, depth + 1) for inner in reversed(getattr(child, "body", [])))
