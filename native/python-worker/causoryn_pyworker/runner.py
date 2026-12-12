# -*- coding: utf-8 -*-
"""The test runner model of a request: which Python files a bare `pytest` run
collects, under the configuration the request carries (pytestcfg.py)."""

from __future__ import annotations

import ast
import fnmatch
import posixpath
import sys
from typing import Any, Dict, List, Optional, Set, Tuple

from .pluginscan import configure_effects
from .pytestcfg import (
    CONFIG_NAMES,
    DEFAULT_PYTHON_FILES,
    Hooks,
    Settings,
    conftest_hooks,
    default_settings,
    fnmatch_ex,
    hook_definitions,
    load_config,
    plugin_entries,
    settings_from,
    star_imports,
    binds_name,
    module_statements,
)

_NEVER_TEST_MODULES = frozenset({"conftest.py", "__init__.py"})
_TEST_DIRECTORIES = frozenset({"tests", "test"})
_MAX_CONFIG_BYTES = 1_000_000
# Plugin modules of the request that one conftest's `pytest_plugins` may reach.
MAX_PLUGIN_ENTRIES = 256
# Top-level packages whose star import binds no collection hook: the standard
# library (3.10 and later know its names) and pytest's public namespace.
_KNOWN_PLAIN_MODULES = frozenset({*getattr(sys, "stdlib_module_names", ()), "pytest"})


def _sets_plugins(tree: ast.Module) -> bool:
    """A cheap test before the full scan of `plugin_entries`: a module-level
    assignment to `pytest_plugins` or a call of a method of it."""
    for statement in module_statements(tree):
        if isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            if any(isinstance(t, ast.Name) and t.id == "pytest_plugins" for t in targets):
                return True
        elif isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
            func = statement.value.func
            if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == "pytest_plugins":
                return True
    return False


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
        modules: Optional[Dict[str, ast.Module]] = None,
    ) -> None:
        self.files: Set[str] = set(python_paths)
        self._sorted_files: List[str] = sorted(self.files)
        self.directories: Set[str] = set()
        for path in python_paths:
            parent = _parent(path)
            while parent and parent not in self.directories:
                self.directories.add(parent)
                parent = _parent(parent)
        self.modules: Dict[str, ast.Module] = modules if modules is not None else dict(conftests)
        self.hooks: Dict[str, Hooks] = {_parent(path): conftest_hooks(tree) for path, tree in conftests.items()}
        # pytest_collection_modifyitems is called through `config.hook` for every
        # item of the session: a removing one reached from any conftest, or from a
        # test module's `pytest_plugins`, makes every test of the session uncertain.
        self.session_unknown: Optional[str] = None
        for path, tree in sorted(self.modules.items()):
            is_conftest = path.rsplit("/", 1)[-1] == "conftest.py"
            if not is_conftest:
                if not _sets_plugins(tree):
                    continue
                entries, unreadable = plugin_entries(tree)
                if not entries and unreadable is None:
                    continue
            below, session = self._reached_hooks(path, tree, is_conftest)
            if below is not None and path in conftests:
                hooks = self.hooks[_parent(path)]
                self.hooks[_parent(path)] = hooks._replace(unknown=hooks.unknown or below)
            if session is not None and self.session_unknown is None:
                self.session_unknown = session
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
        # `-p NAME` in `addopts` loads a plugin for every run that uses the file: a module of
        # the request is read like a `pytest_plugins` entry of a test module (session-wide effect).
        for directory, settings in list(self.configs.items()):
            reason = self._addopts_plugins(settings) if settings.plugins else None
            if reason is not None:
                self.configs[directory] = settings._replace(unknown=settings.unknown or reason)
        self.root = self.configs.get("", default_settings(""))
        self._conflicts: Optional[Set[str]] = None

    def _reached_hooks(self, path: str, tree: ast.Module, is_conftest: bool) -> Tuple[Optional[str], Optional[str]]:
        """(why the tests below a conftest are uncertain, why every test of the
        session is) for the modules that a module makes pytest register as a
        plugin: a conftest, the modules its star imports and its `pytest_plugins`
        reach (their names become attributes of the conftest, and pluggy reads
        every attribute), and the plugins that a test module loads through
        `pytest_plugins`. Path hooks apply below the conftest; a plugin that a
        test module loads and `pytest_collection_modifyitems` apply to the session.
        An entry or a star import that names no module of the request (an
        installed plugin) changes nothing, except a star import in a conftest
        that is not the standard library or pytest: it may bind a hook."""
        return self._walk([(path, tree, True)], {path}, path, is_conftest)

    def _walk(
        self, pending: List[Tuple[str, ast.Module, bool]], seen: Set[str], path: str, is_conftest: bool
    ) -> Tuple[Optional[str], Optional[str]]:
        """The scan of `_reached_hooks` from the modules in `pending` (path, tree,
        whether it is the module that starts the scan)."""
        below: Optional[str] = None
        session: Optional[str] = None
        while pending:
            owner, module, root = pending.pop()
            if is_conftest or not root:
                found = self._scan(owner, module, "session", lambda: hook_definitions(module, session=True))
                if found is not None:
                    session = session or f"{owner} {found} (called for every item of the session)"
            if is_conftest or not root:
                found = self._scan(owner, module, "configure", lambda: configure_effects(module))
                for helper in () if found is not None else self._scan(owner, module, "helpers", lambda: self._helpers(owner, module)):
                    # a module of the request that the plugin imports (a helper it calls with the config)
                    found = self._scan(helper, self.modules[helper], "configure", lambda: configure_effects(self.modules[helper], True))
                    if found is not None:
                        found = f"calls {helper}, which {found}"
                        break
                if found is not None:
                    session = session or f"{owner} {found} (before the selection of the session)"
            if not root:
                found = self._scan(owner, module, "path", lambda: hook_definitions(module))
                if found is not None:
                    text = f"the plugin module {owner} that {path} reaches {found}"
                    if is_conftest:
                        below = below or text
                    else:
                        session = session or text
                if is_conftest and self._scan(owner, module, "ignore", lambda: binds_name(module, ("collect_ignore", "collect_ignore_glob"))):
                    below = below or f"{owner}, reached from {path}, binds collect_ignore"
            if is_conftest or not root:
                for star in self._scan(owner, module, "stars", lambda: star_imports(module)):
                    targets = self._star_targets(owner, star)
                    if not targets:
                        if (star.module or "").split(".")[0] not in _KNOWN_PLAIN_MODULES or star.level:
                            text = f"{owner} star-imports {'.' * star.level}{star.module or ''}, which is not a module of the request"
                            if is_conftest:
                                below = below or text
                            else:
                                session = session or text
                        continue
                    for target in targets:
                        if target not in seen and target in self.modules:
                            seen.add(target)
                            pending.append((target, self.modules[target], False))
            entries, unreadable = self._scan(owner, module, "entries", lambda: plugin_entries(module))
            if unreadable is not None:
                text = f"{owner}: {unreadable}"
                if is_conftest:
                    below = below or text
                else:
                    session = session or text
            if len(entries) > MAX_PLUGIN_ENTRIES or len(seen) > MAX_PLUGIN_ENTRIES:
                text = f"{owner} loads more than {MAX_PLUGIN_ENTRIES} plugin modules"
                below, session = below or text, session or text
                break
            for entry in sorted(entries):
                for target in self._modules_named(entry):
                    if target not in seen and target in self.modules:
                        seen.add(target)
                        pending.append((target, self.modules[target], False))
        return below, session

    def _addopts_plugins(self, settings: Settings) -> Optional[str]:
        seen: Set[str] = set()
        pending: List[Tuple[str, ast.Module, bool]] = []
        for name in settings.plugins:
            if name.startswith("no:"):  # a plugin that is blocked: only a module of the request matters
                if self._modules_named(name[3:].strip()):
                    return f"the option -p '{name}' disables a plugin module of the request"
                continue
            for target in self._modules_named(name):
                if target not in seen and target in self.modules:
                    seen.add(target)
                    pending.append((target, self.modules[target], False))
        if not pending:
            return None  # an installed plugin: the accepted deviation of `pytest_plugins`
        label = f"the addopts of {settings.base or 'the root'}"
        return self._walk(pending, seen, label, False)[1]

    def _helpers(self, owner: str, module: ast.Module) -> List[str]:
        """The modules of the request that `owner` imports (one hop, at any level of the module)."""
        found: List[str] = []
        for node in ast.walk(module):
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""] + [f"{node.module}.{alias.name}" if node.module else alias.name for alias in node.names if alias.name != "*"]
            else:
                continue
            for name in names:
                if isinstance(node, ast.ImportFrom) and node.level:
                    probe = ast.ImportFrom(module=name or None, names=[], level=node.level)
                    targets = self._star_targets(owner, probe)
                else:
                    targets = self._modules_named(name) if name else []
                found.extend(t for t in targets if t != owner and t in self.modules and t not in found)
            if len(found) > MAX_PLUGIN_ENTRIES:
                break
        return sorted(found)

    def _scan(self, owner: str, module: ast.Module, what: str, compute: Any) -> Any:
        cache = self.__dict__.setdefault("_scan_cache", {})
        key = (owner, id(module), what)
        if key not in cache:
            cache[key] = compute()
        return cache[key]

    def _star_targets(self, owner: str, star: ast.ImportFrom) -> List[str]:
        """The files of the request that `from <module> import *` in `owner` names."""
        if star.level:
            parts = [segment for segment in _parent(owner).split("/") if segment]
            if star.level - 1 > len(parts):
                return []
            parts = parts[: len(parts) - (star.level - 1)]
            dotted = "/".join([*parts, *(star.module.split(".") if star.module else [])])
            candidates = [f"{dotted}.py", f"{dotted}/__init__.py"] if dotted else ["__init__.py"]
            return [candidate for candidate in candidates if candidate in self.files]
        return self._modules_named(star.module) if star.module else []

    def _modules_named(self, entry: str) -> List[str]:
        """The files of the request that a dotted module name may denote (the
        name is relative to a `sys.path` root that the worker does not know, so
        any file whose dotted path ends with it counts)."""
        cache = self.__dict__.setdefault("_named_cache", {})
        if entry in cache:
            return cache[entry]
        found: List[str] = []
        cache[entry] = found
        for path in self._sorted_files:
            dotted = path[:-3].replace("/", ".") if path.endswith(".py") else ""
            if dotted.endswith(".__init__"):
                dotted = dotted[: -len(".__init__")]
            if dotted == entry or dotted.endswith("." + entry):
                found.append(path)
        return found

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

    def may_be_ignored(self, path: str) -> Optional[str]:
        """Why a `collect_ignore` / `collect_ignore_glob` change that is made by a
        method call or under a condition may prune `path` (or a directory above it)."""
        segments = path.split("/")
        for index in range(len(segments)):
            full = "/".join(segments[: index + 1])
            directory = _parent(full)
            while True:
                hooks = self.hooks.get(directory)
                if hooks is not None:
                    if any(_join(directory, item) == full for item in hooks.may_ignore):
                        return f"a conftest.py may add '{full}' to collect_ignore"
                    if any(
                        fnmatch.fnmatchcase("/ws/" + full, "/ws/" + _join(directory, item))
                        for item in hooks.may_ignore_glob
                    ):
                        return f"a conftest.py may add a pattern that matches '{full}' to collect_ignore_glob"
                if not directory:
                    break
                directory = _parent(directory)
        return None

    def hook_uncertainty(self, path: str) -> Optional[str]:
        if getattr(self, "session_unknown", None) is not None:
            return self.session_unknown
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
        """Modules that share an import name with another module the root run
        collects: with the default import mode only one can be imported."""
        if self._conflicts is None:
            groups: Dict[str, List[str]] = {}
            if not self.root.importlib_mode:
                for path in sorted(self.files):
                    if path.rsplit("/", 1)[-1] in _NEVER_TEST_MODULES:
                        continue
                    if self.collected(path, self.root):
                        groups.setdefault(self._module_name(path), []).append(path)
            # Which module imports under the name first depends on the order in
            # which the run visits its arguments (`testpaths` order, then name
            # order), so every member of a group is uncertain, not only the later ones.
            self._conflicts = {path for members in groups.values() if len(members) > 1 for path in members}
        return self._conflicts

    def unittest_state(self, path: str) -> Optional[str]:
        """`"verified"` when `python -m unittest discover` from the root finds
        the module: a `test*.py` name that can be imported, below packages only,
        and no `load_tests` of the module or of a package on its path may replace
        the suite (None then: the module is judged by pytest's collection alone)."""
        name = path.rsplit("/", 1)[-1]
        if not (name.startswith("test") and name.endswith(".py") and name[:-3].isidentifier()):
            return None
        module = self.modules.get(path)
        if module is not None and binds_name(module, ("load_tests",)):
            return None  # load_tests may replace the suite of the module
        directory = _parent(path)
        while directory:
            if f"{directory}/__init__.py" not in self.files:
                return None
            package = self.modules.get(f"{directory}/__init__.py")
            if package is not None and binds_name(package, ("load_tests",)):
                return None  # a package's load_tests decides which of its modules load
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

    def _excluded_by_ignore(self, path: str, settings: Settings) -> bool:
        """True when an explicit ignore rule (`collect_ignore`, `collect_ignore_glob`,
        `--ignore`, `--ignore-glob`, or `norecursedirs`) prunes `path` or an ancestor."""
        base = settings.base
        if base and not path.startswith(base + "/"):
            return False
        segments = path.split("/")
        skipped = len(base.split("/")) if base else 0
        entries = self._testpath_entries(settings) if settings.testpaths else []
        if entries:
            inside = [entry for entry in entries if path == entry or path.startswith(entry + "/")]
            if not inside:
                return False
            best = max(inside, key=len)
            skipped = len(best.split("/"))
        for index in range(skipped, len(segments)):
            full = "/".join(segments[: index + 1])
            if self._ignored(full, index < len(segments) - 1, settings):
                return True
        return False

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
            if (
                all(self._excluded_by_ignore(path, model) for model in models)
                and not any(model.unknown is not None for model in models)
                and self.hook_uncertainty(path) is None
            ):
                return None
            return "heuristic" if self.conventional(path) else None
        if not all(results):
            return "heuristic"
        if any(model.unknown is not None for model in models) or "." in name[:-3]:
            # (a module name with a dot cannot be imported under its file name)
            return "heuristic"
        if self.hook_uncertainty(path) is not None or self.may_be_ignored(path) is not None or path in self.conflicts():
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
