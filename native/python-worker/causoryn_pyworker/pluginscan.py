# -*- coding: utf-8 -*-
"""A module-wide scan of a plugin module (a conftest.py, or a module that `-p`,
`pytest_plugins` or a star import makes pytest register) for code that may
change which items a session selects, outside the collection hooks that
`pytestcfg.hook_definitions` reads.

pytest 9.2.0 and 8.4.2: the mark plugin deselects from `config.option.keyword`
and `config.option.markexpr` in its `pytest_collection_modifyitems`
(`_pytest/mark/__init__.py` `deselect_by_keyword`, `deselect_by_mark`), so any
hook that runs before it may write them; `consider_preparse` and
`import_plugin` register a `-p` plugin before `pytest_load_initial_conftests`
rewrites `args`; pluggy's `PluginManager.register` adds the hooks of any
object, and `config.addinivalue_line` appends to an ini value that collection
reads (`norecursedirs`, `testpaths`)."""

from __future__ import annotations

import ast
from typing import Dict, List, Optional, Set

from .pytestcfg import module_statements

_REGISTERING = frozenset({"register", "import_plugin", "consider_module", "consider_pluginarg", "consider_preparse"})
_MUTATORS = frozenset({"append", "extend", "insert", "remove", "pop", "clear", "sort", "reverse", "__setitem__", "__delitem__", "__iadd__", "update", "setdefault"})
_OPTION_FIELDS = frozenset({"option", "known_args_namespace"})
_CONFIG_FIELDS = _OPTION_FIELDS | {"args", "inicfg"}
# Ini values that collection reads and that an added line can narrow (also read by `getini`).
_NARROWING_INI = frozenset({"norecursedirs", "testpaths"})
# Ini values that collection or selection reads: a line added to one of them may change which items the
# session collects. `markers` and `filterwarnings` lines do not.
_COLLECTION_INI = frozenset({
    "norecursedirs", "testpaths", "python_files", "python_classes", "python_functions", "collect_imported_tests",
    "consider_namespace_packages", "doctest_glob", "addopts", "confcutdir", "pythonpath",
})
# `config.option` fields (argparse dests of pytest 9.2.0 and 8.4.2) that decide which items are collected or
# selected, and the ones that change what the ini reads (`override_ini`, `inifilename`, `rootdir`).
_SELECTION_OPTIONS = frozenset({
    "keyword", "markexpr", "deselect", "ignore", "ignore_glob", "importmode", "lf", "failedfirst", "newfirst",
    "stepwise", "stepwise_skip", "stepwise_reset", "last_failed_no_failures", "file_or_dir", "pyargs",
    "confcutdir", "noconftest", "keepduplicates", "collect_in_virtualenv", "collectonly", "doctestmodules",
    "doctestglob", "override_ini", "inifilename", "rootdir", "plugins", "args",
})
# Reads of the options namespace that cannot write it.
_READING_CALLS = frozenset({"getattr", "hasattr", "isinstance", "print", "repr", "str"})
_CONFIG_NAMES = frozenset({"config", "early_config", "pytestconfig"})


def _is_config(node: ast.AST) -> bool:
    return (isinstance(node, ast.Name) and node.id in _CONFIG_NAMES) or (isinstance(node, ast.Attribute) and node.attr == "config")


def _is_manager(node: ast.AST, held: Set[str], helper: bool) -> bool:
    """A receiver that reads as a plugin manager: `<x>.pluginmanager`, a name bound to one and, in a
    plugin module itself, `pm` or `manager` (an application's own pluggy manager in a helper is not
    the pytest one)."""
    name = node.attr if isinstance(node, ast.Attribute) else node.id if isinstance(node, ast.Name) else ""
    return name in ("pluginmanager", "_pluginmanager") or name in held or (not helper and name in ("pm", "manager", "plugin_manager"))


def _own_args(node: ast.AST) -> bool:
    arguments = node.args  # type: ignore[attr-defined]
    return "args" in {a.arg for a in [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs]}


def _selects(name: Optional[ast.AST]) -> bool:
    """Whether the option name of a `setattr` may be a field that selects items (a name that is not a literal may)."""
    return not (isinstance(name, ast.Constant) and isinstance(name.value, str)) or name.value in _SELECTION_OPTIONS


def _loop_names(nodes: List[ast.AST]) -> Dict[int, Set[Optional[str]]]:
    """The string values that a loop target takes when the loop runs over a literal list or tuple of strings
    (`for key in (...)`) or of tuples (`for key, value in ((...), ...)`) and the body does not rebind it: by
    the id of each use of the target name inside the loop. A target that takes a value that is not a string
    literal, or is rebound, is left out."""
    found: Dict[int, Set[Optional[str]]] = {}
    for loop in nodes:
        if not isinstance(loop, (ast.For, ast.AsyncFor)) or not isinstance(loop.iter, (ast.List, ast.Tuple)):
            continue
        values: Dict[str, Set[Optional[str]]] = {}
        shaped = True  # every element has the shape of the target
        for element in loop.iter.elts:
            if isinstance(loop.target, (ast.Tuple, ast.List)):
                if not (isinstance(element, (ast.Tuple, ast.List)) and len(element.elts) == len(loop.target.elts)):
                    shaped = False
                    break
                pairs = list(zip(loop.target.elts, element.elts))
            else:
                pairs = [(loop.target, element)]
            for part, item in pairs:
                if isinstance(part, ast.Name):
                    literal = item.value if isinstance(item, ast.Constant) and isinstance(item.value, str) else None
                    values.setdefault(part.id, set()).add(literal)  # None: not a string literal
        if not shaped:
            continue
        rebound = {n.id for statement in loop.body for n in ast.walk(statement) if isinstance(n, ast.Name) and not isinstance(n.ctx, ast.Load)}
        for statement in loop.body:
            for use in ast.walk(statement):
                if isinstance(use, ast.Name) and isinstance(use.ctx, ast.Load) and use.id in values and use.id not in rebound and None not in values[use.id]:
                    found[id(use)] = values[use.id]
    return found


def configure_effects(tree: ast.Module, helper: bool = False) -> Optional[str]:
    """Why a plugin module may change the selection of the session, or None.
    The whole module is read (a hook may live in a class or a helper): a store,
    delete or `setattr` on `<x>.option.*` (also through a name bound to
    `<x>.option`), a write to `<config>.args`, a mutation of `args` inside a
    `pytest_*` function, a pluginmanager `register` / `import_plugin` /
    `consider_*` of an object that is not a class of this module, and
    `addinivalue_line` / `getini` of `norecursedirs` or `testpaths`, or with a
    name that is not a string literal. Reading an option and adding a literal
    `markers` or `filterwarnings` line are harmless. For a module that a plugin only
    imports (`helper`), registering counts only on a receiver that is `pluginmanager`."""
    classes = [s for s in module_statements(tree) if isinstance(s, ast.ClassDef)]
    local_classes = {s.name for s in classes}
    # A local class with a base that is not a class of this module (or `object`), or with such a class as a
    # base, inherits hooks that `hook_definitions` does not read: registering it is no exemption.
    inheriting: Set[str] = set()
    while True:
        more = {c.name for c in classes if c.name not in inheriting and any(
            not (isinstance(b, ast.Name) and (b.id == "object" or (b.id in local_classes and b.id not in inheriting)))
            for b in c.bases
        )}
        if not more:
            break
        inheriting |= more
    nodes = list(ast.walk(tree))
    aliases: Set[str] = set()
    managers: Set[str] = set()
    for node in nodes:
        value = node.value if isinstance(node, (ast.Assign, ast.AnnAssign)) else None
        if isinstance(value, ast.Attribute):
            names = [t.id for t in (node.targets if isinstance(node, ast.Assign) else [node.target]) if isinstance(t, ast.Name)]  # type: ignore[attr-defined]
            if value.attr in _OPTION_FIELDS:
                aliases.update(names)
            elif value.attr == "pluginmanager":
                managers.update(names)
    loop_names = _loop_names(nodes)

    def option_like(node: ast.AST) -> bool:
        return (isinstance(node, ast.Attribute) and node.attr in _OPTION_FIELDS) or (isinstance(node, ast.Name) and node.id in aliases)

    for node in nodes:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("pytest_") and _own_args(node):
            for inner in ast.walk(node):
                target = inner.target if isinstance(inner, ast.AugAssign) else None
                if isinstance(inner, ast.Subscript) and isinstance(inner.ctx, (ast.Store, ast.Del)):
                    target = inner.value
                elif isinstance(inner, ast.Call) and isinstance(inner.func, ast.Attribute) and inner.func.attr in _MUTATORS:
                    target = inner.func.value
                if isinstance(target, ast.Name) and target.id == "args":
                    return f"{node.name} changes its args"
        if isinstance(node, ast.Attribute) and isinstance(node.ctx, (ast.Store, ast.Del)):
            if (option_like(node.value) and node.attr in _SELECTION_OPTIONS) or (_is_config(node.value) and node.attr in _CONFIG_FIELDS):
                return f"sets the option {node.attr}"
        if isinstance(node, ast.Subscript) and isinstance(node.ctx, (ast.Store, ast.Del)):
            held = node.value
            if (isinstance(held, ast.Attribute) and held.attr == "__dict__" and option_like(held.value)) or (
                isinstance(held, ast.Attribute) and held.attr == "args" and _is_config(held.value)
            ):
                return "changes the options or the args of the config"
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        first = node.args[0] if node.args else None
        if isinstance(func, ast.Name) and func.id in ("setattr", "delattr", "vars") and first is not None and option_like(first):
            if func.id == "vars" or _selects(node.args[1] if len(node.args) > 1 else None):
                return f"changes an option with {func.id}"
        elif not (isinstance(func, ast.Name) and func.id in _READING_CALLS) and any(
            option_like(a) for a in [*node.args, *(k.value for k in node.keywords)]
        ):
            return f"passes the options to a call (line {node.lineno})"
        if isinstance(func, ast.Attribute):
            if func.attr in ("__setattr__", "__delattr__") and option_like(func.value) and _selects(first):
                return "changes an option with " + func.attr
            if func.attr in _MUTATORS and isinstance(func.value, ast.Attribute):
                held = func.value
                if (held.attr == "__dict__" and option_like(held.value)) or (held.attr == "args" and _is_config(held.value)):
                    return "changes the options or the args of the config"
            if func.attr in ("addinivalue_line", "getini"):
                literal = isinstance(first, ast.Constant) and isinstance(first.value, str)
                names = {first.value} if literal else loop_names.get(id(first), set())  # type: ignore[union-attr]
                if func.attr == "addinivalue_line" and not literal and not names:
                    return f"adds an ini value with a name that is not a literal (line {node.lineno})"
                changed = names & (_COLLECTION_INI if func.attr == "addinivalue_line" else _NARROWING_INI)
                if changed:
                    return f"changes the ini value {sorted(changed)[0]} (line {node.lineno})"  # type: ignore[type-var]
            if func.attr in _REGISTERING:
                if (func.attr == "register" or helper) and not _is_manager(func.value, managers, helper):
                    continue
                if func.attr == "register" and first is not None:
                    named = first.func if isinstance(first, ast.Call) else first
                    if isinstance(named, ast.Name) and named.id in local_classes and named.id not in inheriting:
                        continue
                return f"registers a plugin with {func.attr}() (line {node.lineno})"
    return None
