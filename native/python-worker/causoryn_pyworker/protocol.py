# -*- coding: utf-8 -*-
"""Protocol constants, catalogs, deterministic text/span helpers, and encoding."""

from __future__ import annotations

import ast
import hashlib
import json
import re
import sys
from typing import Any, Dict, Optional

PROTOCOL_VERSION = "1"
ANALYZER_ID = "python-worker"
ANALYZER_VERSION = "0.2.0"

# Resource limits — fixed budgets aligned with roslyn-worker Protocol.cs; not request-configurable.
MAX_REQUEST_LINE_BYTES = 64 * 1024 * 1024
MAX_FILE_COUNT = 5000
MAX_FILE_CONTENT_BYTES = 2_000_000
MAX_RESPONSE_NODES = 250_000

# Secondary AST traversal depth guard below the interpreter recursion limit.
# A RecursionError that still occurs is isolated per file (and per callable in
# the call pass): that file gets an ADAPTER_INTERNAL diagnostic and the rest of
# the batch is analyzed.
MAX_AST_DEPTH = max(100, min(500, sys.getrecursionlimit() // 2))

# Upper bound for rendered expression text (ast.unparse) in qualified names,
# rationales and warnings; longer renderings are cut and suffixed with a
# content digest so distinct expressions stay distinct.
MAX_RENDERED_EXPRESSION_CHARS = 200

# Budgets for rendering long expressions: source bytes of every rendered
# expression longer than MAX_RENDERED_EXPRESSION_CHARS. Past either budget such
# an expression is named by its source range instead, preventing quadratic cost.
MAX_RENDER_SOURCE_BYTES_PER_FILE = 256_000
MAX_RENDER_SOURCE_BYTES_PER_REQUEST = 1_000_000

# Line splitting of ast.get_source_segment (ast._splitlines_no_ff): \r\n, \n
# and \r end a line; form feeds and other characters do not.
_SOURCE_LINE = re.compile(r"(.*?(?:\r\n|\n|\r|$))")

# ast.unparse enters every child through _Unparser.traverse, NodeVisitor.visit
# and the node's visit_<Kind> method: at least three frames per nesting level.
_UNPARSE_FRAMES_PER_LEVEL = 3

# Upper bound for declared qualified names and literal route paths (import-
# derived UnknownExternal names use the expression bound above).
MAX_QUALIFIED_NAME_CHARS = 512

# Upper bound for the distinct entries of a route decorator's methods list;
# each entry becomes one Endpoint carrying the route path.
MAX_ROUTE_METHODS = 16

# Per-request cap for the warnings of unresolved IMPORTS/INHERITS facts (the
# edges themselves are not capped, only their warning texts).
MAX_FACT_WARNINGS = 200

# A dotted base-class or import chain longer than this is not resolved (it is
# reported unresolved by its rendered text): real chains are a handful of
# segments, and the cap keeps prefix lookups linear.
MAX_DOTTED_PARTS = 32

# Response size budget: UTF-8 bytes of the serialized nodes, edges, evidence
# (counted twice: in its edge and in the top-level list) and warnings. Once it
# is spent nothing more is admitted, edges never dangle, and the response gets
# a RESPONSE_TRUNCATED diagnostic (status "partial").
MAX_RESPONSE_BYTES = 40_000_000

# A response line longer than this (only reachable through diagnostics on top
# of a spent budget) is replaced by a LIMIT_EXCEEDED error line.
MAX_RESPONSE_LINE_BYTES = 60_000_000

# Strict schema catalogs — worker cannot emit out-of-catalog kinds.
NODE_KINDS = frozenset(
    {
        "Workspace", "Repository", "Project", "Module", "Package", "File",
        "Namespace", "Class", "Interface", "Type", "Function", "Method",
        "Endpoint", "Handler", "Event", "Topic", "Queue", "Database", "Table",
        "Column", "ApiContract", "EventContract", "SchemaContract",
        "ContractVersion", "Test", "Config", "UnknownExternal",
    }
)
EDGE_KINDS = frozenset(
    {
        "CONTAINS", "IMPORTS", "DECLARES", "CALLS", "REFERENCES", "IMPLEMENTS",
        "INHERITS", "INJECTS", "ROUTES_TO", "READS", "WRITES", "PUBLISHES",
        "SUBSCRIBES", "HANDLES", "PRODUCES_CONTRACT", "CONSUMES_CONTRACT",
        "VALIDATES", "TESTS", "DEPENDS_ON", "CONFIGURES",
    }
)
RESOLUTIONS = frozenset({"verified", "heuristic", "unresolved"})
EVIDENCE_KINDS = frozenset(
    {
        "ast-span", "semantic-symbol", "route-attribute", "di-registration",
        "openapi-spec", "asyncapi-spec", "migration-schema", "config-manifest",
        "git-diff", "test-assertion", "runtime-trace",
    }
)

# Framework route rules (selected L3): literal decorator arguments produce
# Endpoint nodes with route-attribute evidence regardless of carrier name.
HTTP_VERB_DECORATORS = frozenset(
    {"get", "post", "put", "patch", "delete", "head", "options", "trace"}
)
ROUTE_NAMED_DECORATORS = frozenset({"route", "api_route"})

UNSUPPORTED_CONSTRUCTS = [
    "monkey-patching",
    "runtime-dependency-injection",
    "dynamic-import (importlib/__import__)",
    "local-variable-type-inference",
    "module-level-calls (no caller)",
    "decorator-arg-non-literal-path",
    "function-level-imports (module-level import table only)",
    "pytest-configuration-overrides (only python_files, python_classes, python_functions, testpaths, "
    "norecursedirs and the --ignore, --ignore-glob and --import-mode words of addopts are read; "
    "a configuration option that changes collection and is not read makes the tests heuristic)",
]


def _spine_depth(node: ast.AST, cap: int) -> int:
    """Length of the call/attribute/subscript chain below `node` (following
    Call.func, Attribute.value and Subscript.value), counted up to `cap`: a
    lower bound of the node's nesting depth, found without recursion."""
    depth = 1
    current = node
    while depth <= cap:
        if isinstance(current, ast.Call):
            current = current.func
        elif isinstance(current, (ast.Attribute, ast.Subscript)):
            current = current.value
        else:
            break
        depth += 1
    return depth


def log(message: str) -> None:
    """Logs are written ONLY to stderr so stdout stays strictly protocol JSON."""
    print(f"[python-worker] {message}", file=sys.stderr, flush=True)


def _force_utf8_stderr() -> None:
    """Pins the stderr log channel to UTF-8 even without PYTHONIOENCODING."""
    reconfigure = getattr(sys.stderr, "reconfigure", None)
    if callable(reconfigure):
        try:
            # backslashreplace: a lone surrogate in a log line is escaped
            # instead of raising (reconfigure would otherwise reset to strict).
            reconfigure(encoding="utf-8", errors="backslashreplace")
        except (OSError, ValueError):
            pass


def canonical(value: Any) -> str:
    """Canonical JSON string for deterministic sorting and deduplication keys."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def utf8_size(text: str) -> int:
    """UTF-8 byte length of serialized text (the length the response line has)."""
    return len(text.encode("utf-8", "surrogatepass"))


def sha256_hex(content: str) -> str:
    """UTF-8 SHA-256 matching domain sha256Hex(utf8Encode(content))."""
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def bounded_text(text: str, limit: int = MAX_RENDERED_EXPRESSION_CHARS) -> str:
    """Caps text at `limit` characters (default MAX_RENDERED_EXPRESSION_CHARS)
    plus a digest suffix, so distinct texts stay distinct."""
    if len(text) <= limit:
        return text
    digest = hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()[:12]
    return f"{text[:limit]}...#{digest}"


def bounded_name(text: str) -> str:
    """Caps a qualified name or name-like text at MAX_QUALIFIED_NAME_CHARS."""
    return bounded_text(text, MAX_QUALIFIED_NAME_CHARS)


def is_utf8_text(text: str) -> bool:
    """False when `text` holds a lone surrogate (it cannot be encoded as UTF-8)."""
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def escape_lone_surrogates(text: str) -> str:
    """Replaces each lone surrogate with its `\\uXXXX` escape text.

    Python accepts `"\\ud800"` in a str literal; such a character cannot be
    encoded as UTF-8, so it must never reach the response. The escape is
    deterministic; text without lone surrogates is returned unchanged.
    """
    if is_utf8_text(text):
        return text
    return text.encode("utf-8", "backslashreplace").decode("utf-8")


def module_name_from_path(relative_path: str) -> str:
    """Workspace-relative POSIX path -> Python dotted module name.

    "app.py" -> "app"; "services/orders_service.py" -> "services.orders_service";
    "pkg/__init__.py" -> "pkg". Falls back to relative_path for root __init__.py.
    """
    without_ext = relative_path[:-3] if relative_path.endswith(".py") else relative_path
    parts = [part for part in without_ext.split("/") if part]
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(parts) if parts else relative_path


def error_response(request_id: Any, code: str, message: str) -> Dict[str, Any]:
    return {
        "id": request_id,
        "protocolVersion": PROTOCOL_VERSION,
        "status": "error",
        "error": {"code": code, "message": message},
    }


def describe_id(value: Any) -> str:
    if value is None:
        return "null"
    return value if isinstance(value, str) else str(value)


# Last-resort protocol line: pure ASCII and built without json at runtime.
_FALLBACK_ERROR_LINE = (
    b'{"id":null,"protocolVersion":"1","status":"error","error":'
    b'{"code":"INTERNAL_ERROR","message":"the response could not be serialized"}}\n'
)


def _echoable_id(value: Any) -> Any:
    """`value` when it can be echoed in an error line, otherwise None."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str) and is_utf8_text(value):
        return value
    return None


def error_line(request_id: Any, code: str, message: str) -> bytes:
    """An error response line; the fixed ASCII line if even that fails."""
    try:
        response = error_response(_echoable_id(request_id), code, message)
        return (json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    except Exception:  # noqa: BLE001 — the process must still answer
        return _FALLBACK_ERROR_LINE


def encode_response(response: Dict[str, Any]) -> bytes:
    """One protocol line as UTF-8 bytes. Never raises.

    A response that cannot be serialized (a lone surrogate cannot be encoded
    as UTF-8; MemoryError, RecursionError, ...) is replaced by an
    INTERNAL_ERROR line with a fixed message, and a line longer than
    MAX_RESPONSE_LINE_BYTES by a LIMIT_EXCEEDED line; both echo the request id
    when it can be encoded. Nothing is raised, so no traceback reaches stderr.
    """
    try:
        encoded = (json.dumps(response, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")
    except UnicodeEncodeError:
        log("the response could not be encoded as UTF-8 (lone surrogate); an INTERNAL_ERROR line is written instead")
        return error_line(
            response.get("id"),
            "INTERNAL_ERROR",
            "the response could not be encoded as UTF-8 (it contains a lone surrogate)",
        )
    except Exception as error:  # noqa: BLE001 — MemoryError, RecursionError, ...
        log(f"the response could not be serialized ({type(error).__name__}); an INTERNAL_ERROR line is written instead")
        return error_line(response.get("id"), "INTERNAL_ERROR", "the response could not be serialized")
    if len(encoded) > MAX_RESPONSE_LINE_BYTES:
        log(f"the response line of {len(encoded)} bytes exceeds the {MAX_RESPONSE_LINE_BYTES} byte limit")
        return error_line(
            response.get("id"),
            "LIMIT_EXCEEDED",
            f"response line exceeded the {MAX_RESPONSE_LINE_BYTES} byte limit",
        )
    return encoded


def declaration_span(statement: ast.AST) -> Optional[Dict[str, int]]:
    """1-based, inclusive declaration lines of a def/class statement
    (``lineno``..``end_lineno``; decorators are outside the range since
    Python 3.8). None when the AST carries no usable positions."""
    start = getattr(statement, "lineno", None)
    end = getattr(statement, "end_lineno", None)
    if not isinstance(start, int) or not isinstance(end, int) or start < 1 or end < start:
        return None
    return {"startLine": start, "endLine": end}


def widen_node_span(node: Dict[str, Any], span: Optional[Dict[str, int]]) -> None:
    """Records `span` on `node`. A node declared more than once (a property
    getter and its setter, a redefined function) gets the smallest range that
    covers every declaration, so the result does not depend on visit order."""
    if span is None:
        return
    current = node.get("span")
    if current is None:
        node["span"] = dict(span)
        return
    node["span"] = {
        "startLine": min(current["startLine"], span["startLine"]),
        "endLine": max(current["endLine"], span["endLine"]),
    }
