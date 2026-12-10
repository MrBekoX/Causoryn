# -*- coding: utf-8 -*-
"""Attributes that code outside a class body writes on the class.

`Service.step = wrapped(Service.step)`, `setattr(Service, name, value)` and
`log_methods(Service)` (a workspace function that calls `setattr` on its
parameter) replace the methods of a class after its body ran, so a call through
`self` in that class may reach something else. The scan covers module-level
classes of the request that a module names directly (its own class or a class it
imports by name); it reads every statement of the file, in functions too.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, Optional, Set, Tuple

if TYPE_CHECKING:
    from .collector import RequestCollector

# class qualified name -> (attribute names written, why any name may be written)
Writes = Dict[str, Tuple[Set[str], Optional[str]]]


def outside_writes(collector: RequestCollector) -> Writes:
    from .decorators import _workspace_function, rewrite_effects

    result: Writes = {}

    def record(qualified: str, name: Optional[str], reason: Optional[str]) -> None:
        names, why = result.get(qualified, (set(), None))
        if name is not None:
            names.add(name)
        result[qualified] = (names, why or reason)

    for analyzer in collector.analyzers.values():
        classes: Dict[str, str] = {
            name: qualified for name, (kind, qualified) in analyzer.module_symbols.items() if kind == "Class"
        }
        for name, origin in analyzer.import_origins.items():
            entry = collector.class_table.get(origin)
            if entry is not None and origin == f"{entry.analyzer.module}.{origin.rsplit('.', 1)[-1]}":
                classes.setdefault(name, origin)
        if not classes:
            continue
        rewriting: Dict[str, Any] = {}
        for node in ast.walk(analyzer.tree):
            if isinstance(node, ast.Attribute):
                if isinstance(node.ctx, (ast.Store, ast.Del)) and isinstance(node.value, ast.Name):
                    qualified = classes.get(node.value.id)
                    if qualified is not None:
                        record(qualified, node.attr, None)
            elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.args:
                callee = node.func.id
                first = node.args[0]
                if callee in ("setattr", "delattr") and isinstance(first, ast.Name) and first.id in classes:
                    second = node.args[1] if len(node.args) > 1 else None
                    if isinstance(second, ast.Constant) and isinstance(second.value, str):
                        record(classes[first.id], second.value, None)
                    else:
                        record(classes[first.id], None, f"{callee} writes the class {first.id} by a computed name")
                    continue
                touched = [a.id for a in node.args if isinstance(a, ast.Name) and a.id in classes]
                if not touched:
                    continue
                if callee not in rewriting:
                    function: Any = _workspace_function(analyzer, callee)
                    rewriting[callee] = rewrite_effects(function) if function is not None else None
                effects = rewriting[callee]
                if effects is not None:
                    for name in touched:
                        for written in effects[0]:
                            record(classes[name], written, None)
                        if effects[1]:
                            record(classes[name], None, f"{callee}() writes the class {name} by a computed name")
    return result
