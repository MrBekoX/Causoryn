# -*- coding: utf-8 -*-
"""The test runner model of a request: which Python files a bare `pytest` run
collects, under the configuration the request carries (pytestcfg.py)."""

from __future__ import annotations

import ast
import fnmatch
import posixpath
from typing import Any, Dict, List, Optional, Set, Tuple

from .pytestcfg import (
    CONFIG_NAMES,
    DEFAULT_PYTHON_FILES,
    Hooks,
    Settings,
    conftest_hooks,
    default_settings,
    fnmatch_ex,
    load_config,
    settings_from,
)

_NEVER_TEST_MODULES = frozenset({"conftest.py", "__init__.py"})
_TEST_DIRECTORIES = frozenset({"tests", "test"})
_MAX_CONFIG_BYTES = 1_000_000


def _parent(path: str) -> str:
    return path.rsplit("/", 1)[0] if "/" in path else ""


def _join(base: str, name: str) -> str:
    return posixpath.normpath(f"{base}/{name}" if base else name)


class RunnerModel:
    def __init__(
        self,
        python_paths: List[str],
        config_files: List[Dict[str, Any]],
        conftests: Dict[str, ast.Module],
    ) -> None:
        self.files: Set[str] = set(python_paths)
        self.directories: Set[str] = set()
        for path in python_paths:
            parent = _parent(path)
            while parent and parent not in self.directories:
                self.directories.add(parent)
                parent = _parent(parent)
        self.hooks: Dict[str, Hooks] = {_parent(path): conftest_hooks(tree) for path, tree in conftests.items()}
        # directory -> settings of the configuration file that a run in it uses.
        self.configs: Dict[str, Settings] = {}
        by_dir: Dict[str, Dict[str, Optional[str]]] = {}
        for entry in config_files:
            path, content = entry["path"], entry["content"]
            by_dir.setdefault(_parent(path), {})[path.rsplit("/", 1)[-1]] = content  # None: unreadable
        for directory, named in by_dir.items():
            for name in CONFIG_NAMES:
                if name not in named:
                    continue
                if named[name] is None:
                    options, problem = {}, "the configuration file could not be read"
                else:
                    options, problem = load_config(name, named[name])
                if options is None and problem is None:
                    continue
                self.configs[directory] = settings_from(
                    directory, options or {}, problem, self.files, self.directories
                )
                break
        self.root = self.configs.get("", default_settings(""))
        self._conflicts: Optional[Set[str]] = None

    # -- configuration lookup -------------------------------------------------
    def models(self, path: str) -> List[Settings]:
        """The settings of the runs that may collect `path`: a bare run at the
        workspace root and, when a nearer directory has a configuration file,
        a run in that directory."""
        models = [self.root]
        directory = _parent(path)
        while directory:
            nearer = self.configs.get(directory)
            if nearer is not None:
                models.append(nearer)
                break
            directory = _parent(directory)
        return models

    def _nearest_hooks(self, directory: str, name: str) -> Optional[Tuple[str, List[str]]]:
        current = directory
        while True:
            hooks = self.hooks.get(current)
            if hooks is not None:
                value = getattr(hooks, name)
                if value is not None:
                    return current, value
            if not current:
                return None
            current = _parent(current)

    def hook_uncertainty(self, path: str) -> Optional[str]:
        directory = _parent(path)
        while True:
            hooks = self.hooks.get(directory)
            if hooks is not None and hooks.unknown is not None:
                return hooks.unknown
            if not directory:
                return None
            directory = _parent(directory)

    # -- collection -----------------------------------------------------------
    def _testpath_entries(self, settings: Settings) -> List[str]:
        entries: List[str] = []
        known = self.files | self.directories
        for raw in settings.testpaths:
            pattern = raw.strip().replace("\\", "/")
            while pattern.startswith("./"):
                pattern = pattern[2:]
            pattern = pattern.rstrip("/")
            if not pattern:
                continue
            full = _join(settings.base, pattern)
            parts = full.split("/")
            for candidate in known:
                pieces = candidate.split("/")
                if len(pieces) == len(parts) and all(fnmatch.fnmatchcase(a, b) for a, b in zip(pieces, parts)):
                    entries.append(candidate)
        return sorted(set(entries))

    def _ignored(self, full: str, is_dir: bool, settings: Settings) -> bool:
        name = full.rsplit("/", 1)[-1]
        if name == "__pycache__":
            return True
        parent = _parent(full)
        found = self._nearest_hooks(parent, "ignore")
        paths = [_join(found[0], item) for item in found[1]] if found else []
        paths += [_join(settings.base, item) for item in settings.ignore]
        if full in paths:
            return True
        found = self._nearest_hooks(parent, "ignore_glob")
        globs = [_join(found[0], item) for item in found[1]] if found else []
        globs += [_join(settings.base, item) for item in settings.ignore_glob]
        if any(fnmatch.fnmatchcase("/ws/" + full, "/ws/" + glob) for glob in globs):
            return True
        if is_dir:
            return any(fnmatch_ex(pattern, full) for pattern in settings.norecursedirs)
        return False

    def collected(self, path: str, settings: Settings) -> bool:
        """True when a bare run with `settings` collects the module `path`."""
        base = settings.base
        if base and not path.startswith(base + "/"):
            return False
        segments = path.split("/")
        skipped = len(base.split("/")) if base else 0
        explicit = False
        entries = self._testpath_entries(settings) if settings.testpaths else []
        if entries:
            inside = [entry for entry in entries if path == entry or path.startswith(entry + "/")]
            if not inside:
                return False
            best = max(inside, key=len)
            explicit = best == path
            skipped = len(best.split("/"))
        for index in range(skipped, len(segments)):
            full = "/".join(segments[: index + 1])
            if self._ignored(full, index < len(segments) - 1, settings):
                return False
        if explicit:
            return True
        return any(fnmatch_ex(pattern, path) for pattern in settings.python_files)

    def _module_name(self, path: str) -> str:
        directory = _parent(path)
        parts = [path.rsplit("/", 1)[-1][:-3]]
        while directory and f"{directory}/__init__.py" in self.files:
            parts.append(directory.rsplit("/", 1)[-1])
            directory = _parent(directory)
        return ".".join(reversed(parts))

    def conflicts(self) -> Set[str]:
        """Modules that share an import name with an earlier module the root run
        collects: with the default import mode they cannot be imported."""
        if self._conflicts is None:
            groups: Dict[str, List[str]] = {}
            if not self.root.importlib_mode:
                for path in sorted(self.files):
                    if path.rsplit("/", 1)[-1] in _NEVER_TEST_MODULES:
                        continue
                    if self.collected(path, self.root):
                        groups.setdefault(self._module_name(path), []).append(path)
            # pytest visits the entries of a directory in name order: the first
            # module imports under the name, every later one is an error.
            self._conflicts = {
                path
                for members in groups.values()
                for path in sorted(members, key=lambda item: item.split("/"))[1:]
            }
        return self._conflicts

    def unittest_state(self, path: str) -> Optional[str]:
        """`"verified"` when `python -m unittest discover` from the root finds
        the module: a `test*.py` name that can be imported, below packages only."""
        name = path.rsplit("/", 1)[-1]
        if not (name.startswith("test") and name.endswith(".py") and name[:-3].isidentifier()):
            return None
        directory = _parent(path)
        while directory:
            if f"{directory}/__init__.py" not in self.files:
                return None
            directory = _parent(directory)
        return "verified"

    def conventional(self, path: str) -> bool:
        """True when the file is named like a test module: by the default
        patterns, by a configured one, or by the `tests.py` / `tests/` convention."""
        segments = path.split("/")
        name = segments[-1]
        if name in _NEVER_TEST_MODULES or not name.endswith(".py"):
            return False
        stem = name[:-3]
        if stem.startswith("test_") or stem.endswith("_test") or stem == "tests":
            return True
        if any(segment in _TEST_DIRECTORIES for segment in segments[:-1]):
            return True
        return any(fnmatch_ex(pattern, path) for model in self.models(path) for pattern in model.python_files)

    def module_state(self, path: str) -> Optional[str]:
        """`"verified"`: every run that may collect the module does, and
        nothing unreadable can change that; `"heuristic"`: it may be collected
        (or is named like a test module and a setting excludes it); None: it
        is not a test module."""
        name = path.rsplit("/", 1)[-1]
        if name in _NEVER_TEST_MODULES or not name.endswith(".py"):
            return None
        models = self.models(path)
        results = [self.collected(path, model) for model in models]
        if not any(results):
            return "heuristic" if self.conventional(path) else None
        if not all(results):
            return "heuristic"
        if any(model.unknown is not None for model in models) or "." in name[:-3]:
            # (a module name with a dot cannot be imported under its file name)
            return "heuristic"
        if self.hook_uncertainty(path) is not None or path in self.conflicts():
            return "heuristic"
        return "verified"

    def name_state(self, path: str, kind: str, name: str) -> Optional[str]:
        """`"verified"` when every run's `python_classes` (kind "class") or
        `python_functions` ("function") selects `name`, `"heuristic"` when
        only some do, None when none does."""
        from .pytestcfg import name_matches

        results = []
        for model in self.models(path):
            patterns = model.python_classes if kind == "class" else model.python_functions
            results.append(name_matches(patterns, name))
        if all(results):
            return "verified"
        return "heuristic" if any(results) else None


def empty_runner() -> RunnerModel:
    return RunnerModel([], [], {})
