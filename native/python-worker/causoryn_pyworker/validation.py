# -*- coding: utf-8 -*-
"""Strict request schema and workspace-relative path validation."""

from __future__ import annotations

import re
from typing import Any, Dict, Optional, Tuple

from .pytestcfg import CONFIG_NAMES
from .protocol import (
    MAX_FILE_CONTENT_BYTES,
    MAX_FILE_COUNT,
    MAX_RESPONSE_NODES,
    PROTOCOL_VERSION,
    error_response,
    is_utf8_text,
)

_DRIVE_LETTER = re.compile(r"^[A-Za-z]:")
_ALLOWED_TOP_LEVEL = frozenset({"id", "type", "protocolVersion", "files", "maxNodes", "runnerConfig"})
MAX_CONFIG_FILES = 1000
_ALLOWED_FILE_KEYS = frozenset({"path", "content"})


def valid_id(value: Any) -> bool:
    """Request id must be a string or integer (excluding bool)."""
    return isinstance(value, (str, int)) and not isinstance(value, bool)


def validate_relative_path(raw: Any) -> Tuple[Optional[str], Optional[str]]:
    """POSIX workspace-relative path contract. Returns (path, error_message)."""
    if not isinstance(raw, str) or len(raw) == 0:
        return None, "files[].path must not be empty"
    if not is_utf8_text(raw):
        # The path is not quoted: a lone surrogate cannot be written to stdout.
        return None, "files[].path must be valid Unicode text (it contains a lone surrogate)"
    if "\\" in raw:
        return None, f"files[].path must be a POSIX path (backslashes are not accepted): {raw}"
    if raw.startswith("/"):
        return None, f"files[].path must not be an absolute path: {raw}"
    if _DRIVE_LETTER.match(raw):
        return None, f"files[].path must not be an absolute path with a drive letter: {raw}"
    for segment in raw.split("/"):
        if len(segment) == 0:
            return None, f"files[].path contains an empty segment: {raw}"
        if segment == ".":
            return None, f"files[].path contains a '.' segment: {raw}"
        if segment == "..":
            return None, f"files[].path escapes the workspace root ('..'): {raw}"
    return raw, None


def _validate_runner_config(raw: Any) -> Tuple[Optional[list], Optional[str], str]:
    """`runnerConfig`: {"files": [{"path", "content"}]}, the pytest configuration
    files of the workspace (names in pytestcfg.CONFIG_NAMES). Returns (files,
    error message, error code)."""
    if not isinstance(raw, dict) or set(raw.keys()) - {"files", "unreadable"}:
        return None, "runnerConfig must be an object with 'files' and 'unreadable' arrays only", "INVALID_ARGUMENT"
    entries = raw.get("files", [])
    if not isinstance(entries, list):
        return None, "runnerConfig.files must be an array", "INVALID_ARGUMENT"
    if len(entries) > MAX_CONFIG_FILES:
        return None, f"runnerConfig file count limit exceeded: {len(entries)} > {MAX_CONFIG_FILES}", "LIMIT_EXCEEDED"
    unreadable = raw.get("unreadable", [])
    if not isinstance(unreadable, list) or len(unreadable) > MAX_CONFIG_FILES:
        return None, "runnerConfig.unreadable must be an array of paths", "INVALID_ARGUMENT"
    checked = []
    seen: set = set()
    for item in unreadable:
        path, path_error = validate_relative_path(item)
        if path_error is not None or path is None or path.rsplit("/", 1)[-1] not in CONFIG_NAMES:
            return None, f"runnerConfig.unreadable names no pytest configuration file: {item!r}", "INVALID_ARGUMENT"
        checked.append({"path": path, "content": None})
    for index, item in enumerate(entries):
        if not isinstance(item, dict) or set(item.keys()) != _ALLOWED_FILE_KEYS:
            return None, f"runnerConfig.files[{index}] must be an object with path and content", "INVALID_ARGUMENT"
        path, path_error = validate_relative_path(item.get("path"))
        if path_error is not None or path is None:
            return None, f"runnerConfig.files[{index}]: {path_error}", "INVALID_ARGUMENT"
        if path.rsplit("/", 1)[-1] not in CONFIG_NAMES or path in seen:
            return None, f"runnerConfig.files[{index}].path is not a pytest configuration file name: {path}", "INVALID_ARGUMENT"
        seen.add(path)
        content = item.get("content")
        if not isinstance(content, str) or not is_utf8_text(content):
            return None, f"runnerConfig.files[{index}].content must be valid Unicode text", "INVALID_ARGUMENT"
        if len(content.encode("utf-8")) > MAX_FILE_CONTENT_BYTES:
            return None, f"runnerConfig file content size limit exceeded: {path}", "LIMIT_EXCEEDED"
        checked.append({"path": path, "content": content})
    return checked, None, ""


def validate_request(payload: Any) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """Validates a decoded request payload; returns (request, None) or (None, error_response)."""
    if not isinstance(payload, dict):
        return None, error_response(None, "INVALID_ARGUMENT", "request must be a JSON object")

    raw_id = payload.get("id")
    echoed_id: Any = raw_id if valid_id(raw_id) else None

    unknown = sorted(set(payload.keys()) - _ALLOWED_TOP_LEVEL)
    if unknown:
        return None, error_response(
            echoed_id,
            "INVALID_ARGUMENT",
            f"unknown request field(s): {', '.join(unknown)}",
        )

    if "id" not in payload or not valid_id(raw_id):
        return None, error_response(
            None, "INVALID_ARGUMENT", "id is required and must be a string or a number"
        )
    if isinstance(raw_id, str) and not is_utf8_text(raw_id):
        # The id cannot be echoed: a lone surrogate cannot be written to stdout.
        return None, error_response(
            None, "INVALID_ARGUMENT", "id must be valid Unicode text (it contains a lone surrogate)"
        )

    if payload.get("type") != "analyze":
        return None, error_response(
            echoed_id,
            "INVALID_ARGUMENT",
            f"type must be 'analyze': {payload.get('type')!r}",
        )

    protocol_version = payload.get("protocolVersion")
    if protocol_version is not None and protocol_version != PROTOCOL_VERSION:
        return None, error_response(
            echoed_id,
            "INVALID_ARGUMENT",
            f"unsupported protocolVersion: {protocol_version!r}",
        )

    max_nodes = payload.get("maxNodes")
    if max_nodes is not None:
        if isinstance(max_nodes, bool) or not isinstance(max_nodes, int):
            return None, error_response(echoed_id, "INVALID_ARGUMENT", "maxNodes must be an integer")
        if not (1 <= max_nodes <= MAX_RESPONSE_NODES):
            return None, error_response(
                echoed_id,
                "INVALID_ARGUMENT",
                f"maxNodes must be in the range 1..{MAX_RESPONSE_NODES}: {max_nodes}",
            )

    files = payload.get("files")
    if not isinstance(files, list) or len(files) == 0:
        return None, error_response(echoed_id, "INVALID_ARGUMENT", "files must be a non-empty array")
    if len(files) > MAX_FILE_COUNT:
        return None, error_response(
            echoed_id,
            "LIMIT_EXCEEDED",
            f"file count limit exceeded: {len(files)} > {MAX_FILE_COUNT}",
        )

    seen_paths: set = set()
    for index, item in enumerate(files):
        if not isinstance(item, dict):
            return None, error_response(
                echoed_id, "INVALID_ARGUMENT", f"files[{index}] must be an object"
            )
        unknown_file_keys = sorted(set(item.keys()) - _ALLOWED_FILE_KEYS)
        if unknown_file_keys:
            return None, error_response(
                echoed_id,
                "INVALID_ARGUMENT",
                f"files[{index}] contains unknown field(s): {', '.join(unknown_file_keys)}",
            )
        path, path_error = validate_relative_path(item.get("path"))
        if path_error is not None:
            return None, error_response(echoed_id, "INVALID_ARGUMENT", path_error)
        if path in seen_paths:
            return None, error_response(
                echoed_id, "INVALID_ARGUMENT", f"the same source path was given twice: {path}"
            )
        seen_paths.add(path)
        content = item.get("content")
        if not isinstance(content, str):
            return None, error_response(
                echoed_id, "INVALID_ARGUMENT", f"files[{index}].content must be a string"
            )
        try:
            content_bytes = len(content.encode("utf-8"))
        except UnicodeEncodeError:
            return None, error_response(
                echoed_id,
                "INVALID_ARGUMENT",
                f"files[{index}].content must be valid Unicode text (it contains a lone surrogate)",
            )
        if content_bytes > MAX_FILE_CONTENT_BYTES:
            return None, error_response(
                echoed_id,
                "LIMIT_EXCEEDED",
                f"file content size limit exceeded: {path} "
                f"({content_bytes} > {MAX_FILE_CONTENT_BYTES} bytes)",
            )

    config_files: list = []
    if "runnerConfig" in payload:
        parsed, config_error, config_code = _validate_runner_config(payload["runnerConfig"])
        if parsed is None:
            return None, error_response(echoed_id, config_code, config_error or "invalid runnerConfig")
        config_files = parsed

    request: Dict[str, Any] = {
        "id": raw_id,
        "files": [{"path": item["path"], "content": item["content"]} for item in files],
    }
    if max_nodes is not None:
        request["maxNodes"] = max_nodes
    request["runnerConfig"] = config_files
    return request, None
