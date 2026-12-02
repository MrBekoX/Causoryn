#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Causoryn Python sidecar worker — protocol v1 (native/python-worker/PROTOCOL.md).

Local, deterministic, stdlib-only Python AST analyzer. Reads one JSON request
per line from stdin, writes one JSON response per line to stdout, and never
writes to the analyzed workspace. Logs go exclusively to stderr with the
"[python-worker] " prefix.

Under isolated mode (`python -I -B -X utf8 worker.py`), Python strips both cwd
and the script directory from `sys.path`. This entrypoint explicitly prepends
ONLY its own directory (`_WORKER_DIR`) so sibling `causoryn_pyworker/` is
importable without ever admitting cwd (`""`, `"."`) or environment paths.

Exit codes: 0 = normal EOF; 1 = stdio pipe broken (BrokenPipeError/OSError).
"""

from __future__ import annotations

import json
import os
import sys
from typing import Any, Dict, Optional, Tuple

_WORKER_DIR = os.path.dirname(os.path.abspath(__file__))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from causoryn_pyworker import (  # noqa: E402
    ANALYZER_ID,
    ANALYZER_VERSION,
    EDGE_KINDS,
    EVIDENCE_KINDS,
    HTTP_VERB_DECORATORS,
    MAX_AST_DEPTH,
    MAX_FILE_CONTENT_BYTES,
    MAX_FILE_COUNT,
    MAX_QUALIFIED_NAME_CHARS,
    MAX_RENDERED_EXPRESSION_CHARS,
    MAX_RENDER_SOURCE_BYTES_PER_FILE,
    MAX_RENDER_SOURCE_BYTES_PER_REQUEST,
    MAX_REQUEST_LINE_BYTES,
    MAX_RESPONSE_BYTES,
    MAX_RESPONSE_LINE_BYTES,
    MAX_RESPONSE_NODES,
    MAX_ROUTE_METHODS,
    NODE_KINDS,
    PROTOCOL_VERSION,
    RESOLUTIONS,
    ROUTE_NAMED_DECORATORS,
    UNSUPPORTED_CONSTRUCTS,
    FileAnalyzer,
    RequestCollector,
    _force_utf8_stderr,
    _spine_depth,
    analyze_request as _analyze_request,
    bounded_name,
    bounded_text,
    canonical,
    declaration_span,
    describe_id,
    encode_response,
    error_line,
    error_response,
    escape_lone_surrogates,
    is_utf8_text,
    log,
    module_name_from_path,
    sha256_hex,
    utf8_size,
    valid_id,
    validate_relative_path,
    validate_request,
    widen_node_span,
)

_force_utf8_stderr()

__all__ = [
    "ANALYZER_ID",
    "ANALYZER_VERSION",
    "EDGE_KINDS",
    "EVIDENCE_KINDS",
    "FileAnalyzer",
    "HTTP_VERB_DECORATORS",
    "MAX_AST_DEPTH",
    "MAX_FILE_CONTENT_BYTES",
    "MAX_FILE_COUNT",
    "MAX_QUALIFIED_NAME_CHARS",
    "MAX_RENDERED_EXPRESSION_CHARS",
    "MAX_RENDER_SOURCE_BYTES_PER_FILE",
    "MAX_RENDER_SOURCE_BYTES_PER_REQUEST",
    "MAX_REQUEST_LINE_BYTES",
    "MAX_RESPONSE_BYTES",
    "MAX_RESPONSE_LINE_BYTES",
    "MAX_RESPONSE_NODES",
    "MAX_ROUTE_METHODS",
    "NODE_KINDS",
    "PROTOCOL_VERSION",
    "RESOLUTIONS",
    "ROUTE_NAMED_DECORATORS",
    "RequestCollector",
    "UNSUPPORTED_CONSTRUCTS",
    "_spine_depth",
    "analyze_request",
    "answer_request",
    "bounded_name",
    "bounded_text",
    "canonical",
    "declaration_span",
    "describe_id",
    "encode_response",
    "error_line",
    "error_response",
    "escape_lone_surrogates",
    "handle_line",
    "is_utf8_text",
    "log",
    "main",
    "module_name_from_path",
    "read_line",
    "sha256_hex",
    "utf8_size",
    "valid_id",
    "validate_relative_path",
    "validate_request",
    "widen_node_span",
]


def analyze_request(request: Dict[str, Any]) -> Dict[str, Any]:
    return _analyze_request(request, spine_depth_fn=_spine_depth)


def handle_line(line: str) -> Dict[str, Any]:
    try:
        payload = json.loads(line)
    except (ValueError, RecursionError) as error:
        # Deeply nested JSON raises RecursionError in json.loads; catch it so
        # one malformed line never kills the NDJSON loop.
        return error_response(None, "INVALID_ARGUMENT", f"line is not valid JSON: {error}")

    request, error = validate_request(payload)
    if error is not None:
        return error

    try:
        return analyze_request(request)
    except Exception as unexpected:  # noqa: BLE001 — keep loop alive
        log(f"unexpected analysis error: {unexpected!r}")
        return error_response(
            request["id"],
            "INTERNAL_ERROR",
            f"analysis failed with an unexpected error: {type(unexpected).__name__}",
        )


def answer_request(line: bytes) -> Tuple[bytes, Any, Any]:
    """The response line for one request line, plus its id and status for the
    log. Never raises: an unexpected failure becomes an INTERNAL_ERROR line
    with a fixed message (no traceback)."""
    request_id: Any = None
    try:
        try:
            text = line.decode("utf-8")
        except UnicodeDecodeError as error:
            return (
                encode_response(error_response(None, "INVALID_ARGUMENT", f"line is not valid UTF-8: {error}")),
                None,
                "error",
            )
        response = handle_line(text)
        request_id = response.get("id")
        return encode_response(response), request_id, response.get("status")
    except Exception as error:  # noqa: BLE001 — the loop keeps running
        log(f"the request could not be answered ({type(error).__name__}); an INTERNAL_ERROR line is written instead")
        return error_line(request_id, "INTERNAL_ERROR", "the request could not be answered"), request_id, "error"


def _quiet_excepthook(exc_type: Any, exc_value: Any, exc_traceback: Any) -> None:
    """An uncaught error ends the worker with one log line naming its type.

    No traceback is printed: its file paths (install directory, user name)
    would reach tool warnings through the adapters' stderr excerpts.
    """
    try:
        log(f"worker stopped by an unexpected error ({exc_type.__name__})")
    except Exception:  # noqa: BLE001 — stderr itself may be gone
        pass


def read_line(stream: Any) -> Tuple[Optional[bytes], bool, bool]:
    """Returns (line, limit_exceeded, eof). Oversized lines are discarded cleanly."""
    cap = MAX_REQUEST_LINE_BYTES + 1
    chunk = stream.readline(cap)
    if not chunk:
        return None, False, True
    if chunk.endswith(b"\n"):
        return chunk[:-1], False, False
    if len(chunk) > MAX_REQUEST_LINE_BYTES:
        while True:
            rest = stream.readline(cap)
            if not rest or rest.endswith(b"\n"):
                break
        return None, True, False
    return chunk, False, False  # Final line without trailing newline at EOF


def main() -> int:
    sys.excepthook = _quiet_excepthook
    stdin_buf = sys.stdin.buffer
    stdout_buf = sys.stdout.buffer

    log(f"worker started — protocol v{PROTOCOL_VERSION}, analyzer {ANALYZER_ID} v{ANALYZER_VERSION}")

    try:
        while True:
            line, exceeded, eof = read_line(stdin_buf)
            if exceeded:
                stdout_buf.write(
                    error_line(
                        None,
                        "LIMIT_EXCEEDED",
                        f"request line exceeded the {MAX_REQUEST_LINE_BYTES} byte limit; line skipped",
                    )
                )
                stdout_buf.flush()
                log("request line limit exceeded — line skipped")
                continue
            if line is None or eof:
                break  # EOF
            if not line.strip():
                continue  # Blank lines are silently skipped (one JSON message per line)

            payload, request_id, status = answer_request(line)
            stdout_buf.write(payload)
            stdout_buf.flush()
            log(f"request processed: id={describe_id(request_id)} status={status}")
    except (BrokenPipeError, OSError) as error:
        log(f"stdio pipe error, worker exiting: {error}")
        return 1

    log("EOF — worker exiting normally")
    return 0


if __name__ == "__main__":
    sys.exit(main())
