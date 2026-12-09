# -*- coding: utf-8 -*-
"""How a definition is recognised as a test: the discovery style of a class
and of a `test*` function or method.

The file part is the runner model (runner.py: configuration files, default
`norecursedirs`, `conftest.py` ignores, duplicate module names); the
definition part is testrules.py (`__test__`, fixtures, inherited `__init__`,
abstract classes). A test is `verified` only when every part is certain.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Optional

from .discovery import FRAMEWORK_PYTEST, FRAMEWORK_UNITTEST, DiscoveryStyle, has_test_prefix
from .heritage import testcase_basis
from .testrules import NO, MAYBE, as_classification, class_state, function_state, module_state, test_flag, weakest

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer


def _module_classification(analyzer: FileAnalyzer) -> Optional[str]:
    """Classification of the file as a pytest module, or None when it is not
    collected (also when its `__test__` is false)."""
    basis = analyzer.test_module_basis
    if basis is None:
        return None
    if analyzer.module_collect_state is None:
        analyzer.module_collect_state = module_state(analyzer)
    state = analyzer.module_collect_state
    if state == NO:
        return None
    return weakest(basis, as_classification(state))


def function_style(
    analyzer: FileAnalyzer,
    statement: Any,
    prefix: str,
    class_qn: Optional[str],
    class_style: Optional[DiscoveryStyle],
) -> Optional[DiscoveryStyle]:
    """Style of a `test*` definition: a function of a test module (pytest) or a
    method of a collected class; None when it is not collected."""
    name = statement.name
    named = analyzer.collector.runner.name_state(analyzer.path, "function", name)
    if named is None:
        return None
    if class_qn is not None:
        if class_style is None:
            return None
        if class_style.framework == FRAMEWORK_UNITTEST:
            return class_style if has_test_prefix(name) else None
        basis: Optional[str] = class_style.classification
    else:
        if prefix != analyzer.module:
            return None
        basis = _module_classification(analyzer)
        if basis is None:
            return None
    state = function_state(analyzer, statement, class_qn)
    if state == NO:
        return None
    classification = weakest(basis, named, as_classification(state))
    return DiscoveryStyle(FRAMEWORK_PYTEST, classification) if classification is not None else None


def _unittest_classification(analyzer: FileAnalyzer, statement: ast.ClassDef, basis: str) -> str:
    """A TestCase is found by pytest (a collected module, `__test__` not false)
    or by `unittest discover` (a `test*.py` module of a package chain); in a
    file that neither reads it is at most heuristic."""
    found = _module_classification(analyzer)
    flag = test_flag(statement.body)
    if flag == "off":
        found = None
    elif flag == "maybe":
        found = weakest(found, "heuristic")
    if analyzer.collector.runner.unittest_state(analyzer.path) == "verified":
        found = "verified"
    return weakest(basis, found or "heuristic") or "heuristic"


def class_style(
    analyzer: FileAnalyzer,
    statement: ast.ClassDef,
    qualified: str,
    prefix: str,
    in_class: bool,
    parent_style: Optional[DiscoveryStyle],
) -> Optional[DiscoveryStyle]:
    """Whether the class is collected as a test class. unittest finds
    module-level TestCase subclasses; pytest collects the classes that match
    `python_classes` in test modules, and nested ones inside a collected class."""
    top = not in_class and prefix == analyzer.module
    if top:
        basis = testcase_basis(analyzer, qualified)
        if basis is not None:
            return DiscoveryStyle(FRAMEWORK_UNITTEST, _unittest_classification(analyzer, statement, basis))
    named = analyzer.collector.runner.name_state(analyzer.path, "class", statement.name)
    if named is None:
        return None
    if in_class:
        if parent_style is None or parent_style.framework != FRAMEWORK_PYTEST:
            return None
        outer: Optional[str] = parent_style.classification
    elif top:
        outer = _module_classification(analyzer)
    else:
        return None
    if outer is None:
        return None
    state = class_state(analyzer, qualified)
    if state == NO:
        return None
    classification = weakest(outer, named, as_classification(state))
    return DiscoveryStyle(FRAMEWORK_PYTEST, classification) if classification is not None else None
