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
    from .decorators import rewrite_effects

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
        if not classes and not analyzer.import_origins:
            continue

        def class_of(expression: ast.expr) -> Optional[str]:
            if isinstance(expression, ast.Name):
                return classes.get(expression.id)
            found = dotted_origin(analyzer, expression)
            if found is not None and len(found[1]) == 1:
                return f"{found[0].module}.{found[1][0]}" if f"{found[0].module}.{found[1][0]}" in collector.class_table else None
            return None

        rewriting: Dict[str, Any] = {}
        for node in ast.walk(analyzer.tree):
            if isinstance(node, ast.Attribute):
                if isinstance(node.ctx, (ast.Store, ast.Del)):
                    qualified = class_of(node.value)
                    if qualified is not None:
                        record(qualified, node.attr, None)
            elif isinstance(node, ast.Call) and node.args and isinstance(node.func, (ast.Name, ast.Attribute)):
                callee = analyzer.render(node.func)
                first = node.args[0]
                target = class_of(first)
                if callee in ("setattr", "delattr") and target is not None:
                    second = node.args[1] if len(node.args) > 1 else None
                    if isinstance(second, ast.Constant) and isinstance(second.value, str):
                        record(target, second.value, None)
                    else:
                        record(target, None, f"{callee} writes the class {analyzer.render(first)} by a computed name")
                    continue
                touched = [(analyzer.render(a), class_of(a)) for a in node.args if class_of(a) is not None]
                if not touched:
                    continue
                if callee not in rewriting:
                    function = workspace_callee(analyzer, node.func)
                    rewriting[callee] = rewrite_effects(function) if function is not None else None
                effects = rewriting[callee]
                if effects is not None:
                    for text, qualified in touched:
                        for written in effects[0]:
                            record(qualified, written, None)  # type: ignore[arg-type]
                        if effects[1]:
                            record(qualified, None, f"{callee}() writes the class {text} by a computed name")  # type: ignore[arg-type]
    return result


def dotted_origin(analyzer: Any, expression: ast.expr) -> Optional[Tuple[Any, list]]:
    """(the analyzer of a workspace module, the names below it) for a dotted
    expression whose first name is an import (`hooks.log`, `service.Service`)."""
    from .calls_util import dotted_chain

    chain = dotted_chain(expression)
    origin = analyzer.import_origins.get(chain[0]) if chain else None
    if chain is None or len(chain) < 2 or origin is None:
        return None
    full = origin.split(".") + chain[1:]
    collector = analyzer.collector
    for cut in range(len(full) - 1, 0, -1):
        path = collector.resolve_module_path(".".join(full[:cut]), analyzer.path)
        if path is not None:
            other = collector.analyzers.get(path)
            return (other, full[cut:]) if other is not None else None
    return None


def workspace_callee(analyzer: Any, expression: ast.expr) -> Optional[ast.AST]:
    """The `def` that a bare name or an imported dotted name denotes, None when not provable."""
    from .decorators import _workspace_function

    if isinstance(expression, ast.Name):
        return _workspace_function(analyzer, expression.id)
    found = dotted_origin(analyzer, expression)
    if found is not None and len(found[1]) == 1:
        return _workspace_function(found[0], found[1][0])
    return None
