# -*- coding: utf-8 -*-
"""Framework route decorator L3 extraction (FastAPI/Flask-style decorators)."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, List, Optional

from .protocol import (
    HTTP_VERB_DECORATORS,
    MAX_ROUTE_METHODS,
    ROUTE_NAMED_DECORATORS,
    bounded_name,
    bounded_text,
    escape_lone_surrogates,
)

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer


def collect_routes(
    analyzer: FileAnalyzer,
    function_node: ast.stmt,
    handler_qn: str,
    handler_kind: str,
) -> None:
    """Extracts Endpoint nodes and ROUTES_TO edges from literal route decorators."""
    for decorator in getattr(function_node, "decorator_list", []):
        if not isinstance(decorator, ast.Call):
            continue
        func = decorator.func
        if not isinstance(func, ast.Attribute):
            # Bare decorator names (@get, @property, etc.) are not route carriers.
            continue
        if not isinstance(func.value, ast.Name):
            # Non-simple carrier expressions (e.g. @routers['main'].get('/x'))
            # emit an explicit warning instead of silently dropping routes.
            if func.attr in HTTP_VERB_DECORATORS or func.attr in ROUTE_NAMED_DECORATORS:
                analyzer.collector.add_warning(
                    f"{analyzer.path}: decorator carrier '{analyzer.render(func)}' is not a simple name; "
                    f"no endpoint was produced for {handler_qn}"
                )
            continue
        carrier = func.value.id
        attr = func.attr
        verbs: List[str] = []
        path: Optional[str] = None

        if attr in HTTP_VERB_DECORATORS:
            verbs = [attr.upper()]
            path = literal_str(decorator, 0)
        elif attr in ROUTE_NAMED_DECORATORS:
            path = literal_str(decorator, 0)
            verbs = methods_kwarg(decorator)
        else:
            continue

        decorator_label = bounded_text(f"{carrier}.{attr}")
        if path is None:
            analyzer.collector.add_warning(
                f"{analyzer.path}: the route path of decorator '{decorator_label}' is not a "
                f"literal string; no endpoint was produced for {handler_qn}"
            )
            continue
        # The literal path is copied into every Endpoint of the decorator:
        # escape lone surrogates (they cannot be written as UTF-8) and bound it.
        path = bounded_name(escape_lone_surrogates(path))
        if len(verbs) > MAX_ROUTE_METHODS:
            analyzer.collector.add_warning(
                f"{analyzer.path}: the methods list of decorator '{decorator_label}' on "
                f"{handler_qn} has {len(verbs)} distinct entries; only the first "
                f"{MAX_ROUTE_METHODS} were used"
            )
            verbs = verbs[:MAX_ROUTE_METHODS]

        for verb in verbs:
            endpoint_qn = f"{verb} {path}"
            analyzer.collector.add_node(
                "Endpoint",
                endpoint_qn,
                analyzer.path,
                attributes={"method": verb, "path": path},
            )
            analyzer.collector.add_route(
                analyzer.ref("Endpoint", endpoint_qn),
                analyzer.ref(handler_kind, handler_qn),
                analyzer.evidence(
                    "route-attribute",
                    decorator,
                    f"ROUTES_TO: {analyzer.render(decorator)} is bound to handler "
                    f"{handler_qn} (verified).",
                ),
            )


def literal_str(call: ast.Call, position: int) -> Optional[str]:
    if position < len(call.args):
        arg = call.args[position]
        if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
            return arg.value
    return None


def methods_kwarg(call: ast.Call) -> List[str]:
    """Distinct methods of a `methods=[...]` list, in source order (each one
    escaped and bounded like the path)."""
    for keyword in call.keywords:
        if keyword.arg == "methods" and isinstance(keyword.value, ast.List):
            verbs: List[str] = []
            seen: set = set()
            for element in keyword.value.elts:
                if isinstance(element, ast.Constant) and isinstance(element.value, str):
                    verb = bounded_text(escape_lone_surrogates(element.value.strip().upper()))
                    if verb and verb not in seen:
                        seen.add(verb)
                        verbs.append(verb)
            if verbs:
                return verbs
    return ["GET"]  # Flask default when methods is omitted.
