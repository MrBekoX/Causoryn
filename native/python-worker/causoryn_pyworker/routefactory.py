# -*- coding: utf-8 -*-
"""Applications that a function builds (application factories).

`def create_app(): app = Flask(__name__); app.register_blueprint(bp); return app`
registers a blueprint on a variable that only exists inside the function. The
registration is a fact of the route graph only when all of this is read:

* it is a plain statement of the body of a top-level function F (not a branch,
  a loop, a `try`, a `with` or a nested function), made on a local name that
  one statement of that body binds, before the registration, to a
  constructor of the framework; no `return` precedes it, and the application
  is not passed to another function before it (a call to a workspace function
  that only uses its parameter as the receiver of attributes is not a pass);
* the blueprint or router is proven as at module level, through a module-level
  import or an import of F;
* F runs: a call of F is read somewhere in the request, or F is a Flask
  factory that `flask` calls without being told. `find_best_app`
  (flask/cli.py, 2.3.3 and 3.1.3) takes the module's `app` or `application`
  if it is a `Flask`, else its only `Flask` instance, else calls
  `create_app` and then `make_app` (`inspect.isfunction`, no arguments, a
  `TypeError` of the call itself is an error). A FastAPI factory has no such
  convention (`uvicorn --factory` takes any name) and needs a call.

When one of these does not hold the registration is no link and the route has
no path: `ROUTES_TO` is never emitted for a path that is not proven.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Iterator, List, NamedTuple, Optional, Set, Tuple

from .calls import _header_expressions
from .calls_util import dotted_chain
from .routegraph import (
    ADDED,
    LINK_ATTRIBUTES,
    MOUNTING_CALLEES,
    Container,
    _graph,
    _single_value,
    constructor_of,
    link_child,
    make_link,
    resolve_container,
)
from .routeresolve import declaration_in, import_origin, resolve_declaration

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer
    from .collector import RequestCollector

FACTORY_NAMES = ("create_app", "make_app")
# Attributes of an application whose write may change what a registration does.
_REWRITTEN = frozenset(
    {
        "register_blueprint", "add_url_rule", "include_router", "mount", "add_api_route", "url_map",
        "view_functions", "blueprints", "router", "routes", "route", "get", "post", "put", "patch", "delete",
    }
)
_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)
_NESTED = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)


class Site(NamedTuple):
    call: ast.Call
    scope: Any
    parent: Container
    child: Container
    index: Optional[int]  # position of the statement in the body of F, None when it is not a plain statement


def scoped_calls(analyzer: FileAnalyzer, nodes: List[ast.AST], scope: Any, top: Optional[str] = None) -> Iterator[Tuple[ast.Call, Any, Optional[str]]]:
    """(call, scope it is evaluated in, name of the top-level function around it)."""
    scopes = analyzer.scopes
    stack: List[Tuple[ast.AST, Any, Optional[str]]] = [(node, scope, top) for node in nodes]
    while stack:
        node, current, around = stack.pop()
        if isinstance(node, ast.Call):
            yield node, current, around
        inner = scopes.scope_of(node) if scopes is not None else None
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and inner is not None:
            stack.extend((child, current, around) for child in _header_expressions(node) if child is not None)
            owner = node.name if (current is scopes.root and not isinstance(node, ast.ClassDef)) else around
            stack.extend((child, inner, owner) for child in node.body)
        elif isinstance(node, ast.Lambda) and inner is not None:
            stack.extend((child, current, around) for child in [*node.args.defaults, *node.args.kw_defaults] if child)
            stack.append((node.body, inner, around))
        elif isinstance(node, _COMPREHENSIONS) and inner is not None:
            for number, generator in enumerate(node.generators):
                stack.append((generator.iter, current if number == 0 else inner, around))
                stack.extend((child, inner, around) for child in [generator.target, *generator.ifs])
            stack.extend((child, inner, around) for child in ([node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]))
        else:
            stack.extend((child, current, around) for child in ast.iter_child_nodes(node))


def _own_nodes(statements: List[ast.stmt]) -> Iterator[ast.AST]:
    """The nodes of a body that belong to its own scope (not nested definitions)."""
    stack: List[ast.AST] = list(statements)
    while stack:
        node = stack.pop()
        yield node
        if not isinstance(node, _NESTED):
            stack.extend(ast.iter_child_nodes(node))


def _only_attribute_uses(nodes: List[ast.AST], name: str, skip: Optional[ast.AST] = None, benign: Optional[Set[int]] = None) -> Optional[int]:
    """The line of the first use of `name` that is not the receiver of an
    attribute (None: there is none). A write of an attribute that registers
    something counts as a use. `benign` holds the ids of uses that are known to
    do no more than the receiver of an attribute does."""
    roots = [node for node in nodes if node is not skip]
    receivers: Set[int] = set(benign or ())
    for root in roots:
        for node in ast.walk(root):
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == name:
                if isinstance(node.ctx, (ast.Store, ast.Del)) and node.attr in _REWRITTEN:
                    return node.lineno
                receivers.add(id(node.value))
    for root in roots:
        for node in ast.walk(root):
            if isinstance(node, ast.Name) and node.id == name and isinstance(node.ctx, ast.Load) and id(node) not in receivers:
                return node.lineno
    return None


def _benign_arguments(analyzer: FileAnalyzer, scope: Any, statements: List[ast.stmt], name: str) -> Set[int]:
    """Uses of `name` as an argument of a call of a workspace function that
    only uses that parameter as the receiver of attributes."""
    found: Set[int] = set()
    for call in _own_nodes(statements):
        if not isinstance(call, ast.Call) or any(isinstance(a, ast.Starred) for a in call.args) or any(k.arg is None for k in call.keywords):
            continue
        given = [(position, None, arg) for position, arg in enumerate(call.args)] + [(None, k.arg, k.value) for k in call.keywords]
        used = [item for item in given if isinstance(item[2], ast.Name) and item[2].id == name]
        if not used:
            continue
        declaration = resolve_declaration(analyzer, scope, call.func)
        node = declaration.node if declaration is not None else None
        if declaration is None or declaration.kind != "Function" or not isinstance(node, ast.FunctionDef):
            continue
        positional = [*node.args.posonlyargs, *node.args.args]
        for position, keyword_name, argument in used:
            if position is not None:
                parameter = positional[position].arg if position < len(positional) else None
            else:
                parameter = keyword_name if keyword_name in {a.arg for a in [*node.args.args, *node.args.kwonlyargs]} else None
            if parameter is not None and _only_attribute_uses(list(node.body), parameter) is None and not any(
                isinstance(n, ast.Name) and n.id == parameter and not isinstance(n.ctx, ast.Load) for b in node.body for n in ast.walk(b)
            ):
                found.add(id(argument))
    return found


def _plain_factory(analyzer: FileAnalyzer, function: ast.AST) -> Optional[str]:
    """Why a top-level function is not a plain function that returns when it is called."""
    if not isinstance(function, ast.FunctionDef):
        return "it is not a plain def"
    if function.decorator_list:
        return "it is decorated"
    if any(isinstance(node, (ast.Yield, ast.YieldFrom)) for node in _own_nodes(function.body)):
        return "it is a generator"
    return None


def _may_be_flask(analyzer: FileAnalyzer, value: Optional[ast.AST]) -> bool:
    """True when a module-level value may be a `Flask` instance."""
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    if root is None or value is None:
        return False
    if isinstance(value, ast.Call):
        found = constructor_of(analyzer, value, root)
        if found is not None:
            return found[0] == "flask" and found[1] == "app"
        chain = dotted_chain(value.func)
        if chain is None:
            return False
        if len(chain) == 1 and chain[0] in analyzer.module_symbols:
            return True
        origin = import_origin(analyzer, root, chain[0])
        return origin is not None and origin.split(".", 1)[0] in analyzer.collector.workspace_roots()
    if isinstance(value, (ast.Name, ast.Attribute)):
        container = resolve_container(analyzer, root, value)
        return container is not None and container.framework == "flask" and container.role == "app"
    return False


def _flask_module_state(analyzer: FileAnalyzer) -> Optional[str]:
    """Why `find_best_app` of a module that declares the factory may take an
    application instead of calling the factory (None: it cannot)."""
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    if root is None:
        return "the scopes of the file could not be built"
    if root.star_imports:
        return "the module has a star import, which may bind a Flask application"
    for name in ("app", "application"):
        if name in root.bindings or name in root.global_writes:
            return f"the module binds '{name}', which find_best_app takes if it is a Flask application"
    for name, bindings in root.bindings.items():
        for binding in bindings:
            node = binding.node
            if binding.kind in ("assign", "annassign") and isinstance(node, (ast.Assign, ast.AnnAssign)) and _may_be_flask(analyzer, node.value):
                return f"the module binds '{name}' to a value that may be a Flask application"
    return None


def _flask_cli_reason(analyzer: FileAnalyzer, function: ast.FunctionDef) -> Optional[str]:
    """Why `flask` does not call this function by itself (None: it does)."""
    if function.name not in FACTORY_NAMES:
        return f"its name is not one of {', '.join(FACTORY_NAMES)}"
    declaration = declaration_in(analyzer, function.name)
    if declaration is None or declaration.node is not function:
        return "the name is not bound once, by this definition"
    args = function.args
    required = len(args.posonlyargs) + len(args.args) - len(args.defaults)
    if required > 0 or any(default is None for default in args.kw_defaults):
        return "it needs arguments, and flask calls a factory without any"
    return _flask_module_state(analyzer)


def _import_aliases(collector: RequestCollector, names: Set[str]) -> Set[str]:
    """Names that an import statement binds to something that is called one of `names` elsewhere."""
    found: Set[str] = set()
    for analyzer in list(collector.analyzers.values()):
        if analyzer.scopes is None:
            continue
        for scope in [analyzer.scopes.root, *analyzer.scopes.functions.values()]:
            for bound, bindings in scope.bindings.items():
                if any(b.kind == "import" and b.alias is not None and b.alias.name.rsplit(".", 1)[-1] in names for b in bindings):
                    found.add(bound)
    return found


def _scan(collector: RequestCollector, names: Set[str]) -> List[Tuple[Any, ast.Call, Any]]:
    """One walk over the calls of the request: it records the top-level
    functions of `names` that are called outside their own body, the
    `add_api_route` and `add_url_rule` calls, and returns the calls of a
    mounting callee."""
    graph = _graph(collector)
    called = graph.called
    mounting: List[Tuple[Any, ast.Call, Any]] = []
    names = names | _import_aliases(collector, names)
    for analyzer in list(collector.analyzers.values()):
        if analyzer.scopes is None:
            continue
        for call, scope, around in scoped_calls(analyzer, list(analyzer.tree.body), analyzer.scopes.root):  # type: ignore[attr-defined]
            chain = dotted_chain(call.func)
            if chain is None:
                continue
            if chain[-1] in MOUNTING_CALLEES:
                mounting.append((analyzer, call, scope))
            if isinstance(call.func, ast.Attribute) and chain[-1] in ADDED:
                graph.added.append((analyzer, call, scope))
            if chain[-1] in names:
                target = resolve_declaration(analyzer, scope, call.func)
                if target is not None and target.kind == "Function" and not (target.analyzer is analyzer and target.name == around):
                    called.add((target.analyzer.path, target.name))
    return mounting


def _sites(analyzer: FileAnalyzer, function: ast.FunctionDef, scope: Any) -> List[Site]:
    direct = {id(stmt.value): index for index, stmt in enumerate(function.body) if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call)}
    found: List[Site] = []
    for call, inner, _ in scoped_calls(analyzer, list(function.body), scope):
        func = call.func
        if not (isinstance(func, ast.Attribute) and func.attr in LINK_ATTRIBUTES):
            continue
        parent = resolve_container(analyzer, inner, func.value)
        if parent is None or not parent.local or not isinstance(func.value, ast.Name):
            continue
        if parent.key != (analyzer.path, f"{scope.qn}.{func.value.id}"):
            continue
        child = link_child(analyzer, inner, call)
        if child is not None:
            found.append(Site(call, inner, parent, child, direct.get(id(call)) if inner is scope else None))
    return found


def before_problem(
    analyzer: FileAnalyzer, function: ast.FunctionDef, scope: Any, name: str, index: int, escapes: bool, call: Optional[ast.Call] = None
) -> Optional[str]:
    """Why the statement `index` of the body may be skipped, or may not see
    the application `name` that the body binds (None: it is always run, on it)."""
    assigned = _single_value(analyzer, scope, name)
    binding = scope.bindings[name][0].node if assigned is not None else None
    position = next((i for i, stmt in enumerate(function.body) if stmt is binding), None)
    if position is None or position >= index:
        return f"the application '{name}' is not bound by a statement of the body before the registration"
    before = function.body[:index]
    if any(isinstance(node, ast.Return) for node in _own_nodes(before)):
        return "a return statement may leave the function before the registration"
    if not escapes or call is None:
        return None
    others = [stmt for stmt in before if stmt is not binding] + [*call.args, *(k.value for k in call.keywords)]
    benign = _benign_arguments(analyzer, scope, before, name)
    line = _only_attribute_uses(others, name, benign=benign)
    if line is not None:
        return f"the application '{name}' is passed on (line {line}) before the registration"
    return None


def factory_problem(analyzer: FileAnalyzer, function: ast.FunctionDef, framework: str) -> Optional[str]:
    """Why the function may never run (None: a call is read, or flask calls it)."""
    why_not = _plain_factory(analyzer, function)
    if why_not is not None:
        return f"{function.name}() cannot be read as a factory: {why_not}"
    if (analyzer.path, function.name) in _graph(analyzer.collector).called:
        return None
    if framework != "flask":
        return f"{function.name}() is not called in the request"
    reason = _flask_cli_reason(analyzer, function)
    return None if reason is None else f"{function.name}() is not called in the request and flask does not call it by itself: {reason}"


def _has_added(function: ast.AST) -> bool:
    return any(
        isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call) and isinstance(stmt.value.func, ast.Attribute)
        and stmt.value.func.attr in ADDED
        for stmt in getattr(function, "body", [])
    )


def _served_by_assignment(analyzer: FileAnalyzer, scope: Any, name: ast.Name, depth: int = 0) -> List[Any]:
    """The containers that the call assigned to `name` (one assignment) serves."""
    kind, defining = scope.resolve(name.id)
    value = _single_value(analyzer, defining, name.id) if kind in ("local", "free", "global") and defining is not None else None
    return _served_containers(analyzer, defining, value, depth + 1) if isinstance(value, ast.Call) else []


def _served_containers(analyzer: FileAnalyzer, scope: Any, expression: ast.AST, depth: int = 0) -> List[Any]:
    """The containers that a value denotes when it is passed on: a name that denotes
    one, a name that one assignment binds to a call, or a call of a workspace function
    that returns one (`return app`, or the result of another such call; a few hops).
    A factory-built application that a mount takes is served below a path that the
    worker does not read."""
    if depth > 3 or scope is None:
        return []
    if isinstance(expression, ast.Name):
        container = resolve_container(analyzer, scope, expression)
        if container is not None:
            return [container]
        return _served_by_assignment(analyzer, scope, expression, depth)
    if not isinstance(expression, ast.Call):
        return []
    target = resolve_declaration(analyzer, scope, expression.func)
    if target is None or target.kind != "Function" or target.analyzer.scopes is None:
        return []
    found: List[Any] = []
    for function in target.analyzer.tree.body:  # type: ignore[attr-defined]
        if not isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)) or function.name != target.name:
            continue
        inner = target.analyzer.scopes.scope_of(function)
        for node in _own_nodes(function.body):
            if isinstance(node, ast.Return) and node.value is not None:
                found.extend(_served_containers(target.analyzer, inner, node.value, depth + 1))
    return found


def collect_factory_links(collector: RequestCollector) -> None:
    """Links of the registrations that application factories make, once every
    module-level container and link is known."""
    graph = _graph(collector)
    frameworks = {"flask", "fastapi", "starlette"}
    if not any(o.split(".", 1)[0] in frameworks for a in collector.analyzers.values() for o in a.import_origins.values()):
        return  # no constructor of a framework can be proven: nothing to read
    plan: List[Tuple[FileAnalyzer, ast.FunctionDef, Any, List[Site]]] = []
    for analyzer in list(collector.analyzers.values()):
        if analyzer.scopes is None:
            continue
        for function in analyzer.tree.body:  # type: ignore[attr-defined]
            scope = analyzer.scopes.scope_of(function) if isinstance(function, (ast.FunctionDef, ast.AsyncFunctionDef)) else None
            sites = _sites(analyzer, function, scope) if scope is not None else []  # type: ignore[arg-type]
            if sites:
                plan.append((analyzer, function, scope, sites))  # type: ignore[arg-type]
    names = {function.name for _, function, _, _ in plan}
    for analyzer in list(collector.analyzers.values()):
        names.update(s.name for s in analyzer.tree.body if isinstance(s, ast.FunctionDef) and _has_added(s))  # type: ignore[attr-defined]
    mounting = _scan(collector, names)
    proven: Set[int] = set()
    for analyzer, function, scope, sites in plan:
        problem = factory_problem(analyzer, function, sites[0].parent.framework)
        for site in sites:
            reason = None if site.index is not None else "the registration is not a plain statement of the body"
            reason = reason or problem
            if reason is None:
                reason = before_problem(analyzer, function, scope, site.call.func.value.id, site.index or 0, True, site.call)  # type: ignore[attr-defined]
            link = make_link(analyzer, site.call, site.parent, site.child) if reason is None else None
            if reason is None and link is None:
                reason = "an option of the registration is not readable"
            if link is not None:
                graph.links.setdefault(site.child.key, []).append(link)
                proven.add(id(site.call))
            else:
                graph.capped.setdefault(site.child.key, f"its registration in {function.name}() is not proven to run: {reason}")
    # A local application that a mounting callee takes serves unknown paths.
    for analyzer, call, scope in mounting:
        if id(call) in proven:
            continue
        callee = dotted_chain(call.func) or [""]
        for argument in [*call.args, *(item.value for item in call.keywords)]:
            for name in ast.walk(argument):
                container = resolve_container(analyzer, scope, name) if isinstance(name, ast.Name) else None
                if container is not None and container.local:
                    graph.escaped[container.key] = f"it is passed to {callee[-1]}() (line {call.lineno})"
                # The result of a factory call (or a name bound to one) is served below a path
                # that is not read: the application it returns is escaped, a module-level one too.
                served = _served_containers(analyzer, scope, name) if isinstance(name, ast.Call) else (
                    _served_by_assignment(analyzer, scope, name) if isinstance(name, ast.Name) else []
                )
                for container in served:
                    graph.escaped.setdefault(container.key, f"it is returned to {callee[-1]}() (line {call.lineno})")
