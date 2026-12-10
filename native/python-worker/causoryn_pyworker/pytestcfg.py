# -*- coding: utf-8 -*-
"""pytest configuration: which files a bare `pytest` run collects.

The rules are those of pytest's own source (`_pytest/config/findpaths.py`,
`_pytest/main.py`, `_pytest/python.py`): the configuration file is found by
name, in a fixed order, in the directory of the run; its `python_files`,
`testpaths` and `norecursedirs` select the files; `--ignore`, `--ignore-glob`
and the `collect_ignore` lists of the nearest `conftest.py` prune directories
and files. Anything the worker cannot read (an unparsable file, an option that
changes collection and is not modelled, a `conftest.py` hook that filters
items) makes the affected tests at most heuristic; nothing is guessed.

The worker assumes a bare `pytest` run from the workspace root. A directory
below the root that has a configuration file of its own may also be the
directory of a run, so a file below it is judged under both configurations.
"""

from __future__ import annotations

import ast
import configparser
import fnmatch
import shlex
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Sequence, Set, Tuple

# Names of the configuration files, in the precedence of pytest 9 (the older
# versions know the same names without the two toml files).
CONFIG_NAMES = (
    "pytest.toml", ".pytest.toml", "pytest.ini", ".pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg",
)
DEFAULT_PYTHON_FILES = ("test_*.py", "*_test.py")
DEFAULT_PYTHON_CLASSES = ("Test",)
DEFAULT_PYTHON_FUNCTIONS = ("test",)
DEFAULT_NORECURSEDIRS = ("*.egg", ".*", "_darcs", "build", "CVS", "dist", "node_modules", "venv", "{arch}")
# Conftest hooks that change which files, directories or items are collected.
COLLECTION_HOOKS = frozenset(
    {"pytest_ignore_collect", "pytest_collect_file", "pytest_collect_directory", "pytest_pycollect_makeitem"}
)
# Command-line options that change which items a run collects and that the
# worker does not model: the collection is unknown when one is present.
_UNMODELLED_OPTIONS = frozenset(
    {
        "--deselect", "--lf", "--last-failed", "--ff", "--failed-first", "--nf", "--new-first",
        "--sw", "--stepwise", "--rootdir", "--confcutdir", "--config-file", "--noconftest", "--pyargs",
        "--keep-duplicates", "--collect-only", "--co", "--ignore-flaky", "--durations-min",
        "--doctest-glob", "--junit-prefix", "--basetemp", "--cache-clear",
    }
)
_VALUE_OPTIONS = frozenset({"--deselect", "--rootdir", "--confcutdir", "--doctest-glob"})
# The short options of pytest's argparse parser: the flags `-s -V -h -x -v -q -l` that
# take no value (a word of joined flags such as `-qx` walks on), and the options that
# take one (`-k -m -p -c -o`, and `-W -r`, which change nothing here). A word `-kEXPR`,
# `-qk` or a TOML list item `-m EXPR` carries its value in the same word, or in the next
# one when nothing follows the letter. Any other letter (`-n` of xdist, `-nauto`) ends the walk.
_SHORT_FLAGS = frozenset("sVhxvql")
_SHORT_VALUES = frozenset("kmpcoWr")


class Settings(NamedTuple):
    base: str
    python_files: Tuple[str, ...]
    python_classes: Tuple[str, ...]
    python_functions: Tuple[str, ...]
    testpaths: Tuple[str, ...]
    norecursedirs: Tuple[str, ...]
    ignore: Tuple[str, ...]
    ignore_glob: Tuple[str, ...]
    importlib_mode: bool
    # Why the settings may not describe the run (None: they do).
    unknown: Optional[str]
    # The plugin names that `addopts` loads with `-p` (not `-p no:...`).
    plugins: Tuple[str, ...] = ()


class Hooks(NamedTuple):
    ignore: Optional[List[str]]
    ignore_glob: Optional[List[str]]
    # Why the tests below the directory are not certain (a filtering hook, a
    # `collect_ignore` that is not a literal list).
    unknown: Optional[str]
    # Paths and globs that a method call (`append`, `extend`, `insert`), an
    # augmented assignment or a binding under `if`/`try`/`with` may add to
    # `collect_ignore` / `collect_ignore_glob`: a test in such a file is not certain.
    may_ignore: Tuple[str, ...] = ()
    may_ignore_glob: Tuple[str, ...] = ()


def default_settings(base: str = "") -> Settings:
    return Settings(
        base, DEFAULT_PYTHON_FILES, DEFAULT_PYTHON_CLASSES, DEFAULT_PYTHON_FUNCTIONS, (), DEFAULT_NORECURSEDIRS,
        (), (), False, None,
    )


def _words(value: Any) -> Optional[List[str]]:
    if isinstance(value, str):
        try:
            return shlex.split(value)
        except ValueError:
            return None
    if isinstance(value, list) and all(isinstance(item, str) for item in value):
        return list(value)
    return None


def _ini_values(text: str, section: str) -> Optional[Dict[str, str]]:
    parser = configparser.RawConfigParser(strict=False, interpolation=None, delimiters=("=", ":"))
    parser.optionxform = str  # type: ignore[assignment,method-assign]
    parser.read_string(text)
    if not parser.has_section(section):
        return None
    return dict(parser.items(section))


def _toml_module() -> Any:
    try:
        import tomllib  # Python 3.11 and later

        return tomllib
    except ImportError:
        return None


def load_config(name: str, content: str) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """(options, problem): the pytest options of a configuration file; None
    options when the file holds no pytest configuration; a problem when the
    file holds some that the worker cannot read."""
    try:
        if name in ("pytest.ini", ".pytest.ini"):
            return (_ini_values(content, "pytest") or {}), None
        if name == "tox.ini":
            return _ini_values(content, "pytest"), None
        if name == "setup.cfg":
            return _ini_values(content, "tool:pytest"), None
        toml = _toml_module()
        if toml is None:
            # No TOML parser before Python 3.11: a file that names a pytest table is unreadable.
            if "pytest" in content and ("[tool.pytest" in content or name.endswith("pytest.toml")):
                return {}, "the TOML configuration needs Python 3.11 or later to be read"
            return None, None
        document = toml.loads(content)
        if name in ("pytest.toml", ".pytest.toml"):
            table = document.get("pytest", {})
            return (table if isinstance(table, dict) else {}), None
        tool = document.get("tool", {})
        pytest_table = tool.get("pytest") if isinstance(tool, dict) else None
        if not isinstance(pytest_table, dict):
            return None, None
        native = {key: value for key, value in pytest_table.items() if key != "ini_options"}
        options = pytest_table.get("ini_options")
        if native and options:
            return {}, "both [tool.pytest] and [tool.pytest.ini_options] are present"
        return (native or options or {}), None
    except Exception as error:  # an unparsable file: pytest would stop too
        return {}, f"the configuration file could not be parsed ({type(error).__name__})"


def _short_walk(word: str) -> Tuple[Optional[str], str]:
    """argparse's reading of a word of short options (`-qk`, `-ksmoke`, `-m`): the
    letter that takes a value and the text that follows it in the word."""
    for position in range(1, len(word)):
        letter = word[position]
        if letter in _SHORT_FLAGS:
            continue
        return (letter, word[position + 1:]) if letter in _SHORT_VALUES else (None, "")
    return None, ""


def _addopts(
    words: Sequence[str], files: Set[str], directories: Set[str]
) -> Tuple[List[str], List[str], bool, Optional[str], List[str]]:
    """(ignore, ignore_glob, importlib mode, unknown reason, plugin names) of an `addopts` value."""
    ignore: List[str] = []
    ignore_glob: List[str] = []
    plugins: List[str] = []
    importlib = False
    unknown: Optional[str] = None
    index = 0
    while index < len(words):
        word = words[index]
        index += 1
        if word.startswith("-") and not word.startswith("--") and len(word) > 1:
            if word.startswith("-p"):
                # `consider_preparse` reads every word: `-p NAME` and `-pNAME` (a TOML list item
                # `-p NAME` too), the name stripped.
                name = word[2:]
                if word == "-p":
                    name = words[index] if index < len(words) else ""
                    index += 1
                name = name.strip()
                blocked = name[3:].strip() if name.startswith("no:") else None
                if blocked is not None and blocked not in _COLLECTING_PLUGINS and not blocked.endswith("conftest.py") and blocked:
                    plugins.append(name)  # `no:NAME` blocks a module of the request, or nothing that collects
                elif not name or name.startswith(("no:", "=")):
                    unknown = unknown or f"the option -p '{name}' disables or changes a plugin of the run"
                else:
                    plugins.append(name)
                continue
            letter, attached = _short_walk(word)
            if letter is not None:
                if not attached and index < len(words):
                    index += 1  # the value is the next word
                if letter in "kmcop":
                    unknown = unknown or f"the option -{letter} ('{word}') changes what a run collects"
            continue
        option, equals, value = word.partition("=")
        needs_value = option in ("--ignore", "--ignore-glob", "--import-mode", "--override-ini") or option in _VALUE_OPTIONS
        if needs_value and not equals and index < len(words):
            value = words[index]
            index += 1
        if option == "--ignore":
            ignore.append(value)
        elif option == "--ignore-glob":
            ignore_glob.append(value)
        elif option == "--import-mode":
            importlib = value == "importlib"
        elif option == "--override-ini":
            unknown = unknown or f"the option {option} overrides ini values of the run"
        elif option in _UNMODELLED_OPTIONS:
            unknown = unknown or f"the option {option} changes what a run collects"
        elif not word.startswith("-"):
            stripped = word.split("::", 1)[0].rstrip("/")
            if "::" in word or stripped in files or stripped in directories:
                unknown = unknown or f"addopts names the path '{word}', which starts the collection there"
    return ignore, ignore_glob, importlib, unknown, plugins


def settings_from(
    base: str, options: Dict[str, Any], problem: Optional[str], files: Set[str], directories: Set[str]
) -> Settings:
    default = default_settings(base)
    unknown = problem

    def listed(key: str, fallback: Tuple[str, ...]) -> Tuple[str, ...]:
        nonlocal unknown
        if key not in options:
            return fallback
        words = _words(options[key])
        if words is None:
            unknown = unknown or f"the value of {key} is not readable"
            return fallback
        return tuple(words)

    words = _words(options["addopts"]) if "addopts" in options else []
    if words is None:
        unknown = unknown or "the value of addopts is not readable"
        words = []
    ignore, ignore_glob, importlib, option_unknown, plugins = _addopts(words, files, directories)
    return default._replace(
        python_files=listed("python_files", DEFAULT_PYTHON_FILES),
        python_classes=listed("python_classes", DEFAULT_PYTHON_CLASSES),
        python_functions=listed("python_functions", DEFAULT_PYTHON_FUNCTIONS),
        testpaths=listed("testpaths", ()),
        norecursedirs=listed("norecursedirs", DEFAULT_NORECURSEDIRS),
        ignore=tuple(ignore),
        ignore_glob=tuple(ignore_glob),
        importlib_mode=importlib,
        unknown=unknown or option_unknown,
        plugins=tuple(plugins),
    )


def fnmatch_ex(pattern: str, path: str) -> bool:
    """pytest's `fnmatch_ex` for a workspace-relative POSIX path: a pattern
    without a separator matches the final component, any other pattern the
    whole (absolute) path."""
    if "/" not in pattern:
        return fnmatch.fnmatchcase(path.rsplit("/", 1)[-1], pattern)
    return fnmatch.fnmatchcase("/ws/" + path, pattern if pattern.startswith("/") else "*/" + pattern)


def name_matches(patterns: Iterable[str], name: str) -> bool:
    """`python_classes` / `python_functions`: a prefix or a glob."""
    for pattern in patterns:
        if name.startswith(pattern):
            return True
        if ("*" in pattern or "?" in pattern or "[" in pattern) and fnmatch.fnmatchcase(name, pattern):
            return True
    return False


def conftest_hooks(tree: ast.Module) -> Hooks:
    """`collect_ignore`, `collect_ignore_glob` and the collection hooks of a conftest.py."""
    values: Dict[str, Optional[List[str]]] = {}
    hook = hook_definitions(tree)
    unknown: Optional[str] = f"the conftest.py {hook}" if hook else None
    for statement in tree.body:
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            for target in targets:
                if isinstance(target, ast.Name) and target.id in _IGNORE_NAMES:
                    value = statement.value
                    items = _string_items(value)
                    if items is not None and isinstance(value, (ast.List, ast.Tuple)):
                        values[target.id] = items
                    else:
                        values[target.id] = None
                        unknown = unknown or f"{target.id} is not a literal list of strings"
    may, other = _ignore_changes(tree)
    unknown = unknown or other
    for statement in module_statements(tree):
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            for alias in statement.names:
                bound = alias.asname or alias.name.split(".")[0]
                if bound in _IGNORE_NAMES:
                    unknown = unknown or f"{bound} is imported from another module"
    return Hooks(
        values.get("collect_ignore"),
        values.get("collect_ignore_glob"),
        unknown,
        tuple(sorted(may["collect_ignore"])),
        tuple(sorted(may["collect_ignore_glob"])),
    )


def plugin_entries(tree: ast.Module) -> Tuple[Set[str], Optional[str]]:
    """The module names that a module's `pytest_plugins` lists (one string, or a
    list, tuple or set of strings; also when assigned under a condition or
    extended by a call), and why they are not all known (a non-literal value)."""
    may, unknown = _name_changes(tree, ("pytest_plugins",), True)
    return may["pytest_plugins"], (f"pytest_plugins is not a literal ({unknown})" if unknown else None)


_COMPOUND = tuple(
    t
    for t in (
        ast.If, ast.Try, getattr(ast, "TryStar", None), ast.With, ast.AsyncWith, ast.For, ast.AsyncFor,
        ast.While, getattr(ast, "Match", None),
    )
    if t is not None
)


def module_statements(tree: ast.Module) -> List[ast.stmt]:
    """The statements that bind module attributes: the module body and the bodies
    of the if/try/with/loop/match blocks nested in it, at every level (never
    the body of a def or class)."""
    found: List[ast.stmt] = []
    stack: List[ast.stmt] = list(reversed(tree.body))
    while stack and len(found) < MAX_MODULE_STATEMENTS:
        statement = stack.pop()
        found.append(statement)
        if isinstance(statement, _COMPOUND):
            inner: List[ast.stmt] = []
            for field in ("body", "orelse", "finalbody"):
                inner.extend(getattr(statement, field, []) or [])
            for handler in getattr(statement, "handlers", []) or []:
                inner.extend(handler.body)
            for case in getattr(statement, "cases", []) or []:
                inner.extend(case.body)
            stack.extend(reversed(inner))
    return found


MAX_MODULE_STATEMENTS = 20000


def hook_definitions(tree: ast.Module, session: bool = False) -> Optional[str]:
    """Why a module (a conftest.py, or a plugin module that `pytest_plugins` or a
    star import reaches) may change which files or directories are collected
    (`session` false: the path hooks, applied below the conftest) or which items
    of the whole session survive (`session` true: a `pytest_collection_modifyitems`
    that may drop items; pytest calls it through `config.hook` for every item).
    A hook counts when a def of that name exists anywhere in the module (a plugin
    class registered by `pluginmanager.register` has hook methods), or when the
    module imports or assigns the name."""
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not session and node.name in COLLECTION_HOOKS:
                return f"defines the hook {node.name}"
            if session and node.name == "pytest_collection_modifyitems" and _removes_items(node, tree):
                return "removes items in pytest_collection_modifyitems"
    for statement in module_statements(tree):
        if isinstance(statement, ast.ImportFrom):
            for alias in statement.names:
                bound = alias.asname or alias.name
                if bound in _HOOK_NAMES and (bound in COLLECTION_HOOKS) != session:
                    return f"imports the hook {bound}"
        elif isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            for target in targets:
                if isinstance(target, ast.Name) and target.id in _HOOK_NAMES and (target.id in COLLECTION_HOOKS) != session:
                    return f"binds the hook {target.id}"
    return None


def star_imports(tree: ast.Module) -> List[ast.ImportFrom]:
    return [s for s in module_statements(tree) if isinstance(s, ast.ImportFrom) and any(a.name == "*" for a in s.names)]


def binds_name(tree: ast.Module, names: Iterable[str]) -> bool:
    """True when a module-level statement (also under if/try/with/loops) binds one of `names`."""
    wanted = set(names)
    for statement in module_statements(tree):
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and statement.name in wanted:
            return True
        if isinstance(statement, (ast.Import, ast.ImportFrom)):
            if any((alias.asname or alias.name.split(".")[0]) in wanted for alias in statement.names):
                return True
        for node in ast.walk(statement) if isinstance(statement, (ast.Assign, ast.AnnAssign, ast.AugAssign)) else ():
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store) and node.id in wanted:
                return True
    return False


# `-p no:NAME` removes items only for the plugins that collect them (pytest 9.2.0 and 8.4.2
# `consider_pluginarg`: it blocks NAME and pytest_NAME): the builtins `python` and `unittest`,
# the essential plugins (a UsageError), and a module of the request (checked by the runner).
_COLLECTING_PLUGINS = frozenset(
    {"python", "unittest", "pytest_python", "pytest_unittest", "mark", "main", "runner", "fixtures", "helpconfig"}
)
_IGNORE_NAMES = ("collect_ignore", "collect_ignore_glob")
_HOOK_NAMES = COLLECTION_HOOKS | {"pytest_collection_modifyitems"}
# Methods of a list that cannot add an element, and methods that add one.
_NON_ADDING = frozenset({"remove", "pop", "clear", "sort", "reverse", "copy", "index", "count"})
_ADDING = frozenset({"append", "extend", "insert"})
_BENIGN_PARENTS = (ast.Compare, ast.UnaryOp, ast.BoolOp, ast.If, ast.IfExp, ast.Assert)


def _string_items(node: Optional[ast.AST]) -> Optional[List[str]]:
    """The strings of a literal list, tuple or set of strings, or of one string constant."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)) and all(
        isinstance(item, ast.Constant) and isinstance(item.value, str) for item in node.elts
    ):
        return [item.value for item in node.elts]  # type: ignore[attr-defined]
    return None


def _ignore_changes(tree: ast.Module) -> Tuple[Dict[str, Set[str]], Optional[str]]:
    """Every use of `collect_ignore` / `collect_ignore_glob` other than a
    top-level assignment (which defines the value): the literal strings that a
    method call, an augmented assignment, an item store or a binding under a
    condition may add, and why the use is unreadable (a non-literal argument or
    value, an alias, a loop target) when it is."""
    return _name_changes(tree, _IGNORE_NAMES, False)


def _name_changes(
    tree: ast.Module, watched: Tuple[str, ...], include_top: bool
) -> Tuple[Dict[str, Set[str]], Optional[str]]:
    """The scan of `_ignore_changes` for the list variables `watched`; with
    `include_top` a top-level assignment counts too (and may be one string)."""
    may: Dict[str, Set[str]] = {name: set() for name in watched}
    unknown: Optional[str] = None
    top = {id(statement) for statement in tree.body}
    parents: Dict[int, ast.AST] = {}
    names: List[ast.Name] = []
    for node in ast.walk(tree):
        for child in ast.iter_child_nodes(node):
            parents[id(child)] = node
        if isinstance(node, ast.Name) and node.id in watched:
            names.append(node)
    for name in names:
        parent = parents.get(id(name))
        added: Optional[List[str]] = []
        if isinstance(name.ctx, ast.Del):
            continue
        if isinstance(name.ctx, ast.Store):
            if isinstance(parent, (ast.Assign, ast.AnnAssign)):
                if id(parent) in top and not include_top:
                    continue  # the defining assignment (read by conftest_hooks)
                value = parent.value
                literal = (ast.List, ast.Tuple, ast.Constant) if include_top else (ast.List, ast.Tuple)
                added = [] if value is None else (_string_items(value) if isinstance(value, literal) else None)
            elif isinstance(parent, ast.AugAssign):
                literal = (ast.List, ast.Tuple, ast.Constant) if include_top else (ast.List, ast.Tuple)
                added = _string_items(parent.value) if isinstance(parent.value, literal) else None
            else:
                added = None
        elif isinstance(parent, ast.Attribute) and parent.value is name:
            call = parents.get(id(parent))
            if parent.attr in _NON_ADDING:
                continue
            added = None
            if parent.attr in _ADDING and isinstance(call, ast.Call) and call.func is parent and not call.keywords:
                position = 1 if parent.attr == "insert" else 0
                argument = call.args[position] if len(call.args) == position + 1 else None
                if parent.attr == "extend":
                    added = _string_items(argument) if isinstance(argument, (ast.List, ast.Tuple, ast.Set)) else None
                elif isinstance(argument, ast.Constant):
                    added = _string_items(argument)
        elif isinstance(parent, ast.Subscript) and parent.value is name:
            if isinstance(parent.ctx, ast.Load):
                continue
            holder = parents.get(id(parent))
            added = None
            if isinstance(holder, (ast.Assign, ast.AugAssign)) and isinstance(holder.value, (ast.List, ast.Tuple, ast.Constant)):
                added = _string_items(holder.value)
        elif isinstance(parent, _BENIGN_PARENTS) or (
            isinstance(parent, (ast.For, ast.AsyncFor, ast.comprehension)) and parent.iter is name
        ):
            continue
        else:
            added = None
        if added is None:
            unknown = unknown or f"{name.id} is changed or used in a way the worker does not read"
        else:
            may[name.id].update(added)
    return may, unknown


_BENIGN_CALLS = frozenset({"len", "sorted", "list", "tuple", "set", "enumerate", "iter", "reversed", "any", "all", "print", "isinstance", "zip", "min", "max", "sum", "filter", "map", "id", "repr", "str"})


# Calls that read a list and keep no reference to it.
_BENIGN_CALLS = frozenset(
    {
        "len", "sorted", "list", "tuple", "set", "frozenset", "enumerate", "iter", "reversed", "any", "all",
        "print", "isinstance", "zip", "min", "max", "sum", "filter", "map", "id", "repr", "str", "bool",
    }
)
# list methods that neither remove an element nor keep a reference.
_KEEPING_METHODS = frozenset({"append", "extend", "insert", "sort", "reverse", "copy", "index", "count"})


def _removes_items(function: Any, tree: Any = None) -> bool:
    """True when a `pytest_collection_modifyitems` body may drop items from its
    list. pluggy binds the hook arguments by name (`_pytest` calls it with
    `session=`, `config=`, `items=`), so the list is the parameter named `items`
    wherever it stands; a function without that parameter cannot reach the list
    (but `session.items` is the same list). Any use of the list other than
    reading it is a removal; a same-module helper that receives it is read
    once with the same rule, and a call that cannot be followed counts as one."""
    return _uses_list(function, tree, 0)


def _uses_list(function: Any, tree: Any, depth: int) -> bool:
    arguments = function.args
    names = [a.arg for a in [*arguments.posonlyargs, *arguments.args, *arguments.kwonlyargs]]
    watched: Set[str] = {"items"} & set(names) if depth == 0 else set(names[:1])
    sessions = {"session"} & set(names) if depth == 0 else set()
    return _scan_uses(function, tree, depth, watched, sessions)


def _scan_uses(function: Any, tree: Any, depth: int, watched: Set[str], sessions: Set[str]) -> bool:
    parents: Dict[int, ast.AST] = {}
    for node in ast.walk(function):
        for child in ast.iter_child_nodes(node):
            parents[id(child)] = node
    for node in ast.walk(function):
        if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id in sessions:
            if node.attr == "items":
                return True  # session.items is the list itself
        if not (isinstance(node, ast.Name) and node.id in watched):
            continue
        parent = parents.get(id(node))
        if isinstance(node.ctx, ast.Store):
            continue  # rebinding the name does not touch the list
        if isinstance(parent, ast.Attribute) and parent.value is node:
            if parent.attr not in _KEEPING_METHODS:
                return True
            continue
        if isinstance(parent, ast.Subscript) and parent.value is node:
            if not isinstance(parent.ctx, ast.Load):
                return True
            continue
        if isinstance(parent, ast.Call) and node in [*parent.args, *[k.value for k in parent.keywords]]:
            callee = parent.func
            if isinstance(callee, ast.Name) and callee.id in _BENIGN_CALLS:
                continue
            if isinstance(callee, ast.Name) and depth == 0 and _followed(function, tree, parent, node, callee.id):
                continue
            return True
        if isinstance(parent, (ast.For, ast.AsyncFor, ast.comprehension)) and parent.iter is node:
            continue
        if isinstance(parent, _BENIGN_PARENTS):
            continue
        if isinstance(parent, ast.Expr):
            continue
        return True  # an alias, a store, a return, a container, any other use
    return False


def _followed(function: Any, tree: Any, call: ast.Call, argument: ast.AST, name: str) -> bool:
    """True when `name` is a function of the same module that receives the list
    as a parameter and does not remove from it (one hop)."""
    if tree is None:
        return False
    helpers = [
        s for s in module_statements(tree) if isinstance(s, (ast.FunctionDef, ast.AsyncFunctionDef)) and s.name == name
    ]
    if len(helpers) != 1 or any(_binds_assign(s, name) for s in module_statements(tree)):
        return False
    helper = helpers[0]
    args = [*helper.args.posonlyargs, *helper.args.args]
    if helper.args.vararg or helper.args.kwarg:
        return False
    parameter: Optional[str] = None
    if argument in call.args:
        index = call.args.index(argument)  # type: ignore[arg-type]
        if any(isinstance(a, ast.Starred) for a in call.args[: index + 1]):
            return False
        parameter = args[index].arg if index < len(args) else None
    else:
        keyword = [k.arg for k in call.keywords if k.value is argument]
        parameter = keyword[0] if keyword and keyword[0] in {a.arg for a in [*args, *helper.args.kwonlyargs]} else None
    if parameter is None:
        return False
    return not _scan_uses(helper, tree, 1, {parameter}, set())


def _binds_assign(statement: ast.stmt, name: str) -> bool:
    return isinstance(statement, ast.Assign) and any(isinstance(t, ast.Name) and t.id == name for t in statement.targets)
