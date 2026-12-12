# -*- coding: utf-8 -*-
"""The route graph of a request: which application serves a decorated handler
and under which path.

A decorator `@router.get("/x")` registers the handler on `router`; the path
the application serves is only known after every prefix on the way up is
applied, by the rule of the framework itself:

* FastAPI (`fastapi/routing.py`): `APIRouter(prefix=P)` stores `P + path`;
  `parent.include_router(child, prefix=X)` serves `parent.prefix + X + path`;
  `app.mount(M, sub)` serves `M.rstrip("/") + path`.
* Flask (`flask/sansio/blueprints.py`): a blueprint's rules are joined with
  its effective prefix, `"/".join((prefix.rstrip("/"), rule.lstrip("/")))`
  (the prefix itself for an empty rule); the effective prefix is the
  `url_prefix` given to `register_blueprint`, else the blueprint's own; a
  nested blueprint's prefix is joined to its parent's effective prefix.

A container (an application, a router, a blueprint) is the module-level
variable that a single assignment binds to the framework's constructor, or a
`Flask(...)`/`FastAPI(...)` variable local to a function. A route is emitted
only when the whole chain is read: the carrier is such a container, every
registration on the way is a plain statement of a module body and every
prefix is a string literal. A router or blueprint that nothing registers
serves no route; an application that is mounted somewhere unreadable (a
`Mount(...)` or `DispatcherMiddleware(...)` argument, a conditional `mount`)
serves unknown paths. In all other cases no route is emitted and a warning
says why.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, NamedTuple, Optional, Set, Tuple

from .calls_util import dotted_chain
from .decorators import decorator_origin
from .routemounts import under_mount, wsgi_wrap
from .routeresolve import import_origin

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer
    from .collector import RequestCollector

UNREAD = object()  # a prefix or option that the worker cannot read
MAX_DEPTH = 8
MAX_HOPS = 4
_CONSTRUCTORS = {
    "fastapi.FastAPI": ("fastapi", "app"),
    "fastapi.applications.FastAPI": ("fastapi", "app"),
    "fastapi.APIRouter": ("fastapi", "router"),
    "fastapi.routing.APIRouter": ("fastapi", "router"),
    "flask.Flask": ("flask", "app"),
    "flask.app.Flask": ("flask", "app"),
    "flask.Blueprint": ("flask", "router"),
    "flask.blueprints.Blueprint": ("flask", "router"),
    "starlette.applications.Starlette": ("starlette", "app"),
}
ASGI = frozenset({"fastapi", "starlette"})
ADDED = {
    "add_api_route": frozenset({"fastapi"}),
    "add_url_rule": frozenset({"flask"}),
    "add_route": frozenset({"starlette", "fastapi"}),
}  # routes registered by a call (routeadd.py)
LINK_ATTRIBUTES = {"include_router": "include", "register_blueprint": "register", "mount": "mount"}
# Callees that serve an application below a path of their own.
MOUNTING_CALLEES = frozenset({"Mount", "Host", "DispatcherMiddleware", "WSGIMiddleware", "mount"})


class Container(NamedTuple):
    framework: str
    role: str  # "app" | "router"
    key: Tuple[str, str]
    own_prefix: Any  # str, None (Flask: no url_prefix) or UNREAD
    analyzer: Any
    local: bool


class Link(NamedTuple):
    parent: Tuple[str, str]
    child: Tuple[str, str]
    kind: str  # "include" | "register" | "mount"
    value: Any  # include prefix / url_prefix / mount path: str, None or UNREAD
    position: Tuple[str, int]


class RouteGraph:
    def __init__(self) -> None:
        self.containers: Dict[Tuple[str, str], Container] = {}
        self.links: Dict[Tuple[str, str], List[Link]] = {}  # by child key
        self.escaped: Dict[Tuple[str, str], str] = {}
        # `X.wsgi_app = DispatcherMiddleware(X.wsgi_app, {...})` (routemounts.py): by call id, and the
        # literal mount keys that shadow paths of the application X, by container.
        self.wrapped: Dict[int, Tuple[Any, ...]] = {}
        self.shadows: Dict[Tuple[str, str], List[str]] = {}
        self.factory_values: Dict[str, List[Any]] = {}  # routefactory.py: functions mentioned as values, by module
        self.stores: Dict[Tuple[str, int, str], List[Tuple[Any, ast.AST]]] = {}  # routefactory.py: values stored into a container name, by (module, scope, name)
        self.expanded: Dict[Tuple[str, int], List[Any]] = {}  # routefactory.py: the containers of those functions, by (module, depth); one mount walk
        # Why a registration of a child is not a link (a factory that may not run, ...).
        self.capped: Dict[Tuple[str, str], str] = {}
        self.added: List[Any] = []  # (analyzer, call, scope) of the add_api_route / add_url_rule / add_route calls
        self.starlette_ctors: List[Tuple[Any, Container, ast.Call, Any]] = []  # Starlette(routes=[...]) constructors
        self.called: Set[Tuple[str, str]] = set()  # top-level functions that the request calls
        self.attribute_stores: Optional[Dict[str, Set[str]]] = None  # name -> attributes written on it (routeadd.py)
        self.candidates: List[Tuple[Any, ast.AST, str, str, ast.Call]] = []


def _graph(collector: RequestCollector) -> RouteGraph:
    if collector.route_graph is None:
        collector.route_graph = RouteGraph()
    return collector.route_graph


def literal(node: Optional[ast.AST]) -> Any:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    return UNREAD


def keyword(call: ast.Call, name: str) -> Tuple[bool, Optional[ast.expr]]:
    """(present, value); a `**mapping` or a starred argument makes every option unreadable."""
    for item in call.keywords:
        if item.arg == name:
            return True, item.value
    return False, None


def _opaque(call: ast.Call) -> bool:
    return any(item.arg is None for item in call.keywords) or any(isinstance(a, ast.Starred) for a in call.args)


def _own_prefix(framework: str, role: str, call: ast.Call) -> Any:
    if role == "app" and framework == "fastapi":
        return ""
    if role == "app":
        return None
    if _opaque(call):
        return UNREAD
    if framework == "fastapi":
        present, value = keyword(call, "prefix")
        if not present:
            return ""
        text = literal(value)
        if text is UNREAD or (text and (not text.startswith("/") or text.endswith("/"))):
            return UNREAD
        return text
    if len(call.args) > 2:
        return UNREAD
    present, value = keyword(call, "url_prefix")
    return literal(value) if present else None


def constructor_of(analyzer: FileAnalyzer, value: Optional[ast.AST], scope: Any) -> Optional[Tuple[str, str, ast.Call]]:
    if not isinstance(value, ast.Call):
        return None
    origin = decorator_origin(analyzer, value.func, scope)
    found = _CONSTRUCTORS.get(origin or "")
    return (found[0], found[1], value) if found else None


def _single_value(analyzer: FileAnalyzer, scope: Any, name: str) -> Optional[ast.AST]:
    """The value of the one direct assignment that binds `name` in `scope`."""
    bindings = scope.bindings.get(name, [])
    if len(bindings) != 1 or name in getattr(scope, "global_writes", {}):
        return None
    node = bindings[0].node
    if bindings[0].kind in ("assign", "annassign") and isinstance(node, (ast.Assign, ast.AnnAssign)):
        if isinstance(node, ast.Assign) and not (len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)):
            return None
        return node.value
    return None


def collect_containers(analyzer: FileAnalyzer) -> None:
    """Registers the module-level containers of a file (and the local
    applications of its functions)."""
    scopes = analyzer.scopes
    if scopes is None:
        return
    graph = _graph(analyzer.collector)
    for name in list(scopes.root.bindings):
        found = constructor_of(analyzer, _single_value(analyzer, scopes.root, name), scopes.root)
        if found is not None:
            framework, role, call = found
            key = (analyzer.path, name)
            container = Container(framework, role, key, _own_prefix(framework, role, call), analyzer, False)
            graph.containers[key] = container
            if framework == "starlette":
                graph.starlette_ctors.append((analyzer, container, call, scopes.root))


def _dotted_target(analyzer: FileAnalyzer, scope: Any, expression: ast.AST) -> Optional[Tuple[str, str]]:
    """(module file, attribute) that a name or `module.attr` expression names
    through the imports of the file (or of the function that owns the name)."""
    chain = dotted_chain(expression)
    if chain is None or scope is None:
        return None
    origin = import_origin(analyzer, scope, chain[0])
    if origin is None:
        return None
    return _follow(analyzer.collector, ".".join([origin, *chain[1:]]), MAX_HOPS, analyzer.path)


def _follow(
    collector: RequestCollector, dotted: str, hops: int, from_path: Optional[str] = None
) -> Optional[Tuple[str, str]]:
    parts = dotted.split(".")
    for cut in range(len(parts) - 1, 0, -1):
        path = collector.resolve_module_path(".".join(parts[:cut]), from_path)
        if path is None or cut != len(parts) - 1:
            continue
        name = parts[cut]
        if (path, name) in _graph(collector).containers:
            return path, name
        origin = collector.file_origins.get(path, {}).get(name)
        if origin is not None and hops > 0:
            return _follow(collector, origin, hops - 1, path)
        return None
    return None


def resolve_container(analyzer: FileAnalyzer, scope: Any, expression: ast.AST) -> Optional[Container]:
    """The container a carrier expression denotes at a site of `scope`."""
    graph = _graph(analyzer.collector)
    if isinstance(expression, ast.Name) and scope is not None:
        kind, defining = scope.resolve(expression.id)
        imported = kind in ("local", "free") and import_origin(analyzer, scope, expression.id) is not None
        if kind in ("local", "free") and defining is not None and defining.kind == "function" and not imported:
            found = constructor_of(analyzer, _single_value(analyzer, defining, expression.id), defining)
            if found is None or found[1] != "app":
                return None
            key = (analyzer.path, f"{defining.qn}.{expression.id}")
            return graph.containers.setdefault(
                key, Container(found[0], "app", key, _own_prefix(found[0], "app", found[2]), analyzer, True)
            )
        if kind == "global" and analyzer.scopes is not None:
            key = (analyzer.path, expression.id)
            if key in graph.containers:
                return graph.containers[key]
    target = _dotted_target(analyzer, scope, expression)
    return graph.containers.get(target) if target is not None else None


def link_child(analyzer: FileAnalyzer, scope: Any, call: ast.Call) -> Optional[Container]:
    """The router, blueprint or application that an `include_router`,
    `register_blueprint` or `mount` call at a site of `scope` takes."""
    func = call.func
    assert isinstance(func, ast.Attribute)
    kind = LINK_ATTRIBUTES[func.attr]
    index = 1 if kind == "mount" else 0
    present, value = keyword(call, {"include": "router", "register": "blueprint", "mount": "app"}[kind])
    argument = value if present else (call.args[index] if len(call.args) > index else None)
    return resolve_container(analyzer, scope, argument) if argument is not None else None


def make_link(analyzer: FileAnalyzer, call: ast.Call, parent: Container, child: Container) -> Optional[Link]:
    """The link that the call makes (None when the framework or an option cannot be read)."""
    func = call.func
    assert isinstance(func, ast.Attribute)
    kind = LINK_ATTRIBUTES[func.attr]
    same = parent.framework == child.framework or (kind == "mount" and {parent.framework, child.framework} <= ASGI)
    if not same or _opaque(call):
        return None
    if kind == "mount":
        text = literal(call.args[0] if call.args else keyword(call, "path")[1])
        option: Any = text if text is UNREAD or text == "" or text.startswith("/") else UNREAD
    elif kind == "include":
        present, prefix = keyword(call, "prefix")
        text = literal(prefix) if present else ""
        option = text if text is UNREAD or not text or (text.startswith("/") and not text.endswith("/")) else UNREAD
    else:
        present, prefix = keyword(call, "url_prefix")
        option = literal(prefix) if present else None
    return Link(parent.key, child.key, kind, option, (analyzer.path, call.lineno))


def _link_from_call(analyzer: FileAnalyzer, call: ast.Call, direct: bool) -> None:
    func = call.func
    if not (isinstance(func, ast.Attribute) and func.attr in LINK_ATTRIBUTES) or analyzer.scopes is None:
        return
    graph = _graph(analyzer.collector)
    root = analyzer.scopes.root
    parent = resolve_container(analyzer, root, func.value)
    child = link_child(analyzer, root, call)
    if child is None:
        return
    link = make_link(analyzer, call, parent, child) if parent is not None and direct else None
    if link is None:
        if LINK_ATTRIBUTES[func.attr] == "mount":
            graph.escaped[child.key] = f"it is mounted by a statement that is not read (line {call.lineno})"
        return
    graph.links.setdefault(child.key, []).append(link)


def serves_itself(analyzer: FileAnalyzer, scope: Any, call: ast.Call) -> Optional[ast.expr]:
    """The first argument of a `DispatcherMiddleware` call that is stored back into
    `X.wsgi_app` of a Flask application X (None: no such call). X stays served at its
    own paths, so the argument escapes nothing; the literal mount keys shadow some of
    them, and keys that are not literal leave X unreadable."""
    wrapped = _graph(analyzer.collector).wrapped.get(id(call))
    container = resolve_container(analyzer, scope, wrapped[0]) if wrapped is not None else None
    if wrapped is None or container is None or container.framework != "flask":
        return None
    graph = _graph(analyzer.collector)
    if wrapped[2] is None:
        graph.escaped[container.key] = f"its wsgi_app is wrapped in DispatcherMiddleware() with mounts that are not literal (line {call.lineno})"
    else:
        graph.shadows.setdefault(container.key, []).extend(wrapped[2])
    return wrapped[3]


def collect_links(analyzer: FileAnalyzer) -> None:
    """Links (`include_router`, `register_blueprint`, `mount`) of a file, and
    the applications that a mounting callee takes as an argument."""
    scopes = analyzer.scopes
    if scopes is None:
        return
    graph = _graph(analyzer.collector)
    direct_calls: Set[int] = set()
    for statement in analyzer.tree.body:  # type: ignore[attr-defined]
        if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
            direct_calls.add(id(statement.value))
    stack: List[ast.AST] = [analyzer.tree]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.Assign):
            wrapped = wsgi_wrap(node)
            if wrapped is not None:
                graph.wrapped[id(wrapped[1])] = wrapped
        if isinstance(node, ast.Call):
            _link_from_call(analyzer, node, id(node) in direct_calls)
            callee = dotted_chain(node.func)
            if callee is not None and callee[-1] in MOUNTING_CALLEES and not (
                isinstance(node.func, ast.Attribute) and node.func.attr in LINK_ATTRIBUTES
            ):
                served = serves_itself(analyzer, scopes.root, node)
                for argument in [*node.args, *(item.value for item in node.keywords)]:
                    if argument is served:
                        continue
                    for inner in ast.walk(argument):
                        if isinstance(inner, ast.Name):
                            container = resolve_container(analyzer, scopes.root, inner)
                            if container is not None:
                                graph.escaped[container.key] = f"it is passed to {callee[-1]}() (line {node.lineno})"
        stack.extend(ast.iter_child_nodes(node))


def _join_flask(prefix: Optional[str], rule: str) -> str:
    if prefix is None:
        return rule
    return "/".join((prefix.rstrip("/"), rule.lstrip("/"))) if rule else prefix


def _flask_prefixes(graph: RouteGraph, link: Link, depth: int) -> Optional[List[Optional[str]]]:
    """Effective url prefixes under which the child of `link` is served."""
    child = graph.containers[link.child]
    parent = graph.containers.get(link.parent)
    if parent is None or depth > MAX_DEPTH:
        return None
    own = link.value if link.value is not None else child.own_prefix
    if own is UNREAD:
        return None
    if parent.role == "app":
        return [own]
    found: List[Optional[str]] = []
    for upper in graph.links.get(parent.key, []):
        if upper.kind != "register":
            continue
        for above in _flask_prefixes(graph, upper, depth + 1) or []:
            if above is not None and own is not None:
                found.append(above.rstrip("/") + "/" + own.lstrip("/"))
            else:
                found.append(own if own is not None else above)
    return found


def paths_of(graph: RouteGraph, key: Tuple[str, str], rule: str) -> Tuple[List[str], Optional[str]]:
    """(paths the application serves for a rule registered on `key`, why none is known)."""
    container = graph.containers[key]
    if key in graph.escaped:
        return [], graph.escaped[key]
    if container.own_prefix is UNREAD:
        return [], "a prefix of the router is not a string literal"
    if container.framework == "flask":
        return _unshadowed(graph, container, *_flask_paths(graph, container, rule))
    path = container.own_prefix + rule if container.role == "router" else rule
    return _fastapi_paths(graph, key, path, 0)


def _flask_roots(graph: RouteGraph, key: Tuple[str, str], depth: int = 0) -> Set[Tuple[str, str]]:
    """The applications that serve a blueprint (the ones its registrations reach)."""
    container = graph.containers.get(key)
    if container is None or depth > MAX_DEPTH:
        return set()
    if container.role == "app":
        return {key}
    found: Set[Tuple[str, str]] = set()
    for link in graph.links.get(key, []):
        if link.kind == "register":
            found |= _flask_roots(graph, link.parent, depth + 1)
    return found


def _unshadowed(graph: RouteGraph, container: Container, found: List[str], reason: Optional[str]) -> Tuple[List[str], Optional[str]]:
    """Drop the paths that a mount key of a wrapped `wsgi_app` shadows (routemounts.py)."""
    keys = [k for root in sorted(_flask_roots(graph, container.key)) for k in graph.shadows.get(root, [])]
    if not keys or not found:
        return found, reason
    kept = [path for path in found if not under_mount(path, keys)]
    return kept, None if kept else "a mount of DispatcherMiddleware() serves every path of it"


def _fastapi_paths(graph: RouteGraph, key: Tuple[str, str], path: str, depth: int) -> Tuple[List[str], Optional[str]]:
    """`path` already carries the prefix of the router `key`."""
    container = graph.containers[key]
    if depth > MAX_DEPTH:
        return [], "the chain of includes is too deep"
    if key in graph.escaped:
        return [], graph.escaped[key]
    links = graph.links.get(key, [])
    mounts = [link for link in links if link.kind == "mount"]
    if container.role == "app" and not mounts:
        return [path], None
    found: List[str] = []
    reason: Optional[str] = None
    for link in mounts + [link for link in links if link.kind == "include"]:
        parent = graph.containers[link.parent]
        if link.value is UNREAD or parent.own_prefix is UNREAD:
            reason = "a prefix of an include or mount is not a string literal"
            continue
        if link.kind == "mount":
            above = link.value.rstrip("/") + path
        else:
            above = (parent.own_prefix if parent.role == "router" else "") + link.value + path
        more, why = _fastapi_paths(graph, link.parent, above, depth + 1)
        found.extend(more)
        reason = reason or why
    if not found and reason is None:
        reason = graph.capped.get(key, "the router is never included")
    return found, None if found else reason


def _flask_paths(graph: RouteGraph, container: Container, rule: str) -> Tuple[List[str], Optional[str]]:
    if container.role == "app":
        return [rule], None
    found: List[str] = []
    reason: Optional[str] = None
    for link in graph.links.get(container.key, []):
        if link.kind != "register":
            continue
        prefixes = _flask_prefixes(graph, link, 0)
        if prefixes is None:
            reason = "a url_prefix is not a string literal"
            continue
        found.extend(_join_flask(prefix, rule) for prefix in prefixes)
    if not found and reason is None:
        reason = graph.capped.get(container.key, "the blueprint is never registered")
    return found, None if found else reason
