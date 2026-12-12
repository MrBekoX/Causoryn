# -*- coding: utf-8 -*-
"""Configured and PyPA `src/` import roots plus relative-import path resolution.

Python projects commonly place packages under a configured source root (such as
`src/` via `[tool.setuptools.packages.find] where = ["src"]`, `app/` via
`[tool.setuptools] package-dir = {"" = "app"}` or `[tool.pytest.ini_options]
pythonpath = ["app"]`) or inside a monorepo service directory whose ancestor
contains hyphens (for example `src/services/ai-agent-service/app/...`).

All configuration parsing is purely static over the in-memory `runnerConfig`
entries already validated by the worker; nothing on disk is ever read.
"""

from __future__ import annotations

import bisect
import configparser
import posixpath
import shlex
from typing import Any, Dict, List, NamedTuple, Optional, Set, Tuple

from .protocol import module_name_from_path

# Hard ceilings preventing O(R * N) DoS from adversarial pyproject.toml / ini files.
MAX_SOURCE_ROOTS = 256
MAX_ROOT_CANDIDATES = 4096


class SourceRoot(NamedTuple):
    """One import root (`sys.path` entry) scoped to files below `scope_dir`."""

    scope_dir: str
    root_dir: str
    pkg_prefix: str
    explicit: bool


def _parent(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


def _join_dir(base: str, raw: str) -> Optional[str]:
    cleaned = raw.strip().replace("\\", "/")
    if not cleaned or cleaned.startswith("/") or (len(cleaned) >= 2 and cleaned[1] == ":"):
        return None
    combined = f"{base}/{cleaned}" if base else cleaned
    normalized = posixpath.normpath(combined)
    if normalized == ".":
        return ""
    if normalized == ".." or normalized.startswith("../"):
        return None
    return normalized


def _is_importable_subpath(relative_path: str) -> bool:
    parts = relative_path.split("/")
    stem = parts[-1][:-3] if parts[-1].endswith(".py") else parts[-1]
    names = parts[:-1] if stem == "__init__" else [*parts[:-1], stem]
    return bool(names) and all(name.isidentifier() for name in names)


def _prefer_file(candidate: str, current: str) -> bool:
    cand_pkg = candidate.endswith("/__init__.py") or candidate == "__init__.py"
    curr_pkg = current.endswith("/__init__.py") or current == "__init__.py"
    if cand_pkg != curr_pkg:
        return cand_pkg
    return candidate < current


def _toml_loads(content: str) -> Optional[Dict[str, Any]]:
    try:
        import tomllib

        data = tomllib.loads(content)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _string_list(value: Any) -> List[str]:
    if isinstance(value, str):
        try:
            return shlex.split(value)
        except ValueError:
            return [part for part in value.split() if part]
    if isinstance(value, list):
        return [item for item in value if isinstance(item, str)]
    return []


class _RootCollector:
    """Bounded collector retaining only existing source directories up to MAX_SOURCE_ROOTS."""

    def __init__(self, existing_dirs: Set[str]) -> None:
        self.existing_dirs = existing_dirs
        self.found: List[SourceRoot] = []
        self.seen: Set[Tuple[str, str, str, bool]] = set()
        self.inspected = 0

    def full(self) -> bool:
        return len(self.found) >= MAX_SOURCE_ROOTS or self.inspected >= MAX_ROOT_CANDIDATES

    def add(self, scope_dir: str, raw_dir: str, pkg_prefix: str, explicit: bool) -> None:
        if self.full():
            return
        self.inspected += 1
        root_dir = _join_dir(scope_dir, raw_dir)
        if root_dir is None or root_dir not in self.existing_dirs:
            return
        prefix = pkg_prefix.strip()
        if prefix and not all(part.isidentifier() for part in prefix.split(".")):
            return
        key = (scope_dir, root_dir, prefix, explicit)
        if key not in self.seen:
            self.seen.add(key)
            self.found.append(SourceRoot(scope_dir, root_dir, prefix, explicit))


def _existing_directories(all_files: Set[str]) -> Set[str]:
    dirs: Set[str] = set()
    if all_files:
        dirs.add("")
    for path in all_files:
        parent = _parent(path)
        while parent and parent not in dirs:
            dirs.add(parent)
            parent = _parent(parent)
    return dirs


def _roots_from_pyproject(cfg_dir: str, content: str, collector: _RootCollector) -> None:
    doc = _toml_loads(content)
    if doc is None:
        return
    tool = doc.get("tool")
    if not isinstance(tool, dict):
        return

    setuptools = tool.get("setuptools")
    if isinstance(setuptools, dict):
        pkg_dir = setuptools.get("package-dir")
        if isinstance(pkg_dir, dict):
            for pkg_name, rel_dir in pkg_dir.items():
                if collector.full():
                    return
                if isinstance(pkg_name, str) and isinstance(rel_dir, str):
                    collector.add(cfg_dir, rel_dir, pkg_name, True)
        packages = setuptools.get("packages")
        if isinstance(packages, dict):
            find_tbl = packages.get("find")
            if isinstance(find_tbl, dict) and "where" in find_tbl:
                for rel_dir in _string_list(find_tbl.get("where")):
                    if collector.full():
                        return
                    collector.add(cfg_dir, rel_dir, "", True)

    pytest_tbl = tool.get("pytest")
    if isinstance(pytest_tbl, dict):
        for source in (pytest_tbl, pytest_tbl.get("ini_options")):
            if isinstance(source, dict) and "pythonpath" in source:
                for rel_dir in _string_list(source.get("pythonpath")):
                    if collector.full():
                        return
                    collector.add(cfg_dir, rel_dir, "", True)

    poetry = tool.get("poetry")
    if isinstance(poetry, dict) and isinstance(poetry.get("packages"), list):
        for entry in poetry["packages"]:
            if collector.full():
                return
            if isinstance(entry, dict) and isinstance(entry.get("from"), str):
                collector.add(cfg_dir, entry["from"], "", True)

    pdm = tool.get("pdm")
    if isinstance(pdm, dict):
        pdm_build = pdm.get("build")
        if isinstance(pdm_build, dict):
            pdm_dir = pdm_build.get("package-dir")
            if isinstance(pdm_dir, str):
                collector.add(cfg_dir, pdm_dir, "", True)

    hatch = tool.get("hatch")
    if isinstance(hatch, dict):
        build = hatch.get("build")
        targets = build.get("targets") if isinstance(build, dict) else None
        wheel = targets.get("wheel") if isinstance(targets, dict) else None
        if isinstance(wheel, dict) and isinstance(wheel.get("packages"), list):
            for entry in wheel["packages"]:
                if collector.full():
                    return
                if isinstance(entry, str) and "/" in entry.strip("/"):
                    parent = entry.strip("/").rsplit("/", 1)[0]
                    collector.add(cfg_dir, parent, "", True)


def _roots_from_ini(name: str, cfg_dir: str, content: str, collector: _RootCollector) -> None:
    parser = configparser.RawConfigParser(strict=False, interpolation=None, delimiters=("=", ":"))
    parser.optionxform = str  # type: ignore[assignment,method-assign]
    try:
        parser.read_string(content)
    except Exception:
        return

    pytest_section = "tool:pytest" if name == "setup.cfg" else "pytest"
    if parser.has_section(pytest_section) and parser.has_option(pytest_section, "pythonpath"):
        for rel_dir in _string_list(parser.get(pytest_section, "pythonpath")):
            if collector.full():
                return
            collector.add(cfg_dir, rel_dir, "", True)

    if name == "setup.cfg":
        if parser.has_section("options") and parser.has_option("options", "package_dir"):
            raw = parser.get("options", "package_dir")
            for line in raw.splitlines():
                if collector.full():
                    return
                stripped = line.strip()
                if not stripped or "=" not in stripped:
                    continue
                pkg_name, rel_dir = stripped.split("=", 1)
                collector.add(cfg_dir, rel_dir, pkg_name, True)
        if parser.has_section("options.packages.find") and parser.has_option("options.packages.find", "where"):
            for rel_dir in _string_list(parser.get("options.packages.find", "where")):
                if collector.full():
                    return
                collector.add(cfg_dir, rel_dir, "", True)


def discover_source_roots(
    all_files: Set[str], config_files: List[Dict[str, Any]]
) -> List[SourceRoot]:
    """Discovers bounded explicit configured roots plus implicit PyPA `src/` layout roots."""
    existing_dirs = _existing_directories(all_files)
    collector = _RootCollector(existing_dirs)
    config_dirs: Set[str] = {""}

    for entry in config_files:
        path = entry.get("path")
        content = entry.get("content")
        if not isinstance(path, str) or not isinstance(content, str):
            continue
        cfg_dir = _parent(path)
        config_dirs.add(cfg_dir)
        if collector.full():
            continue
        name = path.rsplit("/", 1)[-1]
        if name == "pyproject.toml":
            _roots_from_pyproject(cfg_dir, content, collector)
        elif name in ("pytest.toml", ".pytest.toml"):
            doc = _toml_loads(content)
            pytest_tbl = doc.get("pytest") if isinstance(doc, dict) else None
            if isinstance(pytest_tbl, dict):
                for rel_dir in _string_list(pytest_tbl.get("pythonpath")):
                    if collector.full():
                        break
                    collector.add(cfg_dir, rel_dir, "", True)
        elif name in ("pytest.ini", ".pytest.ini", "tox.ini", "setup.cfg"):
            _roots_from_ini(name, cfg_dir, content, collector)

    # Implicit PyPA `src/` layout: only when `<dir>/src/` has Python files and
    # no `<dir>/src/__init__.py` (otherwise `src` is a regular package).
    explicit_keys = {(r.scope_dir, r.root_dir, r.pkg_prefix) for r in collector.found}
    for cfg_dir in sorted(config_dirs):
        if collector.full():
            break
        src_dir = "src" if not cfg_dir else f"{cfg_dir}/src"
        if src_dir not in existing_dirs:
            continue
        if (cfg_dir, src_dir, "") in explicit_keys:
            continue
        if f"{src_dir}/__init__.py" in all_files:
            continue
        collector.add(cfg_dir, "src", "", False)

    # Deepest scope_dir first (nearest project config wins), explicit before implicit.
    collector.found.sort(
        key=lambda r: (-len(r.scope_dir.split("/")) if r.scope_dir else 0, not r.explicit, r.scope_dir, r.root_dir, r.pkg_prefix)
    )
    return collector.found


class SourceRootIndex:
    """Indexes Python files under discovered source roots and resolves relative imports."""

    def __init__(self, all_files: Set[str], config_files: List[Dict[str, Any]]) -> None:
        self.all_files: Set[str] = set(all_files)
        self.roots: List[SourceRoot] = discover_source_roots(self.all_files, config_files)
        self._modules: Dict[SourceRoot, Dict[str, str]] = {}
        self._roots_top: Dict[SourceRoot, Set[str]] = {}
        self._namespaces: Dict[SourceRoot, Set[str]] = {}
        self._explicit_by_scope: Dict[str, List[SourceRoot]] = {}
        self._implicit_by_scope: Dict[str, List[SourceRoot]] = {}
        self._index_all()

    def _index_all(self) -> None:
        sorted_files = sorted(self.all_files)
        for root in self.roots:
            bucket = self._explicit_by_scope if root.explicit else self._implicit_by_scope
            bucket.setdefault(root.scope_dir, []).append(root)
            mapping: Dict[str, str] = {}
            prefix = f"{root.root_dir}/" if root.root_dir else ""
            start = bisect.bisect_left(sorted_files, prefix) if prefix else 0
            for index in range(start, len(sorted_files)):
                path = sorted_files[index]
                if prefix and not path.startswith(prefix):
                    break
                sub = path[len(prefix):] if prefix else path
                if not _is_importable_subpath(sub):
                    continue
                rel_mod = module_name_from_path(sub)
                dotted = f"{root.pkg_prefix}.{rel_mod}" if root.pkg_prefix else rel_mod
                current = mapping.get(dotted)
                if current is None or _prefer_file(path, current):
                    mapping[dotted] = path
            self._modules[root] = mapping
            self._roots_top[root] = {m.split(".", 1)[0] for m in mapping}
            ns: Set[str] = set()
            for mod in mapping:
                parts = mod.split(".")
                for end in range(1, len(parts)):
                    ns.add(".".join(parts[:end]))
            self._namespaces[root] = ns - set(mapping)

    def _applicable(self, from_path: str, explicit_only: Optional[bool] = None) -> List[SourceRoot]:
        if not self.roots:
            return []
        # Walk from deepest ancestor directory up to "" in O(path depth).
        ancestors: List[str] = []
        directory = _parent(from_path)
        while directory:
            ancestors.append(directory)
            directory = _parent(directory)
        ancestors.append("")
        matched: List[SourceRoot] = []
        for scope_dir in ancestors:
            if explicit_only is not False:
                matched.extend(self._explicit_by_scope.get(scope_dir, ()))
            if explicit_only is not True:
                matched.extend(self._implicit_by_scope.get(scope_dir, ()))
        return matched

    def resolve_explicit(self, dotted: str, from_path: str) -> Optional[str]:
        for root in self._applicable(from_path, explicit_only=True):
            found = self._modules[root].get(dotted)
            if found is not None:
                return found
        return None

    def resolve_implicit(self, dotted: str, from_path: str) -> Optional[str]:
        for root in self._applicable(from_path, explicit_only=False):
            found = self._modules[root].get(dotted)
            if found is not None:
                return found
        return None

    def is_namespace_package(self, dotted: str, from_path: str) -> bool:
        return any(dotted in self._namespaces[root] for root in self._applicable(from_path))

    def is_workspace_root(self, top: str, from_path: str) -> bool:
        return any(top in self._roots_top[root] for root in self._applicable(from_path))

    def _find_file(self, parts: List[str]) -> Optional[str]:
        if not parts:
            return "__init__.py" if "__init__.py" in self.all_files else None
        prefix = "/".join(parts)
        init_path = f"{prefix}/__init__.py"
        if init_path in self.all_files:
            return init_path
        py_path = f"{prefix}.py"
        if py_path in self.all_files:
            return py_path
        return None

    def _is_namespace_dir(self, parts: List[str]) -> bool:
        if not parts:
            return False
        prefix = "/".join(parts) + "/"
        if f"{prefix}__init__.py" in self.all_files:
            return False
        for path in self.all_files:
            if path.startswith(prefix) and _is_importable_subpath(path[len(prefix):]):
                return True
        return False

    def resolve_relative(
        self,
        from_path: str,
        level: int,
        module_name: Optional[str],
        attr_name: Optional[str] = None,
    ) -> Tuple[Optional[str], Optional[str], bool]:
        """Resolves a relative import (`level >= 1`) directly against `all_files`.

        Allows arbitrary non-identifier ancestor directories above the enclosing
        package (e.g. `src/services/ai-agent-service/app/...`) while requiring
        every climbed segment, the landing package directory, and every target
        module/attribute segment to be a valid Python identifier.

        Returns `(module_file, submodule_file, module_is_namespace)`.
        """
        dir_parts = from_path.split("/")[:-1]
        drop = level - 1
        if drop < 0 or drop > len(dir_parts):
            return None, None, False
        if drop > 0 and not all(seg.isidentifier() for seg in dir_parts[len(dir_parts) - drop:]):
            return None, None, False
        base_parts = dir_parts[: len(dir_parts) - drop]
        if base_parts and not base_parts[-1].isidentifier():
            return None, None, False
        mod_parts = module_name.split(".") if module_name else []
        if any(not seg.isidentifier() for seg in mod_parts):
            return None, None, False
        target_parts = [*base_parts, *mod_parts]
        module_file = self._find_file(target_parts)
        sub_file: Optional[str] = None
        if attr_name and attr_name != "*" and attr_name.isidentifier():
            sub_file = self._find_file([*target_parts, attr_name])
        is_ns = module_file is None and self._is_namespace_dir(target_parts)
        return module_file, sub_file, is_ns
