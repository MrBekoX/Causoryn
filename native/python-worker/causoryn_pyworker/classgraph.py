# -*- coding: utf-8 -*-
"""The class graph of a request, for calls through `self`.

`self.m()` is a virtual call: it runs the `m` of the class of the running
instance. A class of the request that derives from the calling class and binds
`m` itself is a possible target, and so is an instance attribute named `m`
that a method assigns (an instance attribute shadows a method: functions are
non-data descriptors). The graph lists the descendants and ancestors of every
class that the request declares at module or class level, and the attribute
names that its methods store on their first parameter.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Set, Tuple

from .scopes import first_parameter

if TYPE_CHECKING:
    from .collector import RequestCollector

MAX_FAMILY = 512


class ClassGraph:
    def __init__(self, collector: RequestCollector) -> None:
        from .heritage import MAX_BASES_PER_CLASS, resolve_base

        self.collector = collector
        self.children: Dict[str, List[str]] = {}
        self.parents: Dict[str, List[str]] = {}
        for qualified, entry in collector.class_table.items():
            for base in entry.node.bases[:MAX_BASES_PER_CLASS]:
                resolution = resolve_base(entry.analyzer, base, qualified)
                target = resolution.target
                if resolution.kind in ("workspace", "rebound") and target in collector.class_table:
                    self.children.setdefault(target, []).append(qualified)
                    self.parents.setdefault(qualified, []).append(target)
        self._stores: Dict[str, Tuple[Set[str], bool, bool]] = {}

    def _closure(self, start: str, edges: Dict[str, List[str]]) -> List[str]:
        found: List[str] = []
        seen = {start}
        stack = [start]
        while stack and len(found) < MAX_FAMILY:
            current = stack.pop()
            for target in edges.get(current, []):
                if target not in seen:
                    seen.add(target)
                    found.append(target)
                    stack.append(target)
        return sorted(found)

    def descendants(self, qualified: str) -> List[str]:
        return self._closure(qualified, self.children)

    def ancestors(self, qualified: str) -> List[str]:
        return self._closure(qualified, self.parents)

    def binds(self, qualified: str, name: str) -> bool:
        """True when the body of the class binds `name` (any binding but a bare annotation)."""
        entry = self.collector.class_table.get(qualified)
        scope = entry.analyzer.scopes.classes.get(qualified) if entry and entry.analyzer.scopes else None
        if scope is None:
            return False
        return any(binding.kind != "annassign" for binding in scope.bindings.get(name, []))

    def stores(self, qualified: str) -> Tuple[Set[str], bool, bool]:
        """(attribute names stored on `self`, dynamic attribute writes, defines
        `__getattribute__`/`__setattr__`) of the methods of a class."""
        cached = self._stores.get(qualified)
        if cached is not None:
            return cached
        names: Set[str] = set()
        dynamic = False
        intercepts = False
        entry = self.collector.class_table.get(qualified)
        scope = entry.analyzer.scopes.classes.get(qualified) if entry and entry.analyzer.scopes else None
        if scope is not None:
            if "__getattribute__" in scope.bindings or "__setattr__" in scope.bindings:
                intercepts = True
            for bindings in scope.bindings.values():
                for binding in bindings:
                    if binding.kind != "def":
                        continue
                    found, dyn = _function_stores(binding.node)
                    names |= found
                    dynamic = dynamic or dyn
        result = (names, dynamic, intercepts)
        self._stores[qualified] = result
        return result


def _function_stores(function: Any) -> Tuple[Set[str], bool]:
    parameter = first_parameter(function)
    if parameter is None:
        return set(), False
    names: Set[str] = set()
    dynamic = False
    stack: List[ast.AST] = [*function.body]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name) and node.value.id == parameter:
                if isinstance(node.ctx, (ast.Store, ast.Del)):
                    names.add(node.attr)
                elif node.attr in ("__dict__", "__setattr__"):
                    dynamic = True
        elif isinstance(node, ast.Call):
            callee = node.func
            if isinstance(callee, ast.Name) and callee.id in ("setattr", "delattr", "vars") and node.args:
                first = node.args[0]
                if isinstance(first, ast.Name) and first.id == parameter:
                    second = node.args[1] if len(node.args) > 1 else None
                    if callee.id != "vars" and isinstance(second, ast.Constant) and isinstance(second.value, str):
                        names.add(second.value)
                    else:
                        dynamic = True
        stack.extend(ast.iter_child_nodes(node))
    return names, dynamic


def class_graph(collector: RequestCollector) -> ClassGraph:
    graph: Optional[ClassGraph] = collector.class_graph
    if graph is None:
        graph = ClassGraph(collector)
        collector.class_graph = graph
    return graph
