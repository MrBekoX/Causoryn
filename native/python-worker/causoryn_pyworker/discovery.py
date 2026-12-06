# -*- coding: utf-8 -*-
"""Test discovery rules (pytest defaults + unittest TestCase) for Test nodes.

Pure syntactic rules over the AST and the file path; the TestCase base-chain
proof lives in heritage.py. Nothing here imports or executes analyzed code.
"""

from __future__ import annotations

import ast
from typing import NamedTuple, Optional

# pytest defaults (docs.pytest.org, "Conventions for Python test discovery"):
# files `test_*.py` or `*_test.py`, `test`-prefixed functions, `Test`-prefixed
# classes without __init__; unittest's method prefix is also "test". Those
# default-pattern modules are "verified". `tests.py` (the Django/unittest
# layout) and files under a `tests` or `test` directory are NOT pytest
# defaults: projects routinely configure python_files for them, so such a
# module is a "heuristic" test module. conftest.py and __init__.py never are.
TEST_FUNCTION_PREFIX = "test"
TEST_CLASS_PREFIX = "Test"
_TEST_DIRECTORIES = frozenset({"tests", "test"})
_NEVER_TEST_MODULES = frozenset({"conftest.py", "__init__.py"})

FRAMEWORK_PYTEST = "pytest"
FRAMEWORK_UNITTEST = "unittest"


class DiscoveryStyle(NamedTuple):
    """How a class (and so its test methods) was recognised."""

    framework: str
    # "verified": the discovery rule is exact (pytest naming, or a TestCase
    # base proven through the import tables); "heuristic": an unproven base
    # whose name ends in TestCase.
    classification: str


def module_classification(relative_path: str) -> Optional[str]:
    """How `relative_path` counts as a pytest test module: "verified" for the
    default patterns (test_*.py, *_test.py), "heuristic" for the tests.py /
    tests-directory convention, None when it is not a test module."""
    segments = relative_path.split("/")
    name = segments[-1]
    if name in _NEVER_TEST_MODULES or not name.endswith(".py"):
        return None
    stem = name[:-3]
    if stem.startswith("test_") or stem.endswith("_test"):
        return "verified"
    if stem == "tests" or any(segment in _TEST_DIRECTORIES for segment in segments[:-1]):
        return "heuristic"
    return None


def has_test_prefix(name: str) -> bool:
    return name.startswith(TEST_FUNCTION_PREFIX)


def is_pytest_class(statement: ast.ClassDef) -> bool:
    """pytest collects `Test*` classes that define neither __init__ nor __new__."""
    if not statement.name.startswith(TEST_CLASS_PREFIX):
        return False
    for child in statement.body:
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) and child.name in (
            "__init__",
            "__new__",
        ):
            return False
    return True
