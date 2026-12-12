# -*- coding: utf-8 -*-
"""Routes that a call registers: FastAPI `add_api_route` and Flask `add_url_rule`.

`@router.api_route(path, methods=...)` of FastAPI is `add_api_route(path, fn,
methods=...)` (`fastapi/routing.py`): the methods default to `["GET"]` and the
router adds its prefix. `add_url_rule(rule, endpoint, view_func, **options)` of
Flask (`flask/sansio/scaffold.py`, `app.py`, `views.py`) serves `methods` of
the options, else the `methods` attribute of the view function, else GET; the
view that `Cls.as_view(name)` returns carries `Cls.methods`, which the
metaclass of `MethodView` sets to the upper-cased names of the HTTP methods
that the class (or a base) has, and the handler of a method is the function
the class has under that name (`dispatch_request` of a `View`).

Only literal arguments are read, in a plain statement of a module body or of a
factory, with a view that is a plain workspace function or a literal
`as_view` of a workspace class whose base is `MethodView` or `View` and whose
body does not set `methods`, `decorators` or `provide_automatic_options`.
Anything else gives a warning and no endpoint.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Set, Tuple

from .decorators import decorator_origin, replacing_decorator
from .protocol import MAX_ROUTE_METHODS, bounded_name, bounded_text, escape_lone_surrogates
from .routefactory import before_problem, factory_problem
from .routegraph import ADDED, _graph, _opaque, _single_value, keyword, paths_of, resolve_container
from .routeresolve import Declaration, resolve_declaration

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer
    from .collector import RequestCollector

HTTP_FUNCTIONS = ("get", "post", "head", "options", "delete", "put", "trace", "patch")
_VIEW_BASES = {"flask.views.MethodView": "method", "flask.views.View": "plain"}
_VIEW_SETTINGS = frozenset({"methods", "decorators", "provide_automatic_options"})


def method_names(analyzer: FileAnalyzer, scope: Any, node: Optional[ast.AST], hops: int = 2) -> Optional[List[str]]:
    """The strings of a literal list, tuple or set, or of the module constant that holds one."""
    if isinstance(node, ast.Name) and hops > 0 and scope is not None and analyzer.scopes is not None:
        kind, defining = scope.resolve(node.id)
        owner = analyzer.scopes.root if kind == "global" else defining
        value = _single_value(analyzer, owner, node.id) if owner is not None else None
        return method_names(analyzer, scope, value, hops - 1) if value is not None else None
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        names: List[str] = []
        for element in node.elts:
            if not (isinstance(element, ast.Constant) and isinstance(element.value, str)):
                return None
            names.append(element.value)
        return names
    return None


def registered_late(collector: RequestCollector, key: Any, path: str, line: int, depth: int = 0) -> bool:
    """True when an include or registration of the chain precedes the handler
    in its file: a router copies its routes when it is included (FastAPI
    before 0.165), so a later decorator does not reach the table."""
    graph = _graph(collector)
    for link in graph.links.get(key, []):
        if (link.position[0] == path and link.position[1] < line) or (
            depth < 8 and registered_late(collector, link.parent, path, line, depth + 1)
        ):
            return True
    return False


def emit_endpoints(
    analyzer: FileAnalyzer,
    node: ast.AST,
    paths: List[str],
    handlers: List[Tuple[str, Dict[str, Any], str]],
    label: str,
    resolution: str = "verified",
    ambiguity: Optional[Dict[str, Any]] = None,
) -> None:
    """One Endpoint and one ROUTES_TO edge per path and (verb, handler)."""
    for path in paths:
        # The literal path is copied into every Endpoint: escape lone surrogates and bound it.
        path = bounded_name(escape_lone_surrogates(path))
        for verb, handler_ref, handler_qn in handlers:
            endpoint_qn = f"{verb} {path}"
            analyzer.collector.add_node("Endpoint", endpoint_qn, analyzer.path, attributes={"method": verb, "path": path})
            if resolution == "verified":
                rationale = f"ROUTES_TO: {label} is bound to handler {handler_qn} (verified)."
            else:
                why = (ambiguity or {}).get("reason", "route binding is not proven across versions")
                rationale = f"ROUTES_TO: {label} may bind handler {handler_qn} ({resolution}): {why}."
            analyzer.collector.add_route(
                analyzer.ref("Endpoint", endpoint_qn),
                handler_ref,
                analyzer.evidence("route-attribute", node, rationale),
                resolution=resolution,
                ambiguity=ambiguity,
            )


def _verb_list(analyzer: FileAnalyzer, scope: Any, call: ast.Call, positional_index: Optional[int] = None) -> Optional[List[str]]:
    present, value = keyword(call, "methods")
    if not present and positional_index is not None and len(call.args) > positional_index:
        present, value = True, call.args[positional_index]
    if not present or (isinstance(value, ast.Constant) and value.value is None):
        return ["GET"]
    names = method_names(analyzer, scope, value)
    verbs: List[str] = []
    for name in names or []:
        verb = bounded_text(escape_lone_surrogates(name.strip().upper()))
        if verb and verb not in verbs:
            verbs.append(verb)
    return verbs or None


def _argument(call: ast.Call, position: int, name: str) -> Optional[ast.expr]:
    present, value = keyword(call, name)
    if present:
        return value
    return call.args[position] if len(call.args) > position else None


def _member(declaration: Declaration, name: str) -> Optional[Tuple[str, str]]:
    return declaration.analyzer.class_members.get(declaration.qualified, {}).get(name)


def _class_view(declaration: Declaration) -> Tuple[List[Tuple[str, Tuple[str, str]]], Optional[str]]:
    """(HTTP method, (kind, qualified name) of its handler) of a view class, or why not."""
    node = declaration.node
    analyzer = declaration.analyzer
    assert isinstance(node, ast.ClassDef) and analyzer.scopes is not None
    scope = analyzer.scopes.classes.get(declaration.qualified)
    if scope is None or node.decorator_list or node.keywords or len(node.bases) != 1:
        return [], "the view class is decorated, has a keyword or has other than one base class"
    mode = _VIEW_BASES.get(decorator_origin(analyzer, node.bases[0], analyzer.scopes.root) or "")
    if mode is None:
        return [], "the base class of the view is not flask.views.MethodView or flask.views.View"
    if any(name in scope.bindings for name in _VIEW_SETTINGS):
        return [], "the view class sets methods, decorators or provide_automatic_options"
    found: List[Tuple[str, Tuple[str, str]]] = []
    for name in HTTP_FUNCTIONS:
        bindings = scope.bindings.get(name, [])
        if not bindings:
            continue
        member = _member(declaration, name)
        if len(bindings) != 1 or bindings[0].kind != "def" or member is None or replacing_decorator(analyzer, bindings[0].node, scope):
            return [], f"the view class binds '{name}' other than by one plain def"
        found.append((name.upper(), member))
    if mode == "method":
        if "dispatch_request" in scope.bindings:
            return [], "the view class overrides dispatch_request"
        return found, None if found else "the view class defines no HTTP method"
    dispatch = scope.bindings.get("dispatch_request", [])
    member = _member(declaration, "dispatch_request")
    if found or len(dispatch) != 1 or dispatch[0].kind != "def" or member is None or replacing_decorator(analyzer, dispatch[0].node, scope):
        return [], "the view class is not a View with one plain dispatch_request"
    return [("GET", member)], None


def _stores(collector: RequestCollector) -> Dict[str, Set[str]]:
    """name -> attributes that a statement of the request writes on that name
    (`name.attr = ...`, `setattr(name, ...)`; a computed attribute name is "*")."""
    graph = _graph(collector)
    if graph.attribute_stores is None:
        found: Dict[str, Set[str]] = {}
        for analyzer in list(collector.analyzers.values()):
            for node in ast.walk(analyzer.tree):
                if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)) and isinstance(node.value, ast.Name):
                    found.setdefault(node.value.id, set()).add(node.attr)
                elif isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ("setattr", "delattr") and len(node.args) >= 2:
                    target, attribute = node.args[0], node.args[1]
                    if isinstance(target, ast.Name):
                        found.setdefault(target.id, set()).add(attribute.value if isinstance(attribute, ast.Constant) and isinstance(attribute.value, str) else "*")
        graph.attribute_stores = found
    return graph.attribute_stores


def _written(collector: RequestCollector, name: str, attributes: Set[str]) -> bool:
    written = _stores(collector).get(name, set())
    return "*" in written or bool(written & attributes)


def _flask_handlers(
    analyzer: FileAnalyzer, scope: Any, call: ast.Call
) -> Tuple[List[Tuple[str, Dict[str, Any], str]], Optional[str]]:
    """(verb, handler ref, handler qualified name) of an `add_url_rule` call, or why not."""
    view = _argument(call, 2, "view_func")
    if view is None:
        return [], "the call has no view_func"
    explicit = keyword(call, "methods")[0]
    if isinstance(view, ast.Call) and isinstance(view.func, ast.Attribute) and view.func.attr == "as_view":
        declaration = resolve_declaration(analyzer, scope, view.func.value)
        if declaration is None or declaration.kind != "Class" or _opaque(view) or not (view.args or keyword(view, "name")[0]):
            return [], "the view is not a literal as_view of a class of the request"
        if explicit:
            return [], "methods is given together with a class view"
        if _written(analyzer.collector, declaration.name, {*HTTP_FUNCTIONS, *_VIEW_SETTINGS, "dispatch_request"}):
            return [], "an attribute of the view class is written outside its body"
        found, why = _class_view(declaration)
        if why is not None:
            return [], why
        handlers = [(verb, declaration.analyzer.ref(kind, qualified), qualified) for verb, (kind, qualified) in found]
        return handlers, None
    declaration = resolve_declaration(analyzer, scope, view)
    if declaration is None or declaration.kind != "Function":
        return [], "the view is not a plain function of the request"
    if _written(analyzer.collector, declaration.name, {"methods"}):
        return [], "a methods attribute may be set on the view function"
    verbs = _verb_list(analyzer, scope, call)
    if verbs is None:
        return [], "the methods are not a literal collection of strings"
    ref = declaration.analyzer.ref("Function", declaration.qualified)
    return [(verb, ref, declaration.qualified) for verb in verbs], None


def _fastapi_handlers(
    analyzer: FileAnalyzer, scope: Any, call: ast.Call
) -> Tuple[List[Tuple[str, Dict[str, Any], str]], Optional[str]]:
    declaration = resolve_declaration(analyzer, scope, _argument(call, 1, "endpoint"))
    if declaration is None or declaration.kind != "Function":
        return [], "the endpoint is not a plain function of the request"
    verbs = _verb_list(analyzer, scope, call)
    if verbs is None:
        return [], "the methods are not a literal collection of strings"
    ref = declaration.analyzer.ref("Function", declaration.qualified)
    return [(verb, ref, declaration.qualified) for verb in verbs], None


def _starlette_handlers(
    analyzer: FileAnalyzer, scope: Any, call: ast.Call
) -> Tuple[List[Tuple[str, Dict[str, Any], str]], Optional[str]]:
    declaration = resolve_declaration(analyzer, scope, _argument(call, 1, "route"))
    if declaration is None or declaration.kind != "Function":
        return [], "the route handler is not a plain function of the request"
    verbs = _verb_list(analyzer, scope, call, positional_index=2)
    if verbs is None:
        return [], "the methods are not a literal collection of strings"
    ref = declaration.analyzer.ref("Function", declaration.qualified)
    return [(verb, ref, declaration.qualified) for verb in verbs], None


def _warn(analyzer: FileAnalyzer, label: str, call: ast.Call, reason: str) -> None:
    analyzer.collector.add_warning(
        bounded_text(f"{analyzer.path}: '{label}' (line {call.lineno}) gives no endpoint: {reason}")
    )


def _where(analyzer: FileAnalyzer, call: ast.Call, container: Any, plain: Dict[int, Tuple[Optional[ast.FunctionDef], int]]) -> Optional[str]:
    """Why the statement is not a registration that always runs with its module or factory."""
    entry = plain.get(id(call))
    if entry is None:
        return "the call is not a plain statement of a module body or of a top-level function"
    function, index = entry
    if function is None:
        return None if not container.local else "the application is local to a function"
    scope = analyzer.scopes.scope_of(function) if analyzer.scopes is not None else None
    if scope is None or not container.local or container.key[1].rpartition(".")[0] != scope.qn:
        return "the call is in a function and its carrier is not the local application of that function"
    reason = factory_problem(analyzer, function, container.framework)
    if reason is not None:
        return reason
    return before_problem(analyzer, function, scope, function.body[index].value.func.value.id, index, False)  # type: ignore[attr-defined]


def _plain_statements(analyzer: FileAnalyzer) -> Dict[int, Tuple[Optional[ast.FunctionDef], int]]:
    found: Dict[int, Tuple[Optional[ast.FunctionDef], int]] = {}
    body: List[Tuple[Optional[ast.FunctionDef], List[ast.stmt]]] = [(None, analyzer.tree.body)]  # type: ignore[attr-defined]
    body.extend((s, s.body) for s in analyzer.tree.body if isinstance(s, ast.FunctionDef))  # type: ignore[attr-defined]
    for function, statements in body:
        for index, statement in enumerate(statements):
            value = statement.value if isinstance(statement, ast.Expr) else None
            if isinstance(value, ast.Call) and isinstance(value.func, ast.Attribute) and value.func.attr in ADDED:
                found[id(value)] = (function, index)
    return found


def emit_added_routes(collector: RequestCollector) -> None:
    """Endpoint nodes and ROUTES_TO edges of `add_api_route`, `add_url_rule` and `add_route` calls."""
    graph = _graph(collector)
    plain: Dict[str, Dict[int, Tuple[Optional[ast.FunctionDef], int]]] = {}
    for analyzer, call, scope in graph.added:
        func = call.func
        assert isinstance(func, ast.Attribute)
        container = resolve_container(analyzer, scope, func.value)
        if container is None or container.framework not in ADDED[func.attr]:
            continue
        label = bounded_text(f"{analyzer.render(func.value)}.{func.attr}")
        if analyzer.path not in plain:
            plain[analyzer.path] = _plain_statements(analyzer)
        reason = _where(analyzer, call, container, plain[analyzer.path])
        first = _argument(call, 0, "rule" if func.attr == "add_url_rule" else "path")
        if reason is None and _opaque(call):
            reason = "the arguments are not all readable"
        if reason is None and not (isinstance(first, ast.Constant) and isinstance(first.value, str)):
            reason = "the route path is not a literal string"
        handlers: List[Tuple[str, Dict[str, Any], str]] = []
        if reason is None:
            if func.attr == "add_api_route":
                find = _fastapi_handlers
            elif func.attr == "add_route":
                find = _starlette_handlers
            else:
                find = _flask_handlers
            handlers, reason = find(analyzer, scope, call)
        if reason is None and container.framework == "fastapi" and registered_late(collector, container.key, analyzer.path, call.lineno):
            reason = "the router is included before the route is added"
        paths: List[str] = []
        if reason is None:
            paths, why = paths_of(graph, container.key, first.value)  # type: ignore[union-attr]
            paths = sorted({path for path in paths if path.startswith("/")})
            reason = None if paths else (why or "the full path does not start with '/'")
        if reason is not None:
            _warn(analyzer, label, call, reason)
            continue
        if len(handlers) > MAX_ROUTE_METHODS:
            analyzer.collector.add_warning(
                f"{analyzer.path}: '{label}' has {len(handlers)} distinct methods; only the first {MAX_ROUTE_METHODS} were used"
            )
            handlers = handlers[:MAX_ROUTE_METHODS]
        emit_endpoints(analyzer, call, paths, handlers, analyzer.render(call))


def _walk_starlette_routes(
    analyzer: FileAnalyzer,
    container: Any,
    scope: Any,
    items: List[ast.expr],
    prefix: str,
    depth: int,
) -> None:
    if depth > 8:
        return
    graph = _graph(analyzer.collector)
    for element in items:
        if not isinstance(element, ast.Call):
            continue
        origin = decorator_origin(analyzer, element.func, scope)
        if origin == "starlette.routing.Route":
            if _opaque(element):
                _warn(analyzer, "Route", element, "the arguments are not all readable")
                continue
            path_arg = _argument(element, 0, "path")
            if not (isinstance(path_arg, ast.Constant) and isinstance(path_arg.value, str)):
                _warn(analyzer, "Route", element, "the route path is not a literal string")
                continue
            ep_arg = _argument(element, 1, "endpoint")
            declaration = resolve_declaration(analyzer, scope, ep_arg)
            if declaration is None or declaration.kind != "Function":
                _warn(analyzer, "Route", element, "the endpoint is not a plain function of the request")
                continue
            verbs = _verb_list(analyzer, scope, element, positional_index=2)
            if verbs is None:
                _warn(analyzer, "Route", element, "the methods are not a literal collection of strings")
                continue
            joined = (prefix.rstrip("/") + path_arg.value) if prefix else path_arg.value
            paths, why = paths_of(graph, container.key, joined)
            paths = sorted({path for path in paths if path.startswith("/")})
            if not paths:
                _warn(analyzer, "Route", element, why or "the full path does not start with '/'")
                continue
            if len(verbs) > MAX_ROUTE_METHODS:
                verbs = verbs[:MAX_ROUTE_METHODS]
            ref = declaration.analyzer.ref("Function", declaration.qualified)
            handlers = [(verb, ref, declaration.qualified) for verb in verbs]
            emit_endpoints(analyzer, element, paths, handlers, analyzer.render(element))
        elif origin == "starlette.routing.Mount":
            mount_path = _argument(element, 0, "path")
            present, sub_routes = keyword(element, "routes")
            if (
                not _opaque(element)
                and isinstance(mount_path, ast.Constant)
                and isinstance(mount_path.value, str)
                and present
                and isinstance(sub_routes, (ast.List, ast.Tuple))
            ):
                new_prefix = (prefix.rstrip("/") + mount_path.value) if prefix else mount_path.value
                _walk_starlette_routes(analyzer, container, scope, list(sub_routes.elts), new_prefix, depth + 1)
            else:
                _warn(analyzer, "Mount", element, "Starlette Mount() without literal routes list is not modeled")


def emit_starlette_ctor_routes(collector: RequestCollector) -> None:
    """Endpoint nodes and ROUTES_TO edges for inline `Starlette(routes=[Route(...), Mount(...)])`."""
    graph = _graph(collector)
    for analyzer, container, call, scope in graph.starlette_ctors:
        if _opaque(call):
            continue
        present, routes_expr = keyword(call, "routes")
        if not present and len(call.args) >= 2:
            routes_expr = call.args[1]
        if isinstance(routes_expr, (ast.List, ast.Tuple)):
            _walk_starlette_routes(analyzer, container, scope, list(routes_expr.elts), "", 0)
