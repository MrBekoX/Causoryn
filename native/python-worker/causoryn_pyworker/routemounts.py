# -*- coding: utf-8 -*-
"""`app.wsgi_app = DispatcherMiddleware(app.wsgi_app, {...})`: the Flask idiom that
adds a path (prometheus_client's `/metrics`) next to an application.

werkzeug 3.1.9 `middleware/dispatcher.py` (`DispatcherMiddleware.__call__`, lines
59-76): a request whose path starts, at a segment boundary, with a mount key is
served by that mount; every other path is served by the first argument. The
application therefore keeps its own paths, except those a mount key shadows."""

from __future__ import annotations

import ast
from typing import Any, List, Optional, Tuple

from .calls_util import dotted_chain


def wsgi_wrap(node: ast.Assign) -> Optional[Tuple[ast.Name, ast.Call, Any, ast.expr]]:
    """(X, the call, the mount keys or None when they are not literal, the first
    argument) of `X.wsgi_app = DispatcherMiddleware(X.wsgi_app, mounts)`."""
    value = node.value
    if not (isinstance(value, ast.Call) and len(node.targets) == 1):
        return None
    chain = dotted_chain(value.func)
    target = node.targets[0]
    if chain is None or chain[-1] != "DispatcherMiddleware":
        return None
    if not (isinstance(target, ast.Attribute) and target.attr == "wsgi_app" and isinstance(target.value, ast.Name)):
        return None
    first = value.args[0] if value.args else next((k.value for k in value.keywords if k.arg == "app"), None)
    if not (isinstance(first, ast.Attribute) and first.attr == "wsgi_app" and isinstance(first.value, ast.Name)):
        return None
    if first.value.id != target.value.id or any(isinstance(a, ast.Starred) for a in value.args):
        return None
    mounts = value.args[1] if len(value.args) > 1 else next((k.value for k in value.keywords if k.arg == "mounts"), None)
    keys: Any = []
    if mounts is not None:
        keys = None
        if isinstance(mounts, ast.Dict) and all(isinstance(k, ast.Constant) and isinstance(k.value, str) for k in mounts.keys):
            keys = [k.value for k in mounts.keys]  # type: ignore[union-attr]
    return target.value, value, keys, first


def under_mount(path: str, keys: List[str]) -> bool:
    """Whether a mount key shadows `path` (a rule: `<converter>` parts are not literal)."""
    static = path.split("<", 1)[0]
    for raw in keys:
        for key in {raw.rstrip("/") or "/", "/" + raw.strip("/")}:
            if key == "/":
                if "<" not in path and path == "/":
                    return True
                continue
            if "<" in path:
                if static.startswith(key + "/"):
                    return True
            elif path == key or path.startswith(key + "/"):
                return True
    return False
