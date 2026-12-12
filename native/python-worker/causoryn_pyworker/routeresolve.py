# -*- coding: utf-8 -*-
"""Names of the route rules that an import statement binds: which workspace
function or class an expression of a module body or of a function denotes.

Only the cases that the language proves are read. A name denotes a workspace
declaration when it is bound exactly once, by one import statement of its
scope (a module-level import, or an import in the function that owns the
name) or by the declaring module itself; the module that declares it binds it
once, by a `def` or `class` statement that no decorator replaces. A name
bound twice, a name declared `global`, a star import and a call through
`getattr` are not followed.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, NamedTuple, Optional

from .bindings import stable_definition
from .calls_util import dotted_chain
from .decorators import replacing_decorator
from .imports import import_binding

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer
    from .collector import RequestCollector

MAX_HOPS = 4


class Declaration(NamedTuple):
    analyzer: Any  # the FileAnalyzer of the declaring module
    name: str  # the module-level name
    node: ast.AST  # the def or class statement
    kind: str  # "Function" | "Class"
    qualified: str


def import_origin(analyzer: FileAnalyzer, scope: Any, name: str) -> Optional[str]:
    """Dotted origin of `name` read in `scope` when exactly one import
    statement binds it in the scope that owns it."""
    if scope is None or analyzer.scopes is None:
        return None
    kind, defining = scope.resolve(name)
    if kind == "global":
        root = analyzer.scopes.root
        bindings = root.bindings.get(name, [])
        if len(bindings) != 1 or bindings[0].kind != "import" or name in root.global_writes:
            return None
        return analyzer.import_origins.get(name)
    if kind in ("local", "free") and defining is not None and defining.kind == "function":
        bindings = defining.bindings.get(name, [])
        if len(bindings) != 1 or bindings[0].kind != "import" or bindings[0].alias is None:
            return None
        return import_binding(analyzer.path, bindings[0].node, bindings[0].alias)[2]
    return None


def declaration_in(analyzer: FileAnalyzer, name: str) -> Optional[Declaration]:
    """The def or class statement that the module-level `name` of a module
    denotes once its body has run (None when that is not provable)."""
    symbol = analyzer.module_symbols.get(name)
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    if symbol is None or root is None or symbol[0] not in ("Function", "Class"):
        return None
    if stable_definition(analyzer, root, name) is not None:
        return None
    nodes = [b.node for b in root.bindings.get(name, []) if b.kind in ("def", "class")]
    node = max(nodes, key=lambda item: getattr(item, "lineno", 0)) if nodes else None
    if node is None or replacing_decorator(analyzer, node, root) is not None:
        return None
    if isinstance(node, ast.ClassDef) != (symbol[0] == "Class"):
        return None
    return Declaration(analyzer, name, node, symbol[0], symbol[1])


def follow_declaration(
    collector: RequestCollector, dotted: str, hops: int = MAX_HOPS, from_path: Optional[str] = None
) -> Optional[Declaration]:
    """The declaration that the dotted name `module.name` denotes (a name that
    the module imports from another module is followed)."""
    module, _, name = dotted.rpartition(".")
    path = collector.resolve_module_path(module, from_path) if module else None
    target = collector.analyzers.get(path) if path is not None else None
    if target is None or target.scopes is None:
        return None
    found = declaration_in(target, name)
    if found is not None:
        return found
    root = target.scopes.root
    bindings = root.bindings.get(name, [])
    origin = collector.file_origins.get(path, {}).get(name)
    if origin is None or hops <= 0 or len(bindings) != 1 or bindings[0].kind != "import" or name in root.global_writes:
        return None
    return follow_declaration(collector, origin, hops - 1, path)


def resolve_declaration(analyzer: FileAnalyzer, scope: Any, expression: Optional[ast.AST]) -> Optional[Declaration]:
    """The workspace function or class that a name or `module.name` expression
    read in `scope` denotes."""
    chain = dotted_chain(expression) if expression is not None else None
    if chain is None or scope is None or analyzer.scopes is None:
        return None
    kind, _ = scope.resolve(chain[0])
    if len(chain) == 1 and kind == "global" and chain[0] in analyzer.module_symbols:
        return declaration_in(analyzer, chain[0])
    origin = import_origin(analyzer, scope, chain[0])
    if origin is None:
        return None
    return follow_declaration(analyzer.collector, ".".join([origin, *chain[1:]]), from_path=analyzer.path)
