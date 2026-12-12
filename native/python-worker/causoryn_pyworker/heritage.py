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

from .bindings import stable_definition
from .calls_util import dotted_chain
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
    # "workspace" | "rebound" (a workspace class whose name may denote another
    # object) | "external" | "builtin" | "unresolved" | "skip" (`object`)
    kind: str
    # class qualified name (workspace) or dotted name (external/builtin); the
    # unresolved case carries the dotted text, or None for non-name bases.
    target: Optional[str]
    note: str = ""
    # file of a workspace class that the request class table does not hold (a
    # class defined in a function body)
    path: Optional[str] = None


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


def resolve_base(
    analyzer: FileAnalyzer, base: ast.expr, owner_qn: str, owner: Optional[ast.ClassDef] = None
) -> BaseResolution:
    """Resolves one base-class expression of `owner_qn` (see module docstring).
    The base expression is evaluated in the scope that contains the class
    statement: a name that scope binds (a parameter, a local, a class of a
    function or of an enclosing class body) is not the module-level name."""
    chain = dotted_chain(_unwrap(base))
    if chain is None or len(chain) > MAX_DOTTED_PARTS:
        return BaseResolution("unresolved", None)
    root, rest = chain[0], chain[1:]
    collector = analyzer.collector
    if analyzer.scopes is None:
        return BaseResolution("unresolved", ".".join(chain))
    inner = analyzer.scopes.scope_of(owner) if owner is not None else None
    enclosing = inner.parent if inner is not None else analyzer.scopes.root
    kind, defining = enclosing.resolve(root) if enclosing is not None else ("global", None)
    if kind in ("local", "free") and defining is not None:
        return _local_base(analyzer, defining, root, rest, chain)
    module = analyzer.scopes.root
    local = ".".join([f"{analyzer.module}.{root}", *rest])
    if local in collector.class_table and local != owner_qn:
        reason = _segments_rebind(analyzer, analyzer.module, [root, *rest], _position(owner))
        if reason is None:
            return BaseResolution("workspace", local, "the same-module class definition")
        return BaseResolution("rebound", local, reason)
    origin = analyzer.import_origins.get(root)
    if origin is not None:
        resolved = _resolve_dotted(analyzer, ".".join([origin, *rest]), 0, set())
        conflict = _import_conflict(module, root, _position(owner))
        if conflict is not None and resolved.kind == "workspace":
            return BaseResolution("rebound", resolved.target, conflict)
        return resolved
    if not rest and root not in analyzer.module_symbols:
        if root == "object":
            return BaseResolution("skip", None)
        if root in BUILTIN_CLASSES:
            return BaseResolution("builtin", f"builtins.{root}")
    return BaseResolution("unresolved", ".".join(chain))


def _position(node: Optional[ast.AST]) -> Optional[Tuple[int, int]]:
    return (node.lineno, node.col_offset) if node is not None else None


def _import_conflict(module: Any, name: str, before: Optional[Tuple[int, int]]) -> Optional[str]:
    """Why the module-level name `name`, bound by an import, may denote something
    else when the class statement at `before` evaluates its bases."""
    bindings = [
        b for b in module.bindings.get(name, [])
        if b.kind != "annassign" and (before is None or b.pos < before)
    ]
    if name in module.global_writes:
        return f"a function declares '{name}' global and rebinds it"
    if len(bindings) > 1 and not all(
        isinstance(b.node, ast.Import) and b.alias is not None and b.alias.asname is None for b in bindings
    ):
        return f"'{name}' is bound more than once at module level"
    return None


def _local_base(
    analyzer: FileAnalyzer, defining: Any, root: str, rest: List[str], chain: List[str]
) -> BaseResolution:
    """A base named by a binding of a function or class scope."""
    bindings = defining.bindings.get(root, [])
    if len(bindings) == 1 and not rest and bindings[0].kind == "class" and bindings[0].direct:
        qualified = bounded_name(f"{defining.qn}.{root}")
        if qualified in analyzer.collector.class_table:
            return BaseResolution("workspace", qualified, "the class definition of the enclosing scope")
        if defining.kind == "function":
            return BaseResolution("workspace", qualified, "the class definition of the enclosing function", analyzer.path)
    return BaseResolution("unresolved", ".".join(chain))


def _resolve_dotted(analyzer: FileAnalyzer, dotted: str, hops: int, seen: Set[str]) -> BaseResolution:
    collector = analyzer.collector
    if dotted in collector.class_table:
        note = "the module's import bindings" if hops == 0 else "a package re-export"
        reason = _defining_module_rebinds(collector.class_table[dotted], dotted)
        if reason is not None:
            return BaseResolution("rebound", dotted, reason)
        return BaseResolution("workspace", dotted, note)
    parts = dotted.split(".")
    if len(parts) > MAX_DOTTED_PARTS:
        return BaseResolution("unresolved", dotted)
    for end in range(len(parts) - 1, 0, -1):
        module = ".".join(parts[:end])
        module_path = collector.resolve_module_path(module, analyzer.path)
        if module_path is None:
            continue
        canon_dotted = ".".join([collector.canonical_module_of_path(module_path), *parts[end:]])
        if canon_dotted in collector.class_table:
            note = "the module's import bindings" if hops == 0 else "a package re-export"
            reason = _defining_module_rebinds(collector.class_table[canon_dotted], canon_dotted)
            if reason is not None:
                return BaseResolution("rebound", canon_dotted, reason)
            return BaseResolution("workspace", canon_dotted, note)
        # A workspace module that does not define the class itself: follow the
        # name through that module's own imports (package __init__ re-exports).
        origin = collector.file_origins.get(module_path, {}).get(parts[end])
        if origin is not None and hops < MAX_REEXPORT_HOPS and dotted not in seen:
            seen.add(dotted)
            target = _resolve_dotted(analyzer, ".".join([origin, *parts[end + 1:]]), hops + 1, seen)
            reason = _reexport_rebinds(collector.analyzers.get(module_path), parts[end])
            if reason is not None and target.kind == "workspace":
                return BaseResolution("rebound", target.target, reason)
            return target
        return BaseResolution("unresolved", dotted)
    if dotted in collector.module_set or collector.is_workspace_root(parts[0], analyzer.path):
        # A module is not a class, and a workspace root that does not hold the
        # name is neither provably internal nor a foreign package.
        return BaseResolution("unresolved", dotted)
    return BaseResolution("external", dotted)


def _defining_module_rebinds(entry: Any, dotted: str) -> Optional[str]:
    """Why a module-level class `dotted` (or a class nested in one) may not be the
    object its name denotes once its defining module has run (an accelerator
    import, an assignment, a `global` write after the class statement; for a
    nested class also a rebinding in the body of an enclosing class)."""
    defining = entry.analyzer
    prefix = defining.module + "."
    if defining.scopes is None or not dotted.startswith(prefix):
        return None
    return _segments_rebind(defining, defining.module, dotted[len(prefix):].split("."), None)


def _segments_rebind(
    analyzer: Any, module_qn: str, names: List[str], before: Optional[Tuple[int, int]]
) -> Optional[str]:
    """`stable_definition` of every name of the path `names` (a class, then a class
    nested in it, ...) below the module `module_qn`; `before` limits the first
    name to the bindings that precede that position."""
    prefix = module_qn
    for index, segment in enumerate(names):
        scope = analyzer.scopes.root if index == 0 else analyzer.scopes.classes.get(prefix)
        reason = stable_definition(analyzer, scope, segment, before if index == 0 else None)
        if reason is not None:
            return reason
        prefix = f"{prefix}.{segment}"
    return None


def _reexport_rebinds(reexporter: Any, name: str) -> Optional[str]:
    """Why a package `__init__` that re-exports `name` through an import may
    bind it to something else: a binding that is no top-level import statement
    (an import under `try`/`if`/`with`/a loop, an assignment, a `def`, a class)
    or a `global` write. Several top-level imports are fine: the last wins."""
    if reexporter is None or reexporter.scopes is None:
        return None
    root = reexporter.scopes.root
    if name in root.global_writes:
        return f"a function declares '{name}' global and rebinds it in {reexporter.module}"
    top = {id(statement) for statement in reexporter.tree.body}
    bound = [b for b in root.bindings.get(name, []) if b.kind != "annassign"]
    if any(b.kind != "import" or id(b.node) not in top for b in bound):
        return f"'{name}' is also bound by a statement that is not a top-level import in {reexporter.module}"
    return None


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
            resolution = resolve_base(entry.analyzer, base, class_qn, entry.node)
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
            _emit_base(analyzer, owner, class_qn, base, seen, node)


def _emit_base(
    analyzer: FileAnalyzer,
    owner: Dict[str, Any],
    class_qn: str,
    base: ast.expr,
    seen: Set[Tuple[str, str]],
    node: Optional[ast.ClassDef] = None,
) -> None:
    resolution = resolve_base(analyzer, base, class_qn, node)
    if resolution.kind == "skip":
        return
    if resolution.target is not None:
        key = (resolution.kind, resolution.target)
        if key in seen:
            return
        seen.add(key)
    ambiguity: Optional[Dict[str, Any]] = None
    if resolution.kind in ("workspace", "rebound") and resolution.target is not None:
        known = analyzer.collector.class_table.get(resolution.target)
        if resolution.target == class_qn:
            return
        target_path = known.path if known is not None else (resolution.path or analyzer.path)
        to_ref: Dict[str, Any] = {
            "kind": "Class",
            "qualifiedName": resolution.target,
            "relativePath": target_path,
        }
        if resolution.kind == "workspace":
            label = "verified"
            rationale = (
                f"INHERITS: class {class_qn} → {resolution.target} resolved through "
                f"{resolution.note} (verified)."
            )
        else:
            label = "heuristic"
            rationale = (
                f"INHERITS: class {class_qn} → {resolution.target} is a candidate (heuristic): "
                f"{bounded_text(resolution.note)}."
            )
            ambiguity = {"candidates": [resolution.target], "reason": bounded_text(resolution.note)}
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
