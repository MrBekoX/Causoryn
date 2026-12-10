# -*- coding: utf-8 -*-
"""Whether a name that a module or class body defines still denotes that
definition after the body has run.

The declaration pass records one definition per name (the last `def` or
`class` statement that sits directly in the body). That definition is what a
later call reaches only when nothing rebinds the name: an assignment, an import
(also a `try`/`except` import), a `for` or `with` target, a `del`, a write from
a function that declares the name `global`, or a star import that may bind it.
A name that is defined several times by `def` or `class` statements of one kind
keeps one qualified name, so every definition is the same node; a later `def` or
`class` statement that sits directly in the body overrides everything before it.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, List, Optional, Tuple

from .scopes import Binding, Scope

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

_DEFINING = ("def", "class")


def _relevant(scope: Scope, bindings: List[Binding]) -> List[Binding]:
    # `x: int` without a value binds nothing at run time in a module or class body.
    if scope.kind in ("module", "class"):
        return [binding for binding in bindings if binding.kind != "annassign"]
    return bindings


def star_import_may_bind(analyzer: FileAnalyzer, star: ast.ImportFrom, name: str) -> bool:
    """True when `from m import *` may bind `name` (unknown modules always may)."""
    collector = analyzer.collector
    from .imports import relative_base

    level = star.level or 0
    base = ""
    if level > 0:
        resolved = relative_base(analyzer.path, level)
        if resolved is None:
            return True
        base = resolved
    module = f"{base}.{star.module}" if base and star.module else (base or star.module or "")
    path = collector.module_paths.get(module)
    if path is None:
        return True
    exports = collector.file_exports.get(path)
    if exports is None:
        return True
    return exports(name)


def stable_definition(
    analyzer: FileAnalyzer,
    scope: Optional[Scope],
    name: str,
    before: Optional[Tuple[int, int]] = None,
) -> Optional[str]:
    """None when `name` is still bound to its definition after the body of
    `scope` (a module or class scope) has run; otherwise the reason. With
    `before`, only the bindings that precede that source position count (the
    state of the name when a base class expression is evaluated)."""
    if scope is None:
        return "the scopes of the file could not be built"
    bindings = _relevant(scope, scope.bindings.get(name, []))
    if before is not None:
        bindings = [binding for binding in bindings if binding.pos < before]
    writes = scope.global_writes.get(name, []) if scope.kind == "module" else []
    if writes:
        return f"a function declares '{name}' global and rebinds it"
    defining = [binding for binding in bindings if binding.kind in _DEFINING]
    if not defining:
        return f"'{name}' is not defined by a def or class statement"
    others = [binding for binding in bindings if binding.kind not in _DEFINING]
    last = max(bindings, key=lambda binding: binding.pos)
    if others:
        if not (last.kind in _DEFINING and last.direct):
            kinds = sorted({binding.kind for binding in others})
            return f"'{name}' is also bound by {', '.join(kinds)} and the last binding is not a def or class statement"
    elif len({binding.kind for binding in defining}) > 1 and not (last.direct):
        return f"'{name}' is defined as a function and as a class"
    if scope.kind == "module":
        position = max(binding.pos for binding in defining)
        for star in scope.star_imports:
            if before is not None and (star.lineno, star.col_offset) >= before:
                continue
            if (star.lineno, star.col_offset) > position and star_import_may_bind(analyzer, star, name):
                return f"a star import after the definition of '{name}' may rebind it"
    return None


def last_binding(scope: Optional[Scope], name: str) -> Optional[Binding]:
    if scope is None:
        return None
    bindings = _relevant(scope, scope.bindings.get(name, []))
    return max(bindings, key=lambda binding: binding.pos) if bindings else None


def definitions(scope: Optional[Scope], name: str) -> List[ast.AST]:
    if scope is None:
        return []
    return [binding.node for binding in scope.bindings.get(name, []) if binding.kind == "def"]


def _all_is_mutated(tree: ast.AST) -> bool:
    """True when the module changes `__all__` other than by a binding: a method
    call on it (`append`, `extend`, `insert`, `remove`, ...) or an item or slice
    store or deletion (`__all__[0] = ...`)."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "__all__":
            return True
        if (
            isinstance(node, ast.Subscript)
            and isinstance(node.value, ast.Name)
            and node.value.id == "__all__"
            and isinstance(node.ctx, (ast.Store, ast.Del))
        ):
            return True
    return False


def exports_of(scope: Scope, tree: Optional[ast.AST] = None):
    """Predicate of the names `from <module> import *` binds in `scope`'s
    module: `__all__` when it is a literal list or tuple of strings, otherwise
    every name that does not start with an underscore; a module with a star
    import or a non-literal `__all__` binds names that are not known."""
    names = {name for name, bindings in scope.bindings.items() if _relevant(scope, bindings)}
    names.update(scope.global_writes)
    declared: Optional[set] = None
    unknown = bool(scope.star_imports)
    if tree is not None and "__all__" in scope.bindings and _all_is_mutated(tree):
        unknown = True
    for binding in scope.bindings.get("__all__", []):
        node = binding.node
        value = getattr(node, "value", None)
        if isinstance(node, (ast.Assign, ast.AnnAssign)) and isinstance(value, (ast.List, ast.Tuple)) and all(
            isinstance(element, ast.Constant) and isinstance(element.value, str) for element in value.elts
        ):
            declared = {element.value for element in value.elts}
        else:
            unknown = True

    def predicate(name: str) -> bool:
        if unknown:
            return True
        if declared is not None:
            return name in declared
        return name in names and not name.startswith("_")

    return predicate
