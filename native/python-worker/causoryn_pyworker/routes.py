# -*- coding: utf-8 -*-
"""Framework route decorators (FastAPI and Flask): Endpoint nodes and ROUTES_TO edges.

Pass 1 records every decorator of the form `@carrier.verb(...)`; once all
files are declared, `emit_routes` resolves the carrier to an application,
router or blueprint of the request and applies the prefixes on the way up
(routegraph.py). A route is emitted only when its whole path is proven;
anything else produces a warning and no endpoint.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, List, Optional

from .calls_util import dotted_chain
from .protocol import (
    HTTP_VERB_DECORATORS,
    MAX_ROUTE_METHODS,
    ROUTE_NAMED_DECORATORS,
    bounded_text,
    escape_lone_surrogates,
)
from .routeadd import (
    emit_added_routes,
    emit_endpoints,
    emit_starlette_ctor_routes,
    method_names,
    registered_late,
)
from .routefactory import collect_factory_links
from .routegraph import (
    _graph,
    collect_containers,
    collect_links,
    keyword,
    paths_of,
    resolve_container,
)

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer
    from .collector import RequestCollector

_FASTAPI_VERBS = HTTP_VERB_DECORATORS
_FLASK_VERBS = frozenset({"get", "post", "put", "patch", "delete"})
_PATH_KEYWORD = {"fastapi": "path", "flask": "rule", "starlette": "path"}


def collect_routes(analyzer: FileAnalyzer, function_node: ast.stmt, handler_qn: str, handler_kind: str) -> None:
    """Records the route decorators of a handler (Pass 1)."""
    for decorator in getattr(function_node, "decorator_list", []):
        if not (isinstance(decorator, ast.Call) and isinstance(decorator.func, ast.Attribute)):
            continue  # bare decorator names (@property, @get) are not route carriers
        attr = decorator.func.attr
        if attr in HTTP_VERB_DECORATORS or attr in ROUTE_NAMED_DECORATORS:
            _graph(analyzer.collector).candidates.append((analyzer, function_node, handler_qn, handler_kind, decorator))


def literal_str(call: ast.Call, position: int) -> Optional[str]:
    if position < len(call.args):
        arg = call.args[position]
        if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            return arg.value
    return None


def _verbs(analyzer: FileAnalyzer, scope: Any, call: ast.Call, attr: str) -> Optional[List[str]]:
    if attr not in ROUTE_NAMED_DECORATORS:
        return [attr.upper()]
    present, value = keyword(call, "methods")
    if not present:
        return ["GET"]  # FastAPI and Flask default
    names = method_names(analyzer, scope, value)
    if not names:
        return None
    verbs: List[str] = []
    for name in names:
        verb = bounded_text(escape_lone_surrogates(name.strip().upper()))
        if verb and verb not in verbs:
            verbs.append(verb)
    return verbs or None


def _direct_definition(outer: Any, function_node: ast.AST) -> bool:
    """The handler is a `def` statement that sits directly in a module body."""
    name = getattr(function_node, "name", "")
    return outer is not None and outer.kind == "module" and any(
        binding.node is function_node and binding.direct for binding in outer.bindings.get(name, [])
    )


def emit_routes(collector: RequestCollector) -> None:
    """Pass 1b: Endpoint nodes and ROUTES_TO edges of the recorded decorators."""
    graph = _graph(collector)
    for analyzer in list(collector.analyzers.values()):
        collect_containers(analyzer)
    for analyzer in list(collector.analyzers.values()):
        collect_links(analyzer)
    collect_factory_links(collector)
    for analyzer, function_node, handler_qn, handler_kind, decorator in graph.candidates:
        _emit(analyzer, function_node, handler_qn, handler_kind, decorator)
    emit_added_routes(collector)
    emit_starlette_ctor_routes(collector)


def _skip(analyzer: FileAnalyzer, label: str, handler_qn: str, reason: str) -> None:
    if reason == "the route path is not a literal string":
        message = f"{analyzer.path}: the route path of decorator '{label}' is not a literal string; no endpoint was produced for {handler_qn}"
    else:
        message = f"{analyzer.path}: decorator '{label}' on {handler_qn} gives no endpoint: {reason}"
    analyzer.collector.add_warning(bounded_text(message))


def _emit(analyzer: FileAnalyzer, function_node: ast.AST, handler_qn: str, handler_kind: str, decorator: ast.Call) -> None:
    func = decorator.func
    assert isinstance(func, ast.Attribute)
    attr = func.attr
    label = bounded_text(f"{analyzer.render(func.value)}.{attr}")
    scopes = analyzer.scopes
    own = scopes.scope_of(function_node) if scopes is not None else None
    outer = own.parent if own is not None else None
    container = resolve_container(analyzer, outer, func.value) if outer is not None else None
    if container is None and dotted_chain(func.value) is None:
        analyzer.collector.add_warning(
            f"{analyzer.path}: decorator carrier '{analyzer.render(func)}' is not a simple name; "
            f"no endpoint was produced for {handler_qn}"
        )
        return
    if container is None:
        _skip(analyzer, label, handler_qn, "the carrier is not proven to be a FastAPI, Starlette or Flask application, router or blueprint")
        return
    valid = {
        "fastapi": _FASTAPI_VERBS | {"api_route"},
        "flask": _FLASK_VERBS | {"route"},
        "starlette": frozenset({"route"}),  # Starlette before 1.0
    }[container.framework]
    if attr not in valid:
        _skip(analyzer, label, handler_qn, f"'{attr}' is not a route decorator of {container.framework}")
        return
    present, value = keyword(decorator, _PATH_KEYWORD[container.framework])
    node = value if present else (decorator.args[0] if decorator.args else None)
    if not (isinstance(node, ast.Constant) and isinstance(node.value, str)):
        _skip(analyzer, label, handler_qn, "the route path is not a literal string")
        return
    verbs = _verbs(analyzer, outer, decorator, attr)
    if verbs is None:
        _skip(analyzer, label, handler_qn, "the methods are not a literal collection of strings")
        return
    if not container.local and not _direct_definition(outer, function_node):
        _skip(analyzer, label, handler_qn, "the handler is not a plain definition of a module body")
        return
    line = getattr(function_node, "lineno", 0)
    if container.framework != "flask" and registered_late(analyzer.collector, container.key, analyzer.path, line):
        _skip(analyzer, label, handler_qn, "the router is included before the handler is declared")
        return
    paths, reason = paths_of(_graph(analyzer.collector), container.key, node.value)
    paths = sorted({path for path in paths if path.startswith("/")})
    if not paths:
        _skip(analyzer, label, handler_qn, reason or "the full path does not start with '/'")
        return
    if len(verbs) > MAX_ROUTE_METHODS:
        analyzer.collector.add_warning(
            f"{analyzer.path}: the methods list of decorator '{label}' on {handler_qn} has "
            f"{len(verbs)} distinct entries; only the first {MAX_ROUTE_METHODS} were used"
        )
        verbs = verbs[:MAX_ROUTE_METHODS]
    handler = analyzer.ref(handler_kind, handler_qn)
    if container.framework == "starlette":
        reason = "Starlette @app.route decorator was removed in Starlette 1.0 (only valid on Starlette < 1.0)"
        emit_endpoints(
            analyzer,
            decorator,
            paths,
            [(verb, handler, handler_qn) for verb in verbs],
            analyzer.render(decorator),
            resolution="heuristic",
            ambiguity={"candidates": [handler_qn], "reason": reason},
        )
    else:
        emit_endpoints(analyzer, decorator, paths, [(verb, handler, handler_qn) for verb in verbs], analyzer.render(decorator))
