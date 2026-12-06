# -*- coding: utf-8 -*-
"""Module-level import tables and file-level IMPORTS edges.

Resolution is static and path based: a dotted module name maps to the
workspace file that defines it (collector.module_paths, the same
workspace-relative module names the call resolver uses). No import is ever
executed and nothing outside the request is read.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

from .protocol import MAX_AST_DEPTH, bounded_text

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

# Compound statements whose bodies still run at import time of the module.
_MODULE_LEVEL_BLOCKS = (
    ast.If,
    ast.Try,
    ast.With,
    ast.AsyncWith,
    ast.For,
    ast.AsyncFor,
    ast.While,
)
_TRY_STAR = getattr(ast, "TryStar", None)


def relative_base(relative_path: str, level: int) -> Optional[str]:
    """Dotted package a relative import of `level` dots starts from.

    The package of a file is its directory (also for __init__.py, which *is*
    its package); each extra dot climbs one directory. None when the import
    climbs above the workspace root.
    """
    package_parts = relative_path.split("/")[:-1]
    drop = level - 1
    if drop < 0 or drop > len(package_parts):
        return None
    return ".".join(package_parts[: len(package_parts) - drop])


def _join(base: str, name: str) -> str:
    return f"{base}.{name}" if base and name else (base or name)


def register_import_bindings(analyzer: FileAnalyzer, body: List[ast.stmt]) -> None:
    """Fills `import_bindings` (call resolution) and `import_origins`
    (local name -> dotted origin; base-class resolution) from the module body."""
    for statement in body:
        if isinstance(statement, ast.Import):
            for alias in statement.names:
                bind = alias.asname or alias.name.split(".")[0]
                analyzer.import_bindings[bind] = ("module", alias.name)
                analyzer.import_origins[bind] = alias.name if alias.asname else alias.name.split(".")[0]
        elif isinstance(statement, ast.ImportFrom):
            level = statement.level or 0
            # Absolute imports (level=0) take no package base; relative
            # imports (level>0) resolve against the file's enclosing package.
            base = (relative_base(analyzer.path, level) or "") if level > 0 else ""
            module_origin = _join(base, statement.module or "")
            if statement.module is None and level > 0:
                for alias in statement.names:
                    bind = alias.asname or alias.name
                    analyzer.import_bindings[bind] = ("module", _join(base, alias.name))
                    analyzer.import_origins[bind] = _join(base, alias.name)
            else:
                for alias in statement.names:
                    bind = alias.asname or alias.name
                    analyzer.import_bindings[bind] = ("symbol", module_origin, alias.name)
                    analyzer.import_origins[bind] = _join(module_origin, alias.name)


def _module_level_imports(analyzer: FileAnalyzer) -> List[ast.stmt]:
    """Import statements of the module body, in source order, including the
    bodies of module-level if/try/with/loop blocks (never def/class bodies).
    Iterative, bounded by MAX_AST_DEPTH."""
    found: List[ast.stmt] = []
    stack: List[Tuple[ast.stmt, int]] = [(stmt, 1) for stmt in reversed(analyzer.tree.body)]
    while stack:
        statement, depth = stack.pop()
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            found.append(statement)
        elif depth < MAX_AST_DEPTH and (
            isinstance(statement, _MODULE_LEVEL_BLOCKS)
            or (_TRY_STAR is not None and isinstance(statement, _TRY_STAR))
        ):
            children: List[ast.stmt] = []
            for field in ("body", "handlers", "orelse", "finalbody"):
                for child in getattr(statement, field, []):
                    if isinstance(child, ast.ExceptHandler):
                        children.extend(child.body)
                    else:
                        children.append(child)
            stack.extend((child, depth + 1) for child in reversed(children))
    return found


# A resolved import target: ("file", relative_path) | ("external", dotted) |
# ("namespace", dotted) | ("unresolved", dotted-or-text).
_Target = Tuple[str, str]


def _classify_absolute(analyzer: FileAnalyzer, dotted: str) -> _Target:
    collector = analyzer.collector
    path = collector.module_paths.get(dotted)
    if path is not None:
        return ("file", path)
    if dotted in collector.namespace_packages():
        # A directory of workspace modules without __init__.py (PEP 420): a
        # real package, but with no file to point at.
        return ("namespace", dotted)
    if dotted.split(".", 1)[0] in collector.workspace_roots():
        # The root is a workspace package/module but this submodule is not in
        # the analysis set: neither provably internal nor a foreign package.
        return ("unresolved", dotted)
    return ("external", dotted)


def _import_targets(analyzer: FileAnalyzer, statement: ast.stmt) -> List[_Target]:
    module_paths = analyzer.collector.module_paths
    targets: List[_Target] = []
    if isinstance(statement, ast.Import):
        for alias in statement.names:
            targets.append(_classify_absolute(analyzer, alias.name))
        return targets
    assert isinstance(statement, ast.ImportFrom)
    level = statement.level or 0
    written = "." * level + (statement.module or "")
    # `from . import name` has no module part: the imported name is what is
    # missing, so it names the target (".name", "..name"), not the package.
    bare = level > 0 and statement.module is None
    if level > 0:
        base = relative_base(analyzer.path, level)
        if base is None:
            if bare:
                return [("unresolved", _bare_name(written, alias)) for alias in statement.names]
            return [("unresolved", written)]
        module = _join(base, statement.module or "")
    else:
        module = statement.module or ""
    for alias in statement.names:
        submodule = _join(module, alias.name) if alias.name != "*" else ""
        if submodule and submodule in module_paths:
            targets.append(("file", module_paths[submodule]))
        elif module in module_paths:
            targets.append(("file", module_paths[module]))
        elif bare:
            targets.append(("unresolved", _bare_name(written, alias)))
        elif level > 0:
            # A relative import is in-workspace by construction.
            targets.append(
                ("namespace", module) if module in analyzer.collector.namespace_packages() else ("unresolved", module)
            )
        elif module:
            targets.append(_classify_absolute(analyzer, module))
    return targets


def _bare_name(written: str, alias: ast.alias) -> str:
    return written if alias.name == "*" else f"{written}{alias.name}"


def emit_imports(analyzer: FileAnalyzer) -> None:
    """Emits IMPORTS edges (File -> File | UnknownExternal) for this file."""
    collector = analyzer.collector
    for statement in _module_level_imports(analyzer):
        if collector.budget_exceeded:
            return
        if isinstance(statement, ast.Import):
            written = ", ".join(alias.name for alias in statement.names)
        else:
            written = "." * (statement.level or 0) + (statement.module or "")
        shown = bounded_text(written)
        seen: set = set()
        for target in _import_targets(analyzer, statement):
            if target in seen:
                continue
            seen.add(target)
            _emit_import(analyzer, statement, shown, target)


def _emit_import(analyzer: FileAnalyzer, statement: ast.stmt, shown: str, target: _Target) -> None:
    kind, name = target
    collector = analyzer.collector
    source = analyzer.file_ref()
    ambiguity: Optional[Dict[str, Any]] = None
    if kind == "file":
        if name == analyzer.path:
            return  # a module importing itself is no dependency
        to_ref: Dict[str, Any] = {"kind": "File", "qualifiedName": name, "relativePath": name}
        resolution = "verified"
        rationale = (
            f"IMPORTS: '{shown}' in {analyzer.path} was resolved to {name} by exact "
            "in-workspace module path (verified)."
        )
    elif kind == "external":
        to_ref = analyzer.external_ref(name)
        resolution = "heuristic"
        shown_target = to_ref["qualifiedName"]
        rationale = (
            f"IMPORTS: '{shown}' in {analyzer.path} matched an external module outside the "
            "analysis set (heuristic; no semantic verification); the source is represented as "
            "an explicit UnknownExternal node."
        )
        ambiguity = {
            "candidates": [shown_target],
            "reason": "import outside the analysis set; no semantic verification",
        }
    elif kind == "namespace":
        to_ref = analyzer.external_ref(name)
        resolution = "heuristic"
        rationale = (
            f"IMPORTS: '{shown}' in {analyzer.path} names the namespace package {name} (a workspace "
            "directory of modules without __init__.py, PEP 420; heuristic: no file defines it); "
            "represented as an explicit UnknownExternal node."
        )
        ambiguity = {
            "candidates": [to_ref["qualifiedName"]],
            "reason": "PEP 420 namespace package: no __init__.py file to point at",
        }
    else:
        to_ref = analyzer.external_ref(name)
        resolution = "unresolved"
        rationale = (
            f"IMPORTS: '{shown}' in {analyzer.path} could not be resolved to a workspace file "
            "(unresolved); marked on an explicit UnknownExternal node instead of inventing a target."
        )
        collector.add_fact_warning(
            f"IMPORTS unresolved: {analyzer.path} -> '{to_ref['qualifiedName']}' "
            "(unresolved, UnknownExternal node created)"
        )
    collector.add_imports(
        source,
        to_ref,
        resolution,
        analyzer.evidence("ast-span", statement, rationale),
        ambiguity,
    )
