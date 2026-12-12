# -*- coding: utf-8 -*-
"""The class graph of a request, for calls through `self`.

`self.m()` is a virtual call: it runs the `m` of the class of the running
instance. A class of the request that derives from the calling class and binds
`m` itself is a possible target, and so is an instance attribute named `m`
that a method assigns (an instance attribute shadows a method: functions are
non-data descriptors). The graph lists the descendants and ancestors of every
class that the request declares (at module, class or function level), and the attribute
names that its methods store on their first parameter.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Set, Tuple

from .imports import relative_base
from .scopes import first_parameter

if TYPE_CHECKING:
    from .collector import RequestCollector

MAX_FAMILY = 512


class ClassGraph:
    def __init__(self, collector: RequestCollector) -> None:
        from .heritage import MAX_BASES_PER_CLASS, ClassEntry, resolve_base

        self.collector = collector
        self.children: Dict[str, List[str]] = {}
        self.parents: Dict[str, List[str]] = {}
        # Ordered resolved workspace base classes per class (for C3 MRO).
        self.direct_bases: Dict[str, List[str]] = {}
        # Classes with a non-object unmodeled/rebound/external base class.
        self.unmodeled_base: Dict[str, str] = {}
        # Classes defined in a function body are not in the class table (no base
        # expression can name them from outside), but a local subclass of a
        # module-level class is a subclass at run time: a test that defines
        # `class Dummy(Plugin)` overrides what `Plugin` methods call on `self`.
        self.local: Dict[str, Any] = {}
        # Classes with a base the worker cannot resolve.
        self.dynamic: List[str] = []
        self.opaque: Dict[str, List[Any]] = {}
        self.base_index: Dict[str, Dict[str, int]] = {}
        for analyzer in collector.analyzers.values():
            listed = set()
            for qualified, node in analyzer.declared_classes:
                listed.add(id(node))
                if qualified not in collector.class_table:
                    self.local[qualified] = ClassEntry(analyzer.path, analyzer, node)
            # Classes under if/try/with/for/while/match blocks (any level) are not declared
            # classes of a scope, but they are subclasses at run time.
            for qualified, node in _guarded_classes(analyzer, listed):
                key = qualified
                while key in collector.class_table or key in self.local:
                    key = f"{qualified}@{node.lineno}" if key == qualified else key + "'"
                self.local[key] = ClassEntry(analyzer.path, analyzer, node)
        for qualified, entry in [*collector.class_table.items(), *self.local.items()]:
            for base in entry.node.bases[:MAX_BASES_PER_CLASS]:
                owner = entry.node if qualified in self.local else None
                resolution = resolve_base(entry.analyzer, base, qualified, owner)
                target = resolution.target
                if resolution.kind == "unresolved" and isinstance(base, ast.Call):
                    # A call base (`class A(renderer('json'), B)`) may return a class that binds any name.
                    self.opaque.setdefault(qualified, []).append((target or "a call", entry.node.bases.index(base)))
                if resolution.kind in ("workspace", "rebound") and self.entry(target) is not None:
                    self.base_index.setdefault(qualified, {}).setdefault(target, entry.node.bases.index(base))
                    self.children.setdefault(target, []).append(qualified)
                    self.parents.setdefault(qualified, []).append(target)
                    bases_list = self.direct_bases.setdefault(qualified, [])
                    if target not in bases_list:
                        bases_list.append(target)
                    if resolution.kind == "rebound":
                        self.unmodeled_base.setdefault(
                            qualified, f"base class {target} of {qualified} may be rebound ({resolution.note})"
                        )
                elif resolution.kind == "unresolved" and resolution.target and _workspace_attribute(collector, resolution.target, entry.analyzer):
                    # An unresolved base that names an attribute of a module of the
                    # request (an alias `RenderMixin = JsonMixin`, a try/except alias)
                    self.opaque.setdefault(qualified, []).append((resolution.target, entry.node.bases.index(base)))
                    self.unmodeled_base.setdefault(qualified, f"base class {resolution.target} of {qualified} is unresolved")
                elif (
                    resolution.kind == "unresolved"
                    and qualified not in self.dynamic
                    and _dynamic_base(entry.analyzer, base, owner)
                ):
                    # A base that the worker cannot resolve (a parameter, a call, a
                    # computed name) may be any class of the request.
                    self.dynamic.append(qualified)
                    self.unmodeled_base.setdefault(qualified, f"a base class of {qualified} could not be resolved statically")
                elif resolution.kind in ("external", "builtin", "unresolved"):
                    self.unmodeled_base.setdefault(
                        qualified, f"base class {resolution.target or '<expr>'} of {qualified} is outside the analysis set"
                    )
        self._stores: Dict[str, Tuple[Set[str], bool, bool]] = {}
        self._rewriters: Dict[str, Optional[Tuple[str, Set[str], bool]]] = {}
        self._outside: Optional[Dict[str, Any]] = None

    def entry(self, qualified: Optional[str]) -> Any:
        """The class entry of a module-, class- or function-level class, or None."""
        if qualified is None:
            return None
        found = self.collector.class_table.get(qualified)
        return found if found is not None else self.local.get(qualified)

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
        entry = self.entry(qualified)
        scope = (entry.analyzer.scopes.scope_of(entry.node) or entry.analyzer.scopes.classes.get(qualified)) if entry and entry.analyzer.scopes else None
        if scope is None:
            return False
        return any(binding.kind != "annassign" for binding in scope.bindings.get(name, []))

    def dynamic_binders(self, name: str) -> List[str]:
        """The classes with an unresolvable base whose own body binds `name`: any
        of them may derive from the calling class and override the member."""
        return [qualified for qualified in self.dynamic if self.binds(qualified, name)]

    def rewriter(self, qualified: str) -> Optional[Tuple[str, Set[str], bool]]:
        """The class decorator of the class that writes on it (see
        `decorators.rewriting_class_decorator`), None when there is none."""
        if qualified in self._rewriters:
            return self._rewriters[qualified]
        from .decorators import rewriting_class_decorator

        entry = self.entry(qualified)
        found = rewriting_class_decorator(entry.analyzer, entry.node) if entry is not None else None
        self._rewriters[qualified] = found
        return found

    def written_from_outside(self, qualified: str, name: str) -> Optional[str]:
        """Why code outside the class body may replace the member `name` of a
        module-level class (an attribute store on the class, `setattr`, a call of
        a workspace function that rewrites its argument); None when none does."""
        if self._outside is None:
            from .classwrites import outside_writes

            self._outside = outside_writes(self.collector)
        names, why = self._outside.get(qualified, (set(), None))
        if name in names:
            return f"the class {qualified} is written from outside its body (an attribute '{name}' is stored on it)"
        return why

    def stores(self, qualified: str) -> Tuple[Set[str], bool, bool]:
        """(attribute names stored on `self`, dynamic attribute writes, defines
        `__getattribute__`/`__setattr__`) of the methods of a class."""
        cached = self._stores.get(qualified)
        if cached is not None:
            return cached
        names: Set[str] = set()
        dynamic = False
        intercepts = False
        entry = self.entry(qualified)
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


def _dynamic_base(analyzer: Any, base: ast.expr, owner: Optional[ast.ClassDef]) -> bool:
    """True when an unresolved base may be a class of the request that the worker
    cannot name: a call or another computed expression (`with_metaclass(M, B)`),
    or a name of a function scope that is not an import of an outside package (a
    parameter or a local variable: `class Sub(cls)`). A module-level name that
    the worker does not resolve is not counted (an alias of an installed class)."""
    from .calls_util import dotted_chain
    from .imports import import_binding

    while isinstance(base, ast.Subscript):
        base = base.value
    chain = dotted_chain(base)
    if chain is None:
        return True
    if analyzer.scopes is None:
        return False
    inner = analyzer.scopes.scope_of(owner) if owner is not None else None
    scope = inner.parent if inner is not None else analyzer.scopes.root
    if scope is None:
        return False
    kind, defining = scope.resolve(chain[0])
    if kind not in ("local", "free") or defining is None:
        return False
    bindings = [b for b in defining.bindings.get(chain[0], []) if b.kind != "annassign"]
    roots = analyzer.collector.workspace_roots()
    if bindings and all(b.kind == "import" and b.alias is not None for b in bindings):
        outside = True
        for binding in bindings:
            node = binding.node
            if isinstance(node, ast.ImportFrom) and (node.level or 0) > 0:
                outside = False
            elif import_binding(analyzer.path, node, binding.alias)[2].split(".", 1)[0] in roots:  # type: ignore[arg-type]
                outside = False
        if outside:
            return False
    return True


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


_COMPOUND = tuple(t for t in (ast.If, ast.Try, getattr(ast, "TryStar", None), ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While, getattr(ast, "Match", None)) if t is not None)


def _guarded_classes(analyzer: Any, listed: Set[int]) -> List[Tuple[str, ast.ClassDef]]:
    """ClassDefs that sit in a compound statement (and so are not in
    declared_classes), with the qualified name of their enclosing def/class/module."""
    from .protocol import bounded_name

    found: List[Tuple[str, ast.ClassDef]] = []
    stack: List[Tuple[ast.AST, str, bool]] = [(st, analyzer.module, False) for st in analyzer.tree.body]
    while stack:
        node, prefix, guarded = stack.pop()
        if isinstance(node, ast.ClassDef):
            qualified = bounded_name(f"{prefix}.{node.name}")
            if guarded and id(node) not in listed:
                found.append((qualified, node))
            stack.extend((child, qualified, guarded) for child in node.body)
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            stack.extend((child, bounded_name(f"{prefix}.{node.name}"), guarded) for child in node.body)
        elif isinstance(node, _COMPOUND):
            for field in ("body", "orelse", "finalbody"):
                stack.extend((child, prefix, True) for child in getattr(node, field, []) or [])
            for handler in getattr(node, "handlers", []) or []:
                stack.extend((child, prefix, True) for child in handler.body)
            for case in getattr(node, "cases", []) or []:
                stack.extend((child, prefix, True) for child in case.body)
    return sorted(found, key=lambda item: (item[1].lineno, item[1].col_offset))


def _targets_request(collector: Any, analyzer: Any, statement: ast.AST, alias: Optional[ast.alias]) -> bool:
    """True when an import statement (one name of it, or its star) names a module of the request."""
    if isinstance(statement, ast.Import):
        return alias is not None and collector.resolve_module_path(alias.name, analyzer.path) is not None
    if not isinstance(statement, ast.ImportFrom):
        return False
    if statement.level:
        mod_file, sub_file, _ = collector.resolve_relative_import(
            analyzer.path, statement.level, statement.module, alias.name if alias is not None else None
        )
        return mod_file is not None or sub_file is not None
    module = statement.module or ""
    if module and collector.resolve_module_path(module, analyzer.path) is not None:
        return True
    if alias is not None and alias.name != "*":
        sub = f"{module}.{alias.name}" if module else alias.name
        return collector.resolve_module_path(sub, analyzer.path) is not None
    return False


def _workspace_attribute(collector: Any, dotted: str, analyzer: Any = None) -> bool:
    """True when an unresolved base names an attribute of a module of the request
    (`mixins.RenderMixin`), a same-module name that an assignment or a guarded
    class binds, a name that an import of a module of the request binds together
    with another binding (a try/except or if/else import fallback), or a name that
    only a star import of a module of the request can bind: an alias that may
    stand for a class of the request."""
    parts = dotted.split(".")
    if analyzer is not None and analyzer.scopes is not None:
        root = analyzer.scopes.root
        bound = [b for b in root.bindings.get(parts[0], []) if b.kind != "annassign"]
        if len(parts) == 1 and any(b.kind in ("assign", "class") for b in bound):
            return True
        # A name that an import of a module of the request binds (with another binding:
        # an import fallback; a single import resolves), or that only a star import of
        # a module of the request can bind, as the base itself or as the module of an attribute.
        if (len(parts) == 1 or len(bound) > 1) and any(
            b.kind == "import" and _targets_request(collector, analyzer, b.node, b.alias) for b in bound
        ):
            return True
        if not bound and any(_targets_request(collector, analyzer, star, None) for star in root.star_imports):
            return True
    return len(parts) > 1 and ".".join(parts[:-1]) in collector.module_paths
