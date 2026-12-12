# -*- coding: utf-8 -*-
"""Per-file AST declaration analysis, bounded expression rendering, and batch orchestration."""

from __future__ import annotations

import ast
import sys
from typing import Any, Callable, Dict, List, Optional, Tuple

from .calls import resolve_file_calls
from .collector import RequestCollector
from .bindings import exports_of
from .complexity import cyclomatic
from .discovery import DiscoveryStyle, module_classification
from .guarded import widen_guarded_definitions
from .heritage import declared_classes, emit_inherits
from .imports import emit_imports, register_import_bindings
from .runner import RunnerModel
from .protocol import (
    ANALYZER_ID,
    ANALYZER_VERSION,
    MAX_AST_DEPTH,
    MAX_RENDERED_EXPRESSION_CHARS,
    MAX_RENDER_SOURCE_BYTES_PER_FILE,
    _SOURCE_LINE,
    _UNPARSE_FRAMES_PER_LEVEL,
    _spine_depth,
    bounded_name,
    bounded_text,
    declaration_span,
    module_name_from_path,
    sha256_hex,
)
from .routes import collect_routes, emit_routes
from .scopes import ScopeTree, build_scopes
from .source_roots import SourceRootIndex
from .teststyle import class_style as class_style_of
from .teststyle import function_style


class FileAnalyzer:
    """Single-file AST analyzer writing declarations, routes, and calls to a RequestCollector."""

    def __init__(
        self,
        relative_path: str,
        content: str,
        tree: ast.AST,
        collector: RequestCollector,
        spine_depth_fn: Callable[[ast.AST, int], int] = _spine_depth,
    ) -> None:
        self.path = relative_path
        self.content = content
        self.source_hash = sha256_hex(content)
        self.module = module_name_from_path(relative_path)
        self.tree = tree
        self.collector = collector
        self._spine_depth = spine_depth_fn
        # Module-level name table: name -> (node_kind, qualified_name)
        self.module_symbols: Dict[str, Tuple[str, str]] = {}
        # Class member table: class_qualified_name -> {member_name -> (kind, qn)}
        self.class_members: Dict[str, Dict[str, Tuple[str, str]]] = {}
        # Module-level import bindings: local_name -> ("module", dotted) | ("symbol", dotted, name)
        self.import_bindings: Dict[str, Tuple[str, ...]] = {}
        # Module-level conditional/fallback import bindings (try/except, if/else, with, loops).
        self.conditional_import_bindings: Dict[str, List[Tuple[str, ...]]] = {}
        # Module-level import origins: local_name -> dotted origin of the
        # imported module or symbol (base-class resolution, heritage.py).
        self.import_origins: Dict[str, str] = {}
        # Classes `_declare` declares (qualified name, node); filled by prepare().
        self.declared_classes: List[Tuple[str, ast.ClassDef]] = []
        # "verified" (test_*.py / *_test.py), "heuristic" (tests.py, tests/
        # directories) or None: how the file counts as a pytest test module.
        self.test_module_basis = module_classification(relative_path)
        self.test_module = self.test_module_basis is not None
        # Test qualified name -> classification ("verified" | "heuristic").
        self.test_classification: Dict[str, str] = {}
        # Collection state of the module itself (testrules.module_state), set on first use.
        self.module_collect_state: Optional[str] = None
        self._prepared = False
        # Lexical scopes of the file (scopes.py); None when they could not be built.
        self.scopes: Optional[ScopeTree] = None
        # Callable owners: (ast node, kind, qn, class_qn)
        self.callables: List[Tuple[ast.stmt, str, str, Optional[str]]] = []
        self.depth_exceeded = False
        self.recursion_exceeded = False
        # Source lines, their UTF-8 forms and byte offsets: split once per file
        # (on first use) instead of on every source-segment fallback.
        self._source_lines: Optional[List[str]] = None
        self._line_bytes: Dict[int, bytes] = {}
        self._line_byte_starts: Optional[List[int]] = None
        self._render_bytes_left = MAX_RENDER_SOURCE_BYTES_PER_FILE
        # Call-walk depth of the call being resolved (0 outside the walk).
        self._walk_depth = 0

    def module_function_node(self, name: str) -> Optional[ast.AST]:
        """The last `def` statement that binds `name` at module level."""
        if self.scopes is None:
            return None
        found = [b for b in self.scopes.root.bindings.get(name, []) if b.kind == "def"]
        return max(found, key=lambda b: b.pos).node if found else None

    def file_ref(self) -> Dict[str, Any]:
        return {"kind": "File", "qualifiedName": self.path, "relativePath": self.path}

    def ref(self, kind: str, qualified_name: str) -> Dict[str, Any]:
        return {"kind": kind, "qualifiedName": qualified_name, "relativePath": self.path}

    def external_ref(self, qualified_name: str) -> Dict[str, Any]:
        """External/unresolved target: carries no relativePath."""
        return {"kind": "UnknownExternal", "qualifiedName": bounded_text(qualified_name)}

    def render(self, node: ast.AST) -> str:
        """Bounded `ast.unparse` rendering of an expression of this file.

        ast.unparse is recursive: an expression too deep to render falls back to
        its source segment, or to a positional placeholder. An expression whose
        source is longer than MAX_RENDERED_EXPRESSION_CHARS bytes is charged at
        its source size against the file's and the request's render budgets;
        once either is spent it is named by its source range (`<expression at
        path:line:col..end_line:end_col>`, distinct per expression) instead.
        """
        size = self._source_size(node)
        if size is not None and size > MAX_RENDERED_EXPRESSION_CHARS:
            collector = self.collector
            if size > self._render_bytes_left or size > collector.render_bytes_left:
                # Sticky for the file (and for the request once it is spent),
                # so the cut is deterministic.
                self._render_bytes_left = 0
                if size > collector.render_bytes_left:
                    collector.render_bytes_left = 0
                return bounded_text(
                    f"<expression at {self.path}:{node.lineno}:{node.col_offset}"
                    f"..{node.end_lineno}:{node.end_col_offset}>"
                )
            self._render_bytes_left -= size
            collector.render_bytes_left -= size
        try:
            free_frames = sys.getrecursionlimit() - self._walk_depth
            spine_cap = free_frames // _UNPARSE_FRAMES_PER_LEVEL + 1
            if _UNPARSE_FRAMES_PER_LEVEL * self._spine_depth(node, spine_cap) > free_frames:
                # ast.unparse would certainly raise RecursionError here (it
                # uses at least three frames per nesting level, and at least
                # _walk_depth frames are in use); skip the doomed attempt.
                raise RecursionError
            return bounded_text(ast.unparse(node))
        except (RecursionError, ValueError):
            segment = None
            try:
                segment = self.source_segment(node)
            except (RecursionError, ValueError, IndexError):
                segment = None
            if segment:
                return bounded_text(segment)
            line = getattr(node, "lineno", 0)
            column = getattr(node, "col_offset", 0)
            return f"<expression at {line}:{column}>"

    def _release_source_lines(self) -> None:
        """Drops the line caches at the end of a pass (rebuilt on demand)."""
        self._source_lines = None
        self._line_bytes = {}
        self._line_byte_starts = None

    def _lines(self) -> List[str]:
        if self._source_lines is None:
            self._source_lines = [match[0] for match in _SOURCE_LINE.finditer(self.content)]
        return self._source_lines

    def _encoded_line(self, index: int) -> bytes:
        encoded = self._line_bytes.get(index)
        if encoded is None:
            encoded = self._lines()[index].encode("utf-8")
            self._line_bytes[index] = encoded
        return encoded

    def _source_size(self, node: ast.AST) -> Optional[int]:
        """UTF-8 byte length of the source of `node`; None without positions."""
        lineno = getattr(node, "lineno", None)
        end_lineno = getattr(node, "end_lineno", None)
        col_offset = getattr(node, "col_offset", None)
        end_col_offset = getattr(node, "end_col_offset", None)
        if None in (lineno, end_lineno, col_offset, end_col_offset):
            return None
        if self._line_byte_starts is None:
            starts = [0]
            for line in self._lines():
                starts.append(starts[-1] + len(line.encode("utf-8")))
            self._line_byte_starts = starts
        starts = self._line_byte_starts
        if not (1 <= lineno <= end_lineno < len(starts)):
            return None
        return (starts[end_lineno - 1] + end_col_offset) - (starts[lineno - 1] + col_offset)

    def source_segment(self, node: ast.AST) -> Optional[str]:
        """ast.get_source_segment(self.content, node) (padded=False), with the
        file split into lines once instead of once per call."""
        try:
            if node.end_lineno is None or node.end_col_offset is None:
                return None
            lineno = node.lineno - 1
            end_lineno = node.end_lineno - 1
            col_offset = node.col_offset
            end_col_offset = node.end_col_offset
        except AttributeError:
            return None
        if end_lineno == lineno:
            return self._encoded_line(lineno)[col_offset:end_col_offset].decode()
        first = self._encoded_line(lineno)[col_offset:].decode()
        last = self._encoded_line(end_lineno)[:end_col_offset].decode()
        return "".join([first, *self._lines()[lineno + 1:end_lineno], last])

    def span(self, start_line: Optional[int], end_line: Optional[int]) -> Dict[str, Any]:
        start = start_line if isinstance(start_line, int) and start_line > 0 else 0
        end = end_line if isinstance(end_line, int) and end_line >= start else start
        return {
            "relativePath": self.path,
            "startLine": start,
            "endLine": end,
            "sourceHash": self.source_hash,
        }

    def evidence(self, kind: str, node: ast.AST, rationale: str) -> Dict[str, Any]:
        return {
            "kind": kind,
            "span": self.span(getattr(node, "lineno", None), getattr(node, "end_lineno", None)),
            "analyzerId": ANALYZER_ID,
            "analyzerVersion": ANALYZER_VERSION,
            "rationale": rationale,
        }

    def prepare(self) -> None:
        """Pass 0: import tables and the request-wide class table. Every file
        is prepared before any file is declared, so a class can be classified
        (TestCase) through bases defined in files analyzed later."""
        if self._prepared:
            return
        self._prepared = True
        self.collector.add_file_node(self.path, self.source_hash)
        try:
            self.scopes = build_scopes(self.tree, self.module)
        except (RecursionError, MemoryError):
            self.scopes = None
        self.collector.analyzers[self.path] = self
        if self.scopes is not None:
            self.collector.file_exports[self.path] = exports_of(self.scopes.root, self.tree)
        register_import_bindings(self, self.tree.body)
        self.collector.file_origins[self.path] = self.import_origins
        self.declared_classes = declared_classes(self)

    def analyze(self) -> None:
        """Pass 1: declarations, routes, and global symbol registration."""
        self.prepare()
        try:
            for statement in self.tree.body:
                self._declare(
                    statement,
                    prefix=self.module,
                    parent=self.file_ref(),
                    in_class=False,
                    class_qn=None,
                    depth=1,
                )
        except RecursionError:
            # Isolated per file: the declarations collected so far are kept.
            self.recursion_exceeded = True
        widen_guarded_definitions(self)
        for kind, qualified in self.module_symbols.values():
            self.collector.register_symbol(qualified, kind, self.path)
        for class_qn, members in self.class_members.items():
            self.collector.register_class_members(
                class_qn,
                {
                    name: (member_kind, member_qn, self.path)
                    for name, (member_kind, member_qn) in members.items()
                },
            )
        self._release_source_lines()

    def _declare(
        self,
        statement: ast.stmt,
        prefix: str,
        parent: Dict[str, Any],
        in_class: bool,
        class_qn: Optional[str],
        depth: int,
        class_style: Optional[DiscoveryStyle] = None,
    ) -> None:
        if depth > MAX_AST_DEPTH:
            self.depth_exceeded = True
            return

        if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef)):
            name = statement.name
            kind = "Method" if in_class else "Function"
            # Bounded once here (CPython has no identifier length limit); the
            # name tables below keep the raw name as the lookup key.
            qualified = bounded_name(f"{prefix}.{name}")
            test_style = function_style(self, statement, prefix, class_qn if in_class else None, class_style)
            # Cyclomatic complexity of the body (complexity.py); a def always has one.
            attributes: Dict[str, Any] = {"cyclomatic": cyclomatic(statement)}
            if test_style is not None:
                # A test replaces the definition's Function/Method node.
                kind = "Test"
                attributes["framework"] = test_style.framework
                if test_style.classification != "verified":
                    attributes["classification"] = test_style.classification
                self.test_classification[qualified] = test_style.classification
            self.collector.add_node(
                kind, qualified, self.path, attributes=attributes, span=declaration_span(statement)
            )
            self.collector.add_contains(
                parent,
                self.ref(kind, qualified),
                self.evidence(
                    "ast-span",
                    statement,
                    f"CONTAINS: the {kind.lower()} declaration {qualified} in {self.path} "
                    "was matched with AST span evidence.",
                ),
            )
            if prefix == self.module:
                self.module_symbols[name] = (kind, qualified)
            if in_class and class_qn is not None:
                self.class_members.setdefault(class_qn, {})[name] = (kind, qualified)
            self.callables.append((statement, kind, qualified, class_qn))
            self._collect_routes(statement, qualified, kind)
            # Nested definitions inside functions are not class members (in_class=False).
            for child in statement.body:
                self._declare(
                    child,
                    prefix=qualified,
                    parent=self.ref(kind, qualified),
                    in_class=False,
                    class_qn=None,
                    depth=depth + 1,
                )
            return

        if isinstance(statement, ast.ClassDef):
            name = statement.name
            qualified = bounded_name(f"{prefix}.{name}")
            self.collector.add_node("Class", qualified, self.path, span=declaration_span(statement))
            self.collector.add_contains(
                parent,
                self.ref("Class", qualified),
                self.evidence(
                    "ast-span",
                    statement,
                    f"CONTAINS: the class declaration {qualified} in {self.path} "
                    "was matched with AST span evidence.",
                ),
            )
            if prefix == self.module:
                self.module_symbols[name] = ("Class", qualified)
            self.class_members.setdefault(qualified, {})
            class_ref = self.ref("Class", qualified)
            style = class_style_of(self, statement, qualified, prefix, in_class, class_style)
            for child in statement.body:
                self._declare(
                    child,
                    prefix=qualified,
                    parent=class_ref,
                    in_class=True,
                    class_qn=qualified,
                    depth=depth + 1,
                    class_style=style,
                )
            return

        # Other statement bodies are skipped during declaration pass (L1-focused).
        return

    def _collect_routes(self, function_node: ast.stmt, handler_qn: str, handler_kind: str) -> None:
        collect_routes(self, function_node, handler_qn, handler_kind)

    def resolve_graph_facts(self) -> None:
        """Pass 2b: IMPORTS and INHERITS edges. They run after every CALLS and
        TESTS edge of the request: the facts that existed before the graph
        facts keep priority over the 40 MB response budget, so a flood of
        imports or bases is what gets cut, never the calls."""
        try:
            emit_imports(self)
            emit_inherits(self)
        except RecursionError:
            self.recursion_exceeded = True

    def resolve_calls(self) -> None:
        """Pass 2a: call (and TESTS) resolution across registered module and
        class symbols. It reads only what passes 0 and 1 produced (import
        bindings, symbol registries, Test classification), never an IMPORTS or
        INHERITS edge."""
        resolve_file_calls(self)


def analyze_request(
    request: Dict[str, Any],
    spine_depth_fn: Callable[[ast.AST, int], int] = _spine_depth,
) -> Dict[str, Any]:
    """Parses all files in `request`, runs Passes 1 & 2, and builds the protocol response."""
    collector = RequestCollector()

    # Files are processed in path order so the output does not depend on the
    # order of the request (the adapter already sorts them).
    files = sorted(request["files"], key=lambda entry: entry["path"])

    # Parse errors degrade per-file to diagnostic + File node (L0) with status "partial".
    analyzers: List[FileAnalyzer] = []
    for entry in files:
        relative_path = entry["path"]
        content = entry["content"]
        try:
            tree = ast.parse(content, filename=relative_path)
        except SyntaxError as error:
            # A parser message can quote an identifier of any length.
            collector.add_diagnostic(
                relative_path,
                "SyntaxError",
                bounded_text(str(error.msg or "syntax error")),
                error.lineno or 0,
            )
            collector.add_file_node(relative_path, sha256_hex(content))
            continue
        except (RecursionError, MemoryError, ValueError) as error:
            collector.add_diagnostic(
                relative_path,
                "ADAPTER_INTERNAL",
                f"AST parsing could not be completed: {bounded_text(str(error))}",
                0,
            )
            collector.add_file_node(relative_path, sha256_hex(content))
            continue
        analyzers.append(
            FileAnalyzer(relative_path, content, tree, collector, spine_depth_fn=spine_depth_fn)
        )

    # Source roots (pyproject.toml / setup.cfg / pytest.ini / PyPA src/) and
    # complete request file set for relative imports under hyphenated ancestors.
    collector.all_files.update(entry["path"] for entry in files)
    collector.source_roots = SourceRootIndex(collector.all_files, request.get("runnerConfig", []))

    # The test runner of the request: which files a bare pytest run collects.
    collector.runner = RunnerModel(
        [entry["path"] for entry in files],
        request.get("runnerConfig", []),
        {a.path: a.tree for a in analyzers if a.path.rsplit("/", 1)[-1] == "conftest.py"},  # type: ignore[misc]
        {a.path: a.tree for a in analyzers},  # type: ignore[misc]
    )
    for analyzer in analyzers:
        analyzer.test_module_basis = collector.runner.module_state(analyzer.path)
        analyzer.test_module = analyzer.test_module_basis is not None

    # Pass 0: import tables and the class table of the whole request.
    for analyzer in analyzers:
        analyzer.prepare()

    # Pass 1: declarations (File/Function/Method/Test/Class/Endpoint + CONTAINS
    # + ROUTES_TO) and global symbol registration.
    for analyzer in analyzers:
        analyzer.analyze()

    # Pass 1b: routes, once every container, include and handler is known.
    emit_routes(collector)

    # Pass 2a: call (and TESTS) resolution after all module symbols are
    # registered. Pass 2b: IMPORTS/INHERITS. Emission order is the budget
    # priority: pre-existing facts first, the new graph facts after them. The
    # response budget is checked once more in collector.response(), after this
    # last emitting pass, so a cut inside 2b is reported (RESPONSE_TRUNCATED).
    for analyzer in analyzers:
        analyzer.resolve_calls()
    for analyzer in analyzers:
        analyzer.resolve_graph_facts()

    # Limits of the passes are reported once per file.
    for analyzer in analyzers:
        if analyzer.depth_exceeded:
            collector.add_diagnostic(
                analyzer.path,
                "ADAPTER_INTERNAL",
                f"AST traversal depth {MAX_AST_DEPTH} exceeded; deeper subtrees were skipped",
                0,
            )
        if analyzer.recursion_exceeded:
            collector.add_diagnostic(
                analyzer.path,
                "ADAPTER_INTERNAL",
                "AST traversal exceeded the interpreter recursion budget; "
                "the declarations and calls of this file are partial",
                0,
            )

    return collector.response(request["id"], request.get("maxNodes"))
