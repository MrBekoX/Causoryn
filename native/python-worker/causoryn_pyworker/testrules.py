# -*- coding: utf-8 -*-
"""Which `test*` definitions of a collected file pytest does not collect.

The rules are those of pytest's own source (`_pytest/python.py`):
`PyCollector.collect` returns nothing for a module or class whose `__test__`
is false; `Class.collect` returns nothing for a class that has an `__init__`
or `__new__` other than `object`'s (also an inherited one); `istestclass`
rejects abstract classes; `istestfunction` rejects fixtures and objects that
are not callable. Every answer is one of `NO` (the definition is not
collected), `MAYBE` (it may or may not be: an unread base class, a `__test__`
that is set conditionally) or `YES`. Nothing here imports or runs the code.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, List, Optional, Tuple

from .calls_util import dotted_chain
from .classgraph import MAX_FAMILY, class_graph
from .decorators import KEEPING, decorator_origin
from .heritage import resolve_base

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

NO = "no"
MAYBE = "maybe"
YES = "yes"

_FIXTURE_NAMES = frozenset({"fixture", "yield_fixture"})
_FIXTURE_ORIGINS = ("pytest.", "_pytest.", "pytest_asyncio.")
_NOT_CALLABLE = frozenset({"property", "functools.cached_property"})
_ABSTRACT_ORIGINS = frozenset(
    {"abc.abstractmethod", "abc.abstractproperty", "abc.abstractclassmethod", "abc.abstractstaticmethod"}
)
_ABC_BASES = frozenset({"abc.ABC"})
_ABC_META = frozenset({"abc.ABCMeta"})
# External bases that define neither `__init__`, `__new__` nor `__test__`.
_CLEAN_BASES = _ABC_BASES
_COMPOUND = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.Try, ast.With, ast.AsyncWith)
_TRY_STAR = getattr(ast, "TryStar", None)
_MATCH = getattr(ast, "Match", None)


def weakest(*states: Optional[str]) -> Optional[str]:
    """The least certain of the classifications "verified" / "heuristic" (None: absent)."""
    if any(state is None for state in states):
        return None
    return "heuristic" if "heuristic" in states else "verified"


def as_classification(state: str) -> Optional[str]:
    return {YES: "verified", MAYBE: "heuristic"}.get(state)


def _sub_bodies(statement: ast.stmt) -> List[List[ast.stmt]]:
    bodies: List[List[ast.stmt]] = []
    if isinstance(statement, _COMPOUND) or (_TRY_STAR is not None and isinstance(statement, _TRY_STAR)):
        for name in ("body", "orelse", "finalbody"):
            part = getattr(statement, name, None)
            if part:
                bodies.append(part)
        for handler in getattr(statement, "handlers", []):
            bodies.append(handler.body)
    elif _MATCH is not None and isinstance(statement, _MATCH):
        bodies.extend(case.body for case in statement.cases)
    return bodies


def _flag_target(node: ast.AST, target: Optional[str]) -> Tuple[bool, Optional[ast.expr]]:
    """(matches, assigned value) of a statement that sets `__test__` (of the
    scope when `target` is None, of the object `target` otherwise)."""
    if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        for item in targets:
            if target is None and isinstance(item, ast.Name) and item.id == "__test__":
                return True, getattr(node, "value", None)
            if (
                target is not None
                and isinstance(item, ast.Attribute)
                and item.attr == "__test__"
                and isinstance(item.value, ast.Name)
                and item.value.id == target
            ):
                return True, getattr(node, "value", None)
        return False, None
    if isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and target is not None:
        call = node.value
        if (
            isinstance(call.func, ast.Name)
            and call.func.id == "setattr"
            and len(call.args) >= 2
            and isinstance(call.args[0], ast.Name)
            and call.args[0].id == target
            and isinstance(call.args[1], ast.Constant)
            and call.args[1].value == "__test__"
        ):
            return True, call.args[2] if len(call.args) > 2 else None
    return False, None


def test_flag(body: List[ast.stmt], target: Optional[str] = None) -> Optional[str]:
    """`"off"` / `"on"` when a statement of `body` that runs unconditionally sets
    `__test__` to a literal false / true, `"maybe"` when it is set in another
    way (conditionally, to a computed value), None when it is not set."""
    found: List[Tuple[bool, Optional[ast.expr]]] = []
    stack: List[Tuple[ast.stmt, bool]] = [(statement, True) for statement in reversed(body)]
    while stack:
        statement, direct = stack.pop()
        matched, value = _flag_target(statement, target)
        if matched:
            found.append((direct, value))
        for part in _sub_bodies(statement):
            stack.extend((child, False) for child in reversed(part))
    if not found:
        return None
    if not all(direct for direct, _ in found):
        return "maybe"
    value = found[-1][1]
    if isinstance(value, ast.Constant):
        return "on" if value.value else "off"
    return "maybe"


def _decorated(function: Any, analyzer: FileAnalyzer, scope: Any) -> str:
    """NO for a fixture or a non-callable member, MAYBE for a decorator named
    `fixture` that is not proven to be pytest's, else YES."""
    state = YES
    for decorator in function.decorator_list:
        expression = decorator.func if isinstance(decorator, ast.Call) else decorator
        chain = dotted_chain(expression)
        if chain is None:
            continue
        origin = decorator_origin(analyzer, expression, scope)
        if chain[-1] in _FIXTURE_NAMES:
            if origin is not None and origin.startswith(_FIXTURE_ORIGINS):
                return NO
            state = MAYBE
        elif origin in _NOT_CALLABLE:
            return NO
    return state


def function_state(analyzer: FileAnalyzer, function: Any, class_qn: Optional[str]) -> str:
    """Collection state of a `test*` function (module level) or method."""
    scopes = analyzer.scopes
    if scopes is None:
        return MAYBE
    owner = scopes.classes.get(class_qn) if class_qn is not None else scopes.root
    state = _decorated(function, analyzer, owner)
    if state == NO:
        return NO
    body = scopes_body(analyzer, class_qn)
    marker = test_flag(body, function.name) if body is not None else "maybe"
    if marker == "off":
        return NO
    if marker == "maybe":
        return MAYBE
    return state


def scopes_body(analyzer: FileAnalyzer, class_qn: Optional[str]) -> Optional[List[ast.stmt]]:
    if class_qn is None:
        return analyzer.tree.body  # type: ignore[attr-defined]
    entry = analyzer.collector.class_table.get(class_qn)
    return entry.node.body if entry is not None else None


def module_state(analyzer: FileAnalyzer) -> str:
    """NO when the module sets `__test__` to false (pytest collects nothing in it)."""
    marker = test_flag(analyzer.tree.body)  # type: ignore[attr-defined]
    return {"off": NO, "maybe": MAYBE}.get(marker or "", YES)


def _linear(graph: Any, start: str) -> List[str]:
    """The class and its ancestors: depth first, bases left to right (the order of
    a single-inheritance chain; an approximation of the MRO for a diamond)."""
    order: List[str] = []
    seen = {start}
    stack = [start]
    while stack and len(order) < MAX_FAMILY:
        current = stack.pop()
        order.append(current)
        for parent in reversed(graph.parents.get(current, [])):
            if parent not in seen:
                seen.add(parent)
                stack.append(parent)
    return order


def _is_abstract_decorated(entry: Any, node: Any) -> bool:
    for decorator in node.decorator_list:
        origin = decorator_origin(entry.analyzer, decorator, entry.analyzer.scopes.root if entry.analyzer.scopes else None)
        if origin in _ABSTRACT_ORIGINS:
            return True
    return False


def _class_decorators(entry: Any) -> str:
    """NO for a `@dataclass` (it generates `__init__`), MAYBE for a decorator that
    may replace the class or add `__init__`, YES otherwise."""
    root = entry.analyzer.scopes.root if entry.analyzer.scopes else None
    state = YES
    for decorator in entry.node.decorator_list:
        expression = decorator.func if isinstance(decorator, ast.Call) else decorator
        origin = decorator_origin(entry.analyzer, expression, root)
        if origin == "dataclasses.dataclass":
            keywords = decorator.keywords if isinstance(decorator, ast.Call) else []
            init = [item for item in keywords if item.arg == "init"]
            if any(item.arg is None for item in keywords) or any(
                not (isinstance(item.value, ast.Constant) and item.value.value in (True, False)) for item in init
            ):
                state = MAYBE  # `init` is computed: the generated __init__ is not known
            elif not init or init[0].value.value is True:  # type: ignore[attr-defined]
                return NO
        elif origin is None or not (origin in KEEPING or origin.startswith("pytest.mark.")):
            state = MAYBE
    return state


def _concrete_subclass(collector: Any, graph: Any, class_qn: str, visiting: frozenset) -> bool:
    """True when a subclass of the request is collected and concrete: the
    inherited tests of an abstract base then run for it."""
    for descendant in graph.descendants(class_qn):
        entry = collector.class_table.get(descendant)
        if entry is None or descendant in visiting:
            continue
        other = entry.analyzer
        if (
            other.test_module_basis == "verified"
            and module_state(other) == YES
            and collector.runner.name_state(other.path, "class", entry.node.name) == "verified"
            and class_state(other, descendant, visiting | {class_qn}) == YES
        ):
            return True
    return False


def class_state(analyzer: FileAnalyzer, class_qn: str, visiting: frozenset = frozenset()) -> str:
    """Collection state of a `Test*` class: its bases, `__init__` / `__new__`,
    `__test__` and abstract methods, through the classes of the request."""
    collector = analyzer.collector
    graph = class_graph(collector)
    chain = _linear(graph, class_qn)
    maybe = False
    flag: Optional[str] = None
    abc_proven = False
    for qualified in chain:
        entry = collector.class_table.get(qualified)
        if entry is None:
            maybe = True
            continue
        if graph.binds(qualified, "__init__") or graph.binds(qualified, "__new__"):
            return NO
        if flag is None:
            flag = test_flag(entry.node.body)
        verdict = _class_decorators(entry)
        if verdict == NO:
            return NO
        maybe = maybe or verdict == MAYBE
        for base in entry.node.bases:
            resolution = resolve_base(entry.analyzer, base, qualified, entry.node)
            if resolution.kind in ("workspace", "skip"):
                continue
            if resolution.kind == "external" and resolution.target in _CLEAN_BASES:
                abc_proven = abc_proven or resolution.target in _ABC_BASES
                continue
            maybe = True
        for keyword in entry.node.keywords:
            origin = decorator_origin(entry.analyzer, keyword.value, entry.analyzer.scopes.root if entry.analyzer.scopes else None)
            if keyword.arg == "metaclass" and origin in _ABC_META:
                abc_proven = True
            else:
                maybe = True
    if flag == "off":
        return NO
    if flag == "maybe":
        maybe = True
    abstract = _abstract_names(collector, chain)
    if abstract:
        if abc_proven and not maybe:
            if _concrete_subclass(collector, graph, class_qn, visiting):
                return YES
            return MAYBE if graph.descendants(class_qn) else NO
        maybe = True
    return MAYBE if maybe else YES


def _abstract_names(collector: Any, chain: List[str]) -> bool:
    """True when a name that the chain declares abstract is not overridden below it."""
    names = set()
    for qualified in reversed(chain):
        entry = collector.class_table.get(qualified)
        scope = entry.analyzer.scopes.classes.get(qualified) if entry and entry.analyzer.scopes else None
        if scope is None:
            continue
        for name, bindings in scope.bindings.items():
            last = max(bindings, key=lambda binding: binding.pos)
            if last.kind == "def" and _is_abstract_decorated(entry, last.node):
                names.add(name)
            elif last.kind != "annassign":
                names.discard(name)
    return bool(names)
