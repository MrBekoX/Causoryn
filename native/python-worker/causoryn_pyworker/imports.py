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


def import_binding(
    path: str, statement: ast.stmt, alias: ast.alias, collector: Optional[Any] = None
) -> Tuple[str, Tuple[str, ...], str]:
    """(bound name, call binding, dotted origin) of one name of an import statement."""
    if isinstance(statement, ast.Import):
        bind = alias.asname or alias.name.split(".")[0]
        return bind, ("module", alias.name), alias.name if alias.asname else alias.name.split(".")[0]
    assert isinstance(statement, ast.ImportFrom)
    level = statement.level or 0
    bind = alias.asname or alias.name
    if level > 0 and collector is not None:
        mod_file, sub_file, _ = collector.resolve_relative_import(path, level, statement.module, alias.name)
        if statement.module is None and sub_file is not None:
            sub_mod = collector.canonical_module_of_path(sub_file)
            return bind, ("module", sub_mod), sub_mod
        if mod_file is not None:
            mod_canon = collector.canonical_module_of_path(mod_file)
            return bind, ("symbol", mod_canon, alias.name), _join(mod_canon, alias.name)
    # Absolute imports (level=0) take no package base; relative imports
    # (level>0) resolve against the file's enclosing package.
    base = (relative_base(path, level) or "") if level > 0 else ""
    module_origin = _join(base, statement.module or "")
    if statement.module is None and level > 0:
        return bind, ("module", _join(base, alias.name)), _join(base, alias.name)
    return bind, ("symbol", module_origin, alias.name), _join(module_origin, alias.name)


def register_import_bindings(analyzer: FileAnalyzer, body: List[ast.stmt]) -> None:
    """Fills `import_bindings` (call resolution), `import_origins` (base-class
    resolution) from direct module-body imports, and `conditional_import_bindings`
    from imports inside module-level if/try/with/loop blocks."""
    direct_ids: set = set()
    for statement in body:
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            direct_ids.add(id(statement))
            for alias in statement.names:
                if alias.name == "*":
                    continue
                bind, binding, origin = import_binding(analyzer.path, statement, alias, analyzer.collector)
                analyzer.import_bindings[bind] = binding
                analyzer.import_origins[bind] = origin
    for statement, _ in _module_level_imports(analyzer):
        if id(statement) in direct_ids:
            continue
        for alias in statement.names:
            if alias.name == "*":
                continue
            bind, binding, _ = import_binding(analyzer.path, statement, alias, analyzer.collector)
            bucket = analyzer.conditional_import_bindings.setdefault(bind, [])
            if binding not in bucket:
                bucket.append(binding)


_GUARD_ATTRIBUTES = frozenset(
    {"TYPE_CHECKING", "version_info", "platform", "implementation", "hexversion"}
)


def _is_configuration_guard(test: ast.expr) -> bool:
    """True when the test of an `if` reads the type-checking flag or the version,
    platform or implementation of the interpreter: which branch runs depends
    on the build configuration."""
    stack: List[ast.AST] = [test]
    while stack:
        node = stack.pop()
        if isinstance(node, ast.Name) and node.id == "TYPE_CHECKING":
            return True
        if isinstance(node, ast.Attribute) and node.attr in _GUARD_ATTRIBUTES:
            return True
        stack.extend(ast.iter_child_nodes(node))
    return False


def _module_level_imports(analyzer: FileAnalyzer) -> List[Tuple[ast.stmt, Optional[str]]]:
    """Import statements of the module body, in source order, including the
    bodies of module-level if/try/with/loop blocks (never def/class bodies),
    each with the reason why it may not run (None: it runs whenever the module
    does). Iterative, bounded by MAX_AST_DEPTH."""
    found: List[Tuple[ast.stmt, Optional[str]]] = []
    stack: List[Tuple[ast.stmt, int, Optional[str]]] = [(stmt, 1, None) for stmt in reversed(analyzer.tree.body)]
    while stack:
        statement, depth, maybe = stack.pop()
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            found.append((statement, maybe))
        elif depth < MAX_AST_DEPTH and (
            isinstance(statement, _MODULE_LEVEL_BLOCKS)
            or (_TRY_STAR is not None and isinstance(statement, _TRY_STAR))
        ):
            children: List[Tuple[ast.stmt, Optional[str]]] = []
            if isinstance(statement, ast.If):
                if _is_configuration_guard(statement.test):
                    reason: Optional[str] = (
                        "the import is under a configuration guard (TYPE_CHECKING, sys.version_info "
                        "or sys.platform): which branch runs depends on the configuration"
                    )
                    branches = [(child, reason) for child in [*statement.body, *statement.orelse]]
                else:
                    reason = "the import is in a branch of an if statement that may not run"
                    constant = statement.test.value if isinstance(statement.test, ast.Constant) else None
                    isconst = isinstance(statement.test, ast.Constant)
                    branches = [(child, None if isconst and constant else reason) for child in statement.body]
                    branches += [(child, None if isconst and not constant else reason) for child in statement.orelse]
                children = [(child, maybe or branch) for child, branch in branches]
            elif isinstance(statement, (ast.For, ast.AsyncFor, ast.While)):
                loop = "the import is in a loop body that may run zero times"
                children = [(child, maybe or loop) for child in [*statement.body, *statement.orelse]]
            elif isinstance(statement, (ast.With, ast.AsyncWith)):
                children = [(child, maybe) for child in statement.body]
            else:
                # try: the body and the finally block run; a handler or the else block may not.
                alternative = "the import is in an except or else branch of a try statement that may not run"
                for child in getattr(statement, "body", []):
                    children.append((child, maybe))
                for handler in getattr(statement, "handlers", []):
                    children.extend((child, maybe or alternative) for child in handler.body)
                for child in getattr(statement, "orelse", []):
                    children.append((child, maybe or alternative))
                for child in getattr(statement, "finalbody", []):
                    children.append((child, maybe))
            stack.extend((child, depth + 1, reason) for child, reason in reversed(children))
    return found


# A resolved import target: ("file", relative_path) | ("external", dotted) |
# ("namespace", dotted) | ("unresolved", dotted-or-text).
_Target = Tuple[str, str]


def _script_sibling(analyzer: FileAnalyzer, dotted: str, path: str) -> Optional[str]:
    """The file that `import dotted` finds first when the importing file is run
    as a script: the directory of a script is `sys.path[0]`. Only for a file in
    a directory that is not a regular package (it has no `__init__.py`) and
    when that file is not the one the workspace root resolves to."""
    directory = analyzer.path.rsplit("/", 1)[0] if "/" in analyzer.path else ""
    if not directory or not all(seg.isidentifier() for seg in dotted.split(".")):
        return None
    paths = analyzer.collector.all_files or analyzer.collector.path_set()
    if f"{directory}/__init__.py" in paths:
        return None
    stem = f"{directory}/{dotted.replace('.', '/')}"
    for candidate in (f"{stem}.py", f"{stem}/__init__.py"):
        if candidate in paths and candidate != path:
            return candidate
    return None


def _classify_absolute(analyzer: FileAnalyzer, dotted: str) -> _Target:
    collector = analyzer.collector
    path = collector.resolve_module_path(dotted, analyzer.path)
    if path is not None:
        sibling = _script_sibling(analyzer, dotted, path)
        if sibling is not None:
            return ("ambiguous", f"{path}\n{sibling}")
        return ("file", path)
    if collector.is_namespace_package(dotted, analyzer.path):
        # A directory of workspace modules without __init__.py (PEP 420): a
        # real package, but with no file to point at.
        return ("namespace", dotted)
    if collector.is_workspace_root(dotted.split(".", 1)[0], analyzer.path):
        # The root is a workspace package/module but this submodule is not in
        # the analysis set: neither provably internal nor a foreign package.
        return ("unresolved", dotted)
    return ("external", dotted)


def _import_targets(analyzer: FileAnalyzer, statement: ast.stmt) -> List[_Target]:
    collector = analyzer.collector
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
        for alias in statement.names:
            mod_file, sub_file, is_ns = collector.resolve_relative_import(
                analyzer.path, level, statement.module, alias.name
            )
            if sub_file is not None:
                if mod_file is not None and mod_file != analyzer.path and _module_binds(analyzer, mod_file, alias.name):
                    targets.append(("file", mod_file))
                    targets.append(("maybe-file", sub_file))
                    continue
                targets.append(("file", sub_file))
            elif mod_file is not None:
                targets.append(("file", mod_file))
            elif bare:
                targets.append(("unresolved", _bare_name(written, alias)))
            elif is_ns:
                targets.append(("namespace", module))
            else:
                targets.append(("unresolved", module or written))
        return targets

    module = statement.module or ""
    for alias in statement.names:
        submodule = _join(module, alias.name) if alias.name != "*" else ""
        sub_path = collector.resolve_module_path(submodule, analyzer.path) if submodule else None
        mod_path = collector.resolve_module_path(module, analyzer.path) if module else None
        if sub_path is not None:
            if mod_path is not None and mod_path != analyzer.path and _module_binds(analyzer, mod_path, alias.name):
                # `from pkg import name`: an attribute that the package binds wins over
                # the submodule of the same name; the submodule is not imported here.
                targets.append(("file", mod_path))
                targets.append(("maybe-file", sub_path))
                continue
            targets.append(("file", sub_path))
        elif mod_path is not None:
            targets.append(("file", mod_path))
        elif module:
            targets.append(_classify_absolute(analyzer, module))
    return targets


def _module_binds(analyzer: FileAnalyzer, path: str, name: str) -> bool:
    """True when the module file `path` binds `name` at module level (or may,
    through a star import)."""
    other = analyzer.collector.analyzers.get(path)
    if other is None or other.scopes is None:
        return True
    root = other.scopes.root
    if root.star_imports or name in root.global_writes:
        return True
    return any(binding.kind != "annassign" for binding in root.bindings.get(name, []))


def _bare_name(written: str, alias: ast.alias) -> str:
    return written if alias.name == "*" else f"{written}{alias.name}"


def emit_imports(analyzer: FileAnalyzer) -> None:
    """Emits IMPORTS edges (File -> File | UnknownExternal) for this file."""
    collector = analyzer.collector
    for statement, maybe in _module_level_imports(analyzer):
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
            _emit_import(analyzer, statement, shown, target, maybe)


def _emit_import(
    analyzer: FileAnalyzer, statement: ast.stmt, shown: str, target: _Target, maybe: Optional[str] = None
) -> None:
    kind, name = target
    collector = analyzer.collector
    source = analyzer.file_ref()
    ambiguity: Optional[Dict[str, Any]] = None
    if kind in ("ambiguous", "maybe-file"):
        candidates = name.split("\n")
        if kind == "maybe-file":
            reason = (
                "the package binds an attribute of this name, which `from package import name` "
                "uses instead of importing the submodule"
            )
        else:
            reason = (
                "the file is run as a script: its own directory comes first on the import path, so "
                "the module may be the sibling file instead of the one the workspace root resolves to"
            )
        for path in candidates:
            if path == analyzer.path:
                continue
            collector.add_imports(
                source,
                {"kind": "File", "qualifiedName": path, "relativePath": path},
                "heuristic",
                analyzer.evidence(
                    "ast-span",
                    statement,
                    f"IMPORTS: '{shown}' in {analyzer.path} may import {path} (heuristic): {reason}.",
                ),
                {"candidates": sorted(candidates), "reason": reason},
            )
        return
    if kind == "file":
        if name == analyzer.path:
            return  # a module importing itself is no dependency
        to_ref: Dict[str, Any] = {"kind": "File", "qualifiedName": name, "relativePath": name}
        if maybe is None:
            resolution = "verified"
            rationale = (
                f"IMPORTS: '{shown}' in {analyzer.path} was resolved to {name} by exact "
                "in-workspace module path (verified)."
            )
        else:
            resolution = "heuristic"
            rationale = (
                f"IMPORTS: '{shown}' in {analyzer.path} resolves to {name} by exact in-workspace module "
                f"path, but the statement may not run (heuristic): {maybe}."
            )
            ambiguity = {"candidates": [name], "reason": maybe}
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
