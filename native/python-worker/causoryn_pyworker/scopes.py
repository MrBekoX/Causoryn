# -*- coding: utf-8 -*-
"""Lexical scopes of one file: the naming and binding rules of the Python
language reference (4.2 Naming and binding).

A scope is a module, a class body, a function, a lambda or a comprehension.
Every name that a scope binds (a parameter, an assignment, a `for`, `with` or
`except` target, an import, a `def`, a `class`, a pattern capture, a walrus, a
`del`) is local to it, unless the scope declares it `global` or `nonlocal`;
the names a class body binds are not visible to the scopes nested in it. The
resolution of a name read in a scope is therefore one of three kinds: local,
free (a local of an enclosing function) or global (a module name or a
builtin). The calls and bases the worker proves are about module-level names
only; every other kind of name is a different object.

The tree is built without recursion (an explicit stack), never executes
anything and is cross-checked against the standard `symtable` module by the
tests of the worker.
"""

from __future__ import annotations

import ast
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Set, Tuple

from .protocol import bounded_name

_FUNCTION_LIKE = ("function", "lambda", "comp")
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)
_TRY_STAR = getattr(ast, "TryStar", None)
_MATCH = getattr(ast, "Match", None)
_TYPE_ALIAS = getattr(ast, "TypeAlias", None)


class Binding(NamedTuple):
    # param, def, class, import, assign, augassign, annassign, for, with, except,
    # del, walrus, match, comp, typeparam, typealias
    kind: str
    node: ast.AST
    pos: Tuple[int, int]
    # a def or class statement that sits directly in the body of its scope (not
    # inside an if, try, loop or with block)
    direct: bool
    alias: Optional[ast.alias] = None


class Scope:
    __slots__ = (
        "kind", "node", "parent", "qn", "bindings", "global_decl", "nonlocal_decl",
        "star_imports", "global_writes",
    )

    def __init__(self, kind: str, node: ast.AST, parent: Optional["Scope"], qn: str) -> None:
        self.kind = kind
        self.node = node
        self.parent = parent
        self.qn = qn
        self.bindings: Dict[str, List[Binding]] = {}
        self.global_decl: Set[str] = set()
        self.nonlocal_decl: Set[str] = set()
        self.star_imports: List[ast.ImportFrom] = []
        # Module scope: writes made by functions that declare the name global.
        self.global_writes: Dict[str, List[Binding]] = {}

    def bind(self, name: str, binding: Binding) -> None:
        self.bindings.setdefault(name, []).append(binding)

    def resolve(self, name: str) -> Tuple[str, Optional["Scope"]]:
        """("local" | "free" | "global", defining scope) of `name` read here."""
        scope: Optional[Scope] = self
        own = True
        while scope is not None:
            if scope.kind == "module":
                return "global", scope
            if name in scope.global_decl:
                return "global", None
            if scope.kind == "class":
                if own and name in scope.bindings:
                    return "local", scope
            elif name not in scope.nonlocal_decl and name in scope.bindings:
                return ("local" if own else "free"), scope
            if scope.kind != "typeparam":
                own = False
            scope = scope.parent
        return "global", None

    def module(self) -> "Scope":
        scope = self
        while scope.parent is not None:
            scope = scope.parent
        return scope


class ScopeTree:
    def __init__(self, root: Scope) -> None:
        self.root = root
        self.by_node: Dict[int, Scope] = {id(root.node): root}
        self.type_param_scopes: Dict[int, Scope] = {}
        self.classes: Dict[str, Scope] = {}
        self.functions: Dict[str, Scope] = {}
        # A scope table that could not be built: every fact that needs it is capped.
        self.complete = True

    def scope_of(self, node: ast.AST) -> Optional[Scope]:
        return self.by_node.get(id(node))

    def type_param_scope_of(self, node: ast.AST) -> Optional[Scope]:
        return self.type_param_scopes.get(id(node))


def _pos(node: ast.AST) -> Tuple[int, int]:
    return getattr(node, "lineno", 0), getattr(node, "col_offset", 0)


def build_scopes(tree: ast.Module, module_name: str) -> ScopeTree:
    root = Scope("module", tree, None, module_name)
    result = ScopeTree(root)
    stack: List[Tuple[ast.AST, Scope, bool]] = [(stmt, root, True) for stmt in reversed(tree.body)]
    while stack:
        node, scope, direct = stack.pop()
        _visit(node, scope, direct, stack, result)
    _settle_declarations(result)
    return result


def _push_all(stack: List[Tuple[ast.AST, Scope, bool]], nodes: Iterable[Optional[ast.AST]], scope: Scope) -> None:
    for item in reversed([n for n in nodes if n is not None]):
        stack.append((item, scope, False))


def _binding_scope(scope: Scope) -> Scope:
    """A walrus binds in the nearest scope that is not a comprehension."""
    while scope.kind == "comp" and scope.parent is not None:
        scope = scope.parent
    return scope


def _bind_target(
    target: ast.AST, scope: Scope, kind: str, owner: ast.AST, stack: List[Tuple[ast.AST, Scope, bool]]
) -> None:
    if isinstance(target, ast.Name):
        scope.bind(target.id, Binding(kind, owner, _pos(target), False))
    elif isinstance(target, (ast.Tuple, ast.List)):
        for element in target.elts:
            _bind_target(element, scope, kind, owner, stack)
    elif isinstance(target, ast.Starred):
        _bind_target(target.value, scope, kind, owner, stack)
    else:
        # Attribute and subscript targets read their value expressions.
        stack.append((target, scope, False))


def _arguments(node: Any, scope: Scope) -> None:
    args = node.args
    for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs]:
        scope.bind(arg.arg, Binding("param", arg, _pos(arg), False))
    for arg in (args.vararg, args.kwarg):
        if arg is not None:
            scope.bind(arg.arg, Binding("param", arg, _pos(arg), False))


def _argument_defaults(node: Any) -> List[Optional[ast.AST]]:
    args = node.args
    return [*args.defaults, *args.kw_defaults]


def _argument_annotations(node: Any) -> List[Optional[ast.AST]]:
    if isinstance(node, ast.Lambda):
        return []
    args = node.args
    found: List[Optional[ast.AST]] = []
    for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg]:
        if arg is not None:
            found.append(arg.annotation)
    found.append(node.returns)
    return found


def _type_params(node: Any, scope: Scope) -> None:
    for param in getattr(node, "type_params", None) or []:
        scope.bind(param.name, Binding("typeparam", param, _pos(param), False))


def _type_param_expressions(node: Any) -> List[Optional[ast.AST]]:
    found: List[Optional[ast.AST]] = []
    for param in getattr(node, "type_params", None) or []:
        bound = getattr(param, "bound", None)
        default_value = getattr(param, "default_value", None)
        if bound is not None:
            found.append(bound)
        if default_value is not None:
            found.append(default_value)
    return found


def _pattern_names(pattern: ast.AST) -> Iterable[Tuple[str, ast.AST]]:
    stack = [pattern]
    while stack:
        current = stack.pop()
        name = getattr(current, "name", None)
        if isinstance(name, str) and type(current).__name__ in ("MatchAs", "MatchStar"):
            yield name, current
        rest = getattr(current, "rest", None)
        if isinstance(rest, str) and type(current).__name__ == "MatchMapping":
            yield rest, current
        for child in ast.iter_child_nodes(current):
            if type(child).__name__.startswith("Match"):
                stack.append(child)


def _visit(
    node: ast.AST,
    scope: Scope,
    direct: bool,
    stack: List[Tuple[ast.AST, Scope, bool]],
    result: ScopeTree,
) -> None:
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        scope.bind(node.name, Binding("def", node, _pos(node), direct))
        tparams = getattr(node, "type_params", None) or []
        _push_all(stack, [*node.decorator_list, *_argument_defaults(node)], scope)
        parent_scope = scope
        if tparams:
            tp_scope = Scope("typeparam", node, scope, scope.qn)
            _type_params(node, tp_scope)
            result.type_param_scopes[id(node)] = tp_scope
            _push_all(stack, [*_type_param_expressions(node), *_argument_annotations(node)], tp_scope)
            parent_scope = tp_scope
        else:
            _push_all(stack, _argument_annotations(node), scope)
        inner = Scope("function", node, parent_scope, bounded_name(f"{scope.qn}.{node.name}"))
        result.by_node[id(node)] = inner
        result.functions[inner.qn] = inner
        _arguments(node, inner)
        for statement in reversed(node.body):
            stack.append((statement, inner, True))
        return
    if isinstance(node, ast.ClassDef):
        scope.bind(node.name, Binding("class", node, _pos(node), direct))
        tparams = getattr(node, "type_params", None) or []
        _push_all(stack, list(node.decorator_list), scope)
        parent_scope = scope
        if tparams:
            tp_scope = Scope("typeparam", node, scope, scope.qn)
            _type_params(node, tp_scope)
            result.type_param_scopes[id(node)] = tp_scope
            _push_all(
                stack,
                [*_type_param_expressions(node), *node.bases, *[kw.value for kw in node.keywords]],
                tp_scope,
            )
            parent_scope = tp_scope
        else:
            _push_all(stack, [*node.bases, *[kw.value for kw in node.keywords]], scope)
        inner = Scope("class", node, parent_scope, bounded_name(f"{scope.qn}.{node.name}"))
        result.by_node[id(node)] = inner
        result.classes[inner.qn] = inner
        for statement in reversed(node.body):
            stack.append((statement, inner, True))
        return
    if isinstance(node, ast.Lambda):
        _push_all(stack, [*node.args.defaults, *node.args.kw_defaults], scope)
        inner = Scope("lambda", node, scope, scope.qn)
        result.by_node[id(node)] = inner
        _arguments(node, inner)
        stack.append((node.body, inner, False))
        return
    if isinstance(node, _COMPREHENSIONS):
        inner = Scope("comp", node, scope, scope.qn)
        result.by_node[id(node)] = inner
        elements = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
        for generator in node.generators:
            _bind_target(generator.target, inner, "comp", generator, stack)
        # The iterable of the first generator is evaluated in the enclosing scope.
        for index, generator in enumerate(node.generators):
            stack.append((generator.iter, scope if index == 0 else inner, False))
            for condition in generator.ifs:
                stack.append((condition, inner, False))
        for element in elements:
            stack.append((element, inner, False))
        return
    if isinstance(node, ast.Assign):
        for target in node.targets:
            _bind_target(target, scope, "assign", node, stack)
        stack.append((node.value, scope, False))
        return
    if isinstance(node, ast.AugAssign):
        _bind_target(node.target, scope, "augassign", node, stack)
        stack.append((node.value, scope, False))
        return
    if isinstance(node, ast.AnnAssign):
        kind = "assign" if node.value is not None else "annassign"
        _bind_target(node.target, scope, kind, node, stack)
        _push_all(stack, [node.annotation, node.value], scope)
        return
    if isinstance(node, (ast.For, ast.AsyncFor)):
        _bind_target(node.target, scope, "for", node, stack)
        stack.append((node.iter, scope, False))
        for child in reversed([*node.body, *node.orelse]):
            stack.append((child, scope, False))
        return
    if isinstance(node, (ast.With, ast.AsyncWith)):
        for item in node.items:
            stack.append((item.context_expr, scope, False))
            if item.optional_vars is not None:
                _bind_target(item.optional_vars, scope, "with", node, stack)
        for child in reversed(node.body):
            stack.append((child, scope, False))
        return
    if isinstance(node, ast.Try) or (_TRY_STAR is not None and isinstance(node, _TRY_STAR)):
        children: List[ast.AST] = list(node.body)
        for handler in node.handlers:
            if handler.name:
                scope.bind(handler.name, Binding("except", handler, _pos(handler), False))
            if handler.type is not None:
                children.append(handler.type)
            children.extend(handler.body)
        children.extend(node.orelse)
        children.extend(node.finalbody)
        for child in reversed(children):
            stack.append((child, scope, False))
        return
    if _MATCH is not None and isinstance(node, _MATCH):
        stack.append((node.subject, scope, False))
        for case in reversed(node.cases):
            for name, pattern in _pattern_names(case.pattern):
                scope.bind(name, Binding("match", pattern, _pos(pattern), False))
            _push_all(stack, [case.guard, *case.body], scope)
        return
    if isinstance(node, ast.Import):
        for alias in node.names:
            name = alias.asname or alias.name.split(".")[0]
            scope.bind(name, Binding("import", node, _pos(node), False, alias))
        return
    if isinstance(node, ast.ImportFrom):
        for alias in node.names:
            if alias.name == "*":
                scope.star_imports.append(node)
            else:
                scope.bind(alias.asname or alias.name, Binding("import", node, _pos(node), False, alias))
        return
    if isinstance(node, ast.Global):
        scope.global_decl.update(node.names)
        return
    if isinstance(node, ast.Nonlocal):
        scope.nonlocal_decl.update(node.names)
        return
    if isinstance(node, ast.NamedExpr):
        target = _binding_scope(scope)
        target.bind(node.target.id, Binding("walrus", node, _pos(node), False))
        stack.append((node.value, scope, False))
        return
    if _TYPE_ALIAS is not None and isinstance(node, _TYPE_ALIAS):
        if isinstance(node.name, ast.Name):
            scope.bind(node.name.id, Binding("typealias", node, _pos(node), False))
        tparams = getattr(node, "type_params", None) or []
        if tparams:
            tp_scope = Scope("typeparam", node, scope, scope.qn)
            _type_params(node, tp_scope)
            result.type_param_scopes[id(node)] = tp_scope
            _push_all(stack, [*_type_param_expressions(node), getattr(node, "value", None)], tp_scope)
        elif getattr(node, "value", None) is not None:
            stack.append((node.value, scope, False))
        return
    if isinstance(node, ast.Name):
        if isinstance(node.ctx, ast.Del):
            scope.bind(node.id, Binding("del", node, _pos(node), False))
        elif isinstance(node.ctx, ast.Store):
            scope.bind(node.id, Binding("assign", node, _pos(node), False))
        return
    for child in reversed(list(ast.iter_child_nodes(node))):
        stack.append((child, scope, False))


def _settle_declarations(result: ScopeTree) -> None:
    """`global` names leave the function scope (their writes rebind the module
    name); `nonlocal` names are the enclosing function's own variables."""
    root = result.root
    for scope in list(result.by_node.values()):
        if scope.kind == "module":
            continue
        for name in scope.global_decl:
            moved = scope.bindings.pop(name, None)
            if moved:
                root.global_writes.setdefault(name, []).extend(moved)
        for name in scope.nonlocal_decl:
            moved = scope.bindings.pop(name, None)
            owner = _enclosing_binder(scope, name)
            if moved and owner is not None:
                owner.bindings.setdefault(name, []).extend(moved)


def _enclosing_binder(scope: Scope, name: str) -> Optional[Scope]:
    """The nearest enclosing function scope that binds `name` (a `nonlocal`
    statement skips class scopes), or the outermost enclosing function when
    none does."""
    owner: Optional[Scope] = None
    current = scope.parent
    while current is not None:
        if current.kind == "function":
            owner = current
            if name in current.bindings:
                return current
        current = current.parent
    return owner


def first_parameter(node: ast.AST) -> Optional[str]:
    args = getattr(node, "args", None)
    if args is None:
        return None
    positional = [*args.posonlyargs, *args.args]
    return positional[0].arg if positional else None
