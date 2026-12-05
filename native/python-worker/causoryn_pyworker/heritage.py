# -*- coding: utf-8 -*-
"""Class hierarchy: base-class resolution, TestCase proof and INHERITS edges.

Everything is static: bases are resolved through the module's import origins,
the request-wide class table and, for names re-exported by a package
`__init__`, the importing file's own import origins. Chains are bounded
(depth, hops, dotted length) and cycle-safe.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, NamedTuple, Optional, Set, Tuple

from .calls import dotted_chain
from .protocol import MAX_AST_DEPTH, MAX_DOTTED_PARTS, bounded_name, bounded_text

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

MAX_BASE_CHAIN_DEPTH = 16
MAX_REEXPORT_HOPS = 8
# A class names a handful of bases; thousands are noise (or an attack on the
# per-base CPU). Only the first MAX_BASES_PER_CLASS are analysed, announced once.
MAX_BASES_PER_CLASS = 256

# Names that prove a unittest TestCase (a subclass of one of them is a test case).
VERIFIED_TESTCASE_NAMES = frozenset(
    {
        "unittest.TestCase",
        "unittest.case.TestCase",
        "unittest.IsolatedAsyncioTestCase",
        "unittest.async_case.IsolatedAsyncioTestCase",
    }
)

# Builtin classes (exceptions, warnings and types) a base may name without an
# import: a fixed table, the union over the supported Python versions (3.8 to
# 3.14), so the facts never depend on the interpreter that runs the worker. A
# test pins it against the running interpreter's `dir(builtins)`.
# `object` is skipped as a base: every class inherits it implicitly.
BUILTIN_CLASSES = frozenset(
    {
        # exceptions
        "ArithmeticError", "AssertionError", "AttributeError", "BaseException",
        "BaseExceptionGroup", "BlockingIOError", "BrokenPipeError", "BufferError",
        "ChildProcessError", "ConnectionAbortedError", "ConnectionError",
        "ConnectionRefusedError", "ConnectionResetError", "EOFError",
        "EnvironmentError", "Exception", "ExceptionGroup", "FileExistsError",
        "FileNotFoundError", "FloatingPointError", "GeneratorExit", "IOError",
        "ImportError", "IndentationError", "IndexError", "InterruptedError",
        "IsADirectoryError", "KeyError", "KeyboardInterrupt", "LookupError",
        "MemoryError", "ModuleNotFoundError", "NameError", "NotADirectoryError",
        "NotImplementedError", "OSError", "OverflowError", "PermissionError",
        "ProcessLookupError", "PythonFinalizationError", "RecursionError",
        "ReferenceError", "RuntimeError", "StopAsyncIteration", "StopIteration",
        "SyntaxError", "SystemError", "SystemExit", "TabError", "TimeoutError",
        "TypeError", "UnboundLocalError", "UnicodeDecodeError", "UnicodeEncodeError",
        "UnicodeError", "UnicodeTranslateError", "ValueError", "WindowsError",
        "ZeroDivisionError",
        # warnings
        "BytesWarning", "DeprecationWarning", "EncodingWarning", "FutureWarning",
        "ImportWarning", "PendingDeprecationWarning", "ResourceWarning",
        "RuntimeWarning", "SyntaxWarning", "UnicodeWarning", "UserWarning", "Warning",
        # types
        "bool", "bytearray", "bytes", "classmethod", "complex", "dict", "enumerate",
        "filter", "float", "frozenset", "int", "list", "map", "memoryview",
        "property", "range", "reversed", "set", "slice", "staticmethod", "str",
        "super", "tuple", "type", "zip",
    }
)

_STRENGTH = {"verified": 2, "heuristic": 1}


class ClassEntry(NamedTuple):
    path: str
    analyzer: Any
    node: ast.ClassDef


class BaseResolution(NamedTuple):
    # "workspace" | "external" | "builtin" | "unresolved" | "skip" (`object`)
    kind: str
    # class qualified name (workspace) or dotted name (external/builtin); the
    # unresolved case carries the dotted text, or None for non-name bases.
    target: Optional[str]
    note: str = ""


def declared_classes(analyzer: FileAnalyzer) -> List[Tuple[str, ast.ClassDef]]:
    """Lists the classes `_declare` will declare (same traversal and qualified
    names) and registers the module- and class-scoped ones in the request class
    table; iterative. A class defined inside a function body is listed (it gets
    INHERITS edges) but never registered: it is not an attribute of the module
    or of an enclosing class, so no base expression can name it."""
    found: List[Tuple[str, ast.ClassDef]] = []
    stack: List[Tuple[ast.stmt, str, int, bool]] = [
        (stmt, analyzer.module, 1, False) for stmt in reversed(analyzer.tree.body)
    ]
    while stack:
        statement, prefix, depth, in_function = stack.pop()
        if depth > MAX_AST_DEPTH:
            continue
        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            qualified = bounded_name(f"{prefix}.{statement.name}")
            if isinstance(statement, ast.ClassDef):
                found.append((qualified, statement))
                if not in_function:
                    analyzer.collector.class_table[qualified] = ClassEntry(analyzer.path, analyzer, statement)
            nested_in_function = in_function or not isinstance(statement, ast.ClassDef)
            stack.extend(
                (child, qualified, depth + 1, nested_in_function) for child in reversed(statement.body)
            )
    return found


def _unwrap(base: ast.expr) -> ast.expr:
    """`Base[int]` / `Generic[T]` name their value expression."""
    while isinstance(base, ast.Subscript):
        base = base.value
    return base


def resolve_base(analyzer: FileAnalyzer, base: ast.expr, owner_qn: str) -> BaseResolution:
    """Resolves one base-class expression of `owner_qn` (see module docstring)."""
    chain = dotted_chain(_unwrap(base))
    if chain is None or len(chain) > MAX_DOTTED_PARTS:
        return BaseResolution("unresolved", None)
    root, rest = chain[0], chain[1:]
    collector = analyzer.collector
    local = ".".join([f"{analyzer.module}.{root}", *rest])
    if local in collector.class_table and local != owner_qn:
        return BaseResolution("workspace", local, "the same-module class definition")
    origin = analyzer.import_origins.get(root)
    if origin is not None:
        return _resolve_dotted(analyzer, ".".join([origin, *rest]), 0, set())
    if not rest and root not in analyzer.module_symbols:
        if root == "object":
            return BaseResolution("skip", None)
        if root in BUILTIN_CLASSES:
            return BaseResolution("builtin", f"builtins.{root}")
    return BaseResolution("unresolved", ".".join(chain))


def _resolve_dotted(analyzer: FileAnalyzer, dotted: str, hops: int, seen: Set[str]) -> BaseResolution:
    collector = analyzer.collector
    if dotted in collector.class_table:
        note = "the module's import bindings" if hops == 0 else "a package re-export"
        return BaseResolution("workspace", dotted, note)
    parts = dotted.split(".")
    if len(parts) > MAX_DOTTED_PARTS:
        return BaseResolution("unresolved", dotted)
    for end in range(len(parts) - 1, 0, -1):
        module = ".".join(parts[:end])
        module_path = collector.module_paths.get(module)
        if module_path is None:
            continue
        # A workspace module that does not define the class itself: follow the
        # name through that module's own imports (package __init__ re-exports).
        origin = collector.file_origins.get(module_path, {}).get(parts[end])
        if origin is not None and hops < MAX_REEXPORT_HOPS and dotted not in seen:
            seen.add(dotted)
            return _resolve_dotted(analyzer, ".".join([origin, *parts[end + 1:]]), hops + 1, seen)
        return BaseResolution("unresolved", dotted)
    if dotted in collector.module_set or parts[0] in collector.workspace_roots():
        # A module is not a class, and a workspace root that does not hold the
        # name is neither provably internal nor a foreign package.
        return BaseResolution("unresolved", dotted)
    return BaseResolution("external", dotted)


def _direct_basis(resolution: BaseResolution) -> Optional[str]:
    """TestCase proof of a base that is not a workspace class."""
    if resolution.target is None:
        return None
    if resolution.kind == "external" and resolution.target in VERIFIED_TESTCASE_NAMES:
        return "verified"
    if resolution.kind in ("external", "unresolved") and resolution.target.rsplit(".", 1)[-1].endswith(
        "TestCase"
    ):
        return "heuristic"
    return None


def _stronger(candidate: Optional[str], current: Optional[str]) -> bool:
    return candidate is not None and _STRENGTH[candidate] > _STRENGTH.get(current or "", 0)


def _testcase_table(collector: Any) -> Dict[str, str]:
    """TestCase proof of every workspace class, as a pure function of the class
    graph: a class is proven when a base chain of at most MAX_BASE_CHAIN_DEPTH
    workspace hops reaches a TestCase. Computed in synchronous rounds (round r
    adds the proofs r hops away), so the result depends neither on the order
    classes are declared or asked about, nor on cycles, and costs at most
    MAX_BASE_CHAIN_DEPTH passes over the (capped) base lists."""
    proven: Dict[str, str] = {}
    links: Dict[str, List[str]] = {}
    for class_qn, entry in collector.class_table.items():
        for base in entry.node.bases[:MAX_BASES_PER_CLASS]:
            resolution = resolve_base(entry.analyzer, base, class_qn)
            if resolution.kind == "workspace" and resolution.target is not None:
                links.setdefault(class_qn, []).append(resolution.target)
                continue
            basis = _direct_basis(resolution)
            if _stronger(basis, proven.get(class_qn)):
                proven[class_qn] = basis or ""
    for _ in range(MAX_BASE_CHAIN_DEPTH):
        updated = dict(proven)
        for class_qn, targets in links.items():
            for target in targets:
                candidate = proven.get(target)
                if _stronger(candidate, updated.get(class_qn)):
                    updated[class_qn] = candidate or ""
        if updated == proven:
            break
        proven = updated
    return proven


def testcase_basis(analyzer: FileAnalyzer, class_qn: str) -> Optional[str]:
    """`"verified"` / `"heuristic"` when the class is a unittest TestCase
    subclass, None when it is not provably one (see _testcase_table); built once
    per request."""
    collector = analyzer.collector
    if collector.testcase_table is None:
        collector.testcase_table = _testcase_table(collector)
    return collector.testcase_table.get(class_qn)


def emit_inherits(analyzer: FileAnalyzer) -> None:
    """Emits one INHERITS edge per distinct base of every declared class, over
    the first MAX_BASES_PER_CLASS bases (the cut is announced once per class)."""
    collector = analyzer.collector
    for class_qn, node in analyzer.declared_classes:
        if collector.budget_exceeded:
            return
        bases = node.bases
        if len(bases) > MAX_BASES_PER_CLASS:
            collector.add_fact_warning(
                bounded_text(
                    f"INHERITS bases truncated: {analyzer.path} '{class_qn}' declares {len(bases)} "
                    f"bases, only the first {MAX_BASES_PER_CLASS} are analysed"
                )
            )
            bases = bases[:MAX_BASES_PER_CLASS]
        owner = analyzer.ref("Class", class_qn)
        # (kind, target) of the bases already emitted for this class: a repeat
        # is skipped before any evidence is built.
        seen: Set[Tuple[str, str]] = set()
        for base in bases:
            if collector.budget_exceeded:
                return
            _emit_base(analyzer, owner, class_qn, base, seen)


def _emit_base(
    analyzer: FileAnalyzer,
    owner: Dict[str, Any],
    class_qn: str,
    base: ast.expr,
    seen: Set[Tuple[str, str]],
) -> None:
    resolution = resolve_base(analyzer, base, class_qn)
    if resolution.kind == "skip":
        return
    if resolution.target is not None:
        key = (resolution.kind, resolution.target)
        if key in seen:
            return
        seen.add(key)
    ambiguity: Optional[Dict[str, Any]] = None
    if resolution.kind == "workspace" and resolution.target is not None:
        entry: ClassEntry = analyzer.collector.class_table[resolution.target]
        if resolution.target == class_qn:
            return
        to_ref: Dict[str, Any] = {
            "kind": "Class",
            "qualifiedName": resolution.target,
            "relativePath": entry.path,
        }
        label = "verified"
        rationale = (
            f"INHERITS: class {class_qn} → {resolution.target} resolved through "
            f"{resolution.note} (verified)."
        )
    elif resolution.kind in ("external", "builtin") and resolution.target is not None:
        to_ref = analyzer.external_ref(resolution.target)
        shown = to_ref["qualifiedName"]
        label = "heuristic"
        if resolution.kind == "external":
            rationale = (
                f"INHERITS: class {class_qn} → {shown} matched as an external base class based "
                "on the import statement (heuristic; no semantic verification)."
            )
            reason = "import outside the analysis set; no semantic verification"
        else:
            rationale = (
                f"INHERITS: class {class_qn} → {shown} matched as a builtin base class (heuristic; "
                "the name is not bound in this module, no flow analysis)."
            )
            reason = "builtin name; module-level rebinding is not analysed"
        ambiguity = {"candidates": [shown], "reason": reason}
    else:
        text = resolution.target if resolution.target is not None else analyzer.render(base)
        to_ref = analyzer.external_ref(text)
        shown = to_ref["qualifiedName"]
        label = "unresolved"
        rationale = (
            f"INHERITS: heritage target '{bounded_text(shown)}' of {class_qn} could not be resolved "
            "(unresolved); marked on an explicit UnknownExternal node."
        )
        analyzer.collector.add_fact_warning(
            f"INHERITS unresolved: {analyzer.path} '{class_qn}' -> '{shown}' "
            "(unresolved, UnknownExternal node created)"
        )
    analyzer.collector.add_inherits(
        owner,
        to_ref,
        label,
        analyzer.evidence("ast-span", base, rationale),
        ambiguity,
    )
