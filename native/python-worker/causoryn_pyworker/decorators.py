# -*- coding: utf-8 -*-
"""Which decorators keep a function bound to its own name.

`@d def f` binds `f` to `d(f)`. The call edge to `f` is verified only when
every decorator is known to return the function itself, or a wrapper that has
no frame of the workspace: the standard library entries below (checked against
the interpreter's own call trace) and a workspace decorator that provably
returns its argument. Any other decorator (an unknown name, a decorator
factory, `property`, `functools.singledispatch`, a wrapper that the workspace
defines) may replace the function, so a call that reaches the name is at most
heuristic.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, List, Optional

from .calls_util import dotted_chain
from .bindings import stable_definition
from .scopes import Scope

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

# Origins that return the decorated function itself, or a wrapper written in
# the standard library or in C (its frames are not frames of the workspace).
KEEPING = frozenset(
    {
        "staticmethod", "classmethod",
        "abc.abstractmethod", "abc.abstractclassmethod", "abc.abstractstaticmethod",
        "functools.cache", "functools.lru_cache", "functools.wraps",
        "typing.overload", "typing.final", "typing.override", "typing.no_type_check",
        "typing_extensions.overload", "typing_extensions.final", "typing_extensions.override",
        "contextlib.contextmanager", "contextlib.asynccontextmanager",
        "unittest.skip", "unittest.skipIf", "unittest.skipUnless", "unittest.expectedFailure",
        "pytest.mark.skip", "pytest.mark.skipif", "pytest.mark.xfail", "pytest.mark.parametrize",
        "pytest.mark.usefixtures", "pytest.mark.filterwarnings",
    }
)
# Origins whose call form is a factory that returns one of the keeping decorators.
KEEPING_FACTORIES = frozenset(
    {
        "functools.lru_cache", "functools.cache", "functools.wraps", "unittest.skip",
        "unittest.skipIf", "unittest.skipUnless", "pytest.mark.skip", "pytest.mark.skipif",
        "pytest.mark.xfail", "pytest.mark.parametrize", "pytest.mark.usefixtures",
        "pytest.mark.filterwarnings",
    }
)
SINGLEDISPATCH = frozenset({"functools.singledispatch", "functools.singledispatchmethod"})
_BUILTIN_DECORATORS = frozenset({"staticmethod", "classmethod", "property"})


def decorator_origin(analyzer: FileAnalyzer, expression: ast.expr, scope: Optional[Scope]) -> Optional[str]:
    """Dotted origin of a decorator name (`functools.lru_cache`), None when the
    root is not a plain import of the module or a builtin."""
    chain = dotted_chain(expression)
    if chain is None or scope is None:
        return None
    root = chain[0]
    kind, defining = scope.resolve(root)
    if kind != "global":
        return None
    module = analyzer.scopes.root if analyzer.scopes is not None else None
    if module is None:
        return None
    bindings = module.bindings.get(root, [])
    if not bindings and root not in module.global_writes:
        if root in _BUILTIN_DECORATORS and not any(star for star in module.star_imports):
            return ".".join(chain)
        return None
    if root in module.global_writes or any(binding.kind != "import" for binding in bindings):
        return None
    if len(bindings) > 1:
        # `import a.b` and `import a.c` both bind `a` to the same package.
        if not all(isinstance(b.node, ast.Import) and b.alias is not None and b.alias.asname is None for b in bindings):
            return None
    origin = analyzer.import_origins.get(root)
    if origin is None:
        return None
    return ".".join([origin, *chain[1:]])


def _returns_argument(function: ast.AST) -> bool:
    """True when every `return` of the function returns its first parameter."""
    if not isinstance(function, ast.FunctionDef) or function.decorator_list:
        return False
    positional = [*function.args.posonlyargs, *function.args.args]
    if not positional or not function.body:
        return False
    name = positional[0].arg
    if not isinstance(function.body[-1], ast.Return):
        return False
    found = False
    stack: List[Any] = list(function.body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(node, (ast.Yield, ast.YieldFrom, ast.Await)):
            return False
        if isinstance(node, ast.Return):
            if not (isinstance(node.value, ast.Name) and node.value.id == name):
                return False
            found = True
        elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)) and node.id == name:
            return False
        stack.extend(ast.iter_child_nodes(node))
    return found


def _workspace_function(analyzer: FileAnalyzer, name: str, hops: int = 0) -> Optional[ast.AST]:
    """The `def` that the module-level name `name` of `analyzer` denotes once
    its module has run (itself or, through one `from m import name`, the def of
    another workspace module); None when that is not provable."""
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    if root is None:
        return None
    if name in analyzer.module_symbols:
        if stable_definition(analyzer, root, name) is None:
            return analyzer.module_function_node(name)
        return None
    bindings = root.bindings.get(name, [])
    binding = analyzer.import_bindings.get(name)
    if hops > 0 or len(bindings) != 1 or binding is None or binding[0] != "symbol" or name in root.global_writes:
        return None
    path = analyzer.collector.module_paths.get(binding[1])
    other = analyzer.collector.analyzers.get(path) if path is not None else None
    if other is None or other is analyzer:
        return None
    return _workspace_function(other, binding[2], hops + 1)


def _workspace_identity(analyzer: FileAnalyzer, expression: ast.expr, scope: Scope) -> bool:
    """A plain `@name` whose name is a workspace function that returns its argument."""
    if not isinstance(expression, ast.Name):
        return False
    kind, _ = scope.resolve(expression.id)
    if kind != "global":
        return False
    node = _workspace_function(analyzer, expression.id)
    return node is not None and _returns_argument(node)


def replacing_decorator(analyzer: FileAnalyzer, function: ast.AST, scope: Optional[Scope]) -> Optional[str]:
    """None when every decorator of `function` keeps it; otherwise the text of
    the first decorator that may replace it. `scope` is the scope the def
    statement sits in."""
    is_class = isinstance(function, ast.ClassDef)
    for decorator in getattr(function, "decorator_list", []):
        if scope is None:
            return analyzer.render(decorator)
        is_call = isinstance(decorator, ast.Call)
        target = decorator.func if is_call else decorator
        origin = decorator_origin(analyzer, target, scope)
        if origin is not None:
            if is_call and origin in KEEPING_FACTORIES:
                continue
            if not is_call and origin in KEEPING:
                continue
            if not is_call and origin.startswith("pytest.mark."):
                continue
            if is_call and origin.startswith("pytest.mark."):
                continue
            if is_class and origin.split(".", 1)[0] not in analyzer.collector.workspace_roots():
                # A class decorator of an installed library (`attr.s`, `dataclass_json`) is
                # taken to return the class; a function decorator never gets this benefit.
                continue
        elif not is_call and _workspace_identity(analyzer, decorator, scope):
            continue
        return analyzer.render(decorator)
    return None


def singledispatch_candidates(analyzer: FileAnalyzer, function: ast.AST, scope: Optional[Scope]) -> Optional[List[str]]:
    """The qualified names of the implementations that `@name.register` adds to
    a `functools.singledispatch` function of this file; None when the function
    is not a single-dispatch function."""
    if scope is None:
        return None
    for decorator in getattr(function, "decorator_list", []):
        origin = decorator_origin(analyzer, decorator, scope)
        if origin in SINGLEDISPATCH:
            module = analyzer.scopes.root if analyzer.scopes is not None else None
            found: List[str] = []
            name = getattr(function, "name", "")
            if module is not None:
                for bindings in module.bindings.values():
                    for binding in bindings:
                        if binding.kind != "def":
                            continue
                        for item in getattr(binding.node, "decorator_list", []):
                            target = item.func if isinstance(item, ast.Call) else item
                            chain = dotted_chain(target)
                            if chain is not None and chain[0] == name:
                                found.append(f"{analyzer.module}.{binding.node.name}")
            return found
    return None
