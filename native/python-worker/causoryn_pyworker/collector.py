# -*- coding: utf-8 -*-
"""Request-level graph collector, size budgets, and deterministic response assembly."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from .complexity import merge_cyclomatic_attribute
from .runner import empty_runner
from .protocol import (
    ANALYZER_ID,
    ANALYZER_VERSION,
    EDGE_KINDS,
    EVIDENCE_KINDS,
    MAX_FACT_WARNINGS,
    MAX_RENDER_SOURCE_BYTES_PER_REQUEST,
    MAX_RESPONSE_BYTES,
    NODE_KINDS,
    PROTOCOL_VERSION,
    RESOLUTIONS,
    UNSUPPORTED_CONSTRUCTS,
    canonical,
    module_name_from_path,
    utf8_size,
    widen_node_span,
)


_RESOLUTION_RANK: Dict[str, int] = {"unresolved": 0, "heuristic": 1, "verified": 2}
_AMBIGUITY_KEY_BYTES = utf8_size(',"ambiguity":')


class RequestCollector:
    """Request-scoped node/edge/evidence collector producing deterministic output."""

    def __init__(self) -> None:
        self._nodes: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._edges: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._edge_order: List[Tuple[str, str, str]] = []
        # Canonical keys of each edge's evidence: merging is a set lookup
        # instead of re-serializing the edge's whole evidence list per call.
        self._edge_evidence_keys: Dict[Tuple[str, str, str], set] = {}
        self.warnings: List[str] = []
        self.diagnostics: List[Dict[str, Any]] = []
        self.module_set: set = set()
        # All .py relative paths in the request (including under hyphenated
        # monorepo ancestors or configured source roots).
        self.all_files: set = set()
        # Configured & PyPA src/ source-root index (set by analyze_request).
        self.source_roots: Optional[Any] = None
        # module dotted name -> relative path of the file that defines it (a
        # package's __init__.py wins over a same-named module, as in Python).
        self.module_paths: Dict[str, str] = {}
        # Graph-fact tables (heritage.py / imports.py): class qualified name ->
        # ClassEntry, relative path -> {local name: dotted import origin}, and
        # the TestCase proof of every class (built once, on first use).
        self.class_table: Dict[str, Any] = {}
        self.file_origins: Dict[str, Dict[str, str]] = {}
        # relative path -> FileAnalyzer, and -> predicate of the names a star
        # import of the module binds (bindings.exports_of).
        self.analyzers: Dict[str, Any] = {}
        self.file_exports: Dict[str, Any] = {}
        self.class_graph: Optional[Any] = None
        # The test runner model (runner.py); analyze_request replaces the empty one.
        self.runner: Any = empty_runner()
        # The route graph (routegraph.py), created by the first route decorator.
        self.route_graph: Optional[Any] = None
        self._path_set: Optional[set] = None
        self.testcase_table: Optional[Dict[str, str]] = None
        self._workspace_roots: Optional[set] = None
        self._namespace_packages: Optional[set] = None
        self._fact_warnings = 0
        # qualified_name -> (kind, relative_path)
        self.symbol_registry: Dict[str, Tuple[str, str]] = {}
        # class_qualified_name -> {member_name -> (kind, qn, relative_path)}
        self.class_member_registry: Dict[str, Dict[str, Tuple[str, str, str]]] = {}
        # Long-expression render budget of the request (FileAnalyzer.render).
        self.render_bytes_left = MAX_RENDER_SOURCE_BYTES_PER_REQUEST
        # Response size budget (MAX_RESPONSE_BYTES): serialized bytes admitted so far.
        self._budget_used = 0
        self.budget_exceeded = False
        self._warnings_suppressed = False

    def _charge(self, size: int) -> bool:
        """Admits `size` more bytes. Once a charge fails nothing more is
        admitted (sticky), so the cut does not depend on later record sizes."""
        if self.budget_exceeded or self._budget_used + size > MAX_RESPONSE_BYTES:
            self.budget_exceeded = True
            return False
        self._budget_used += size
        return True

    def add_file_node(self, relative_path: str, source_hash: str) -> None:
        self.add_node(
            "File",
            relative_path,
            relative_path,
            attributes={"sourceHash": source_hash},
        )

    def add_node(
        self,
        kind: str,
        qualified_name: str,
        relative_path: Optional[str],
        attributes: Optional[Dict[str, Any]] = None,
        span: Optional[Dict[str, int]] = None,
    ) -> None:
        key = (kind, qualified_name, relative_path or "")
        if key in self._nodes:
            existing = self._nodes[key]
            widen_node_span(existing, span)
            merge_cyclomatic_attribute(existing["attributes"], attributes)
            return
        node: Dict[str, Any] = {"kind": kind, "qualifiedName": qualified_name}
        node["language"] = "python"
        if relative_path is not None:
            node["relativePath"] = relative_path
        widen_node_span(node, span)
        node["attributes"] = attributes if attributes is not None else {}
        size = utf8_size(canonical(node)) + 1
        if kind == "File":
            # One File node per file (bounded by MAX_FILE_COUNT): always admitted.
            self._budget_used += size
        elif not self._charge(size):
            return
        self._nodes[key] = node
        if kind == "File" and relative_path is not None:
            self.all_files.add(relative_path)
            module = module_name_from_path(relative_path)
            if not _is_importable_path(relative_path):
                # `settings.local.py` or `my-pkg/mod.py` cannot be imported by
                # name from the workspace root: registering them would invent
                # modules (and workspace roots) no root import can reach.
                return
            self.module_set.add(module)
            current = self.module_paths.get(module)
            if current is None or _prefer_module_file(relative_path, current):
                self.module_paths[module] = relative_path
            self._workspace_roots = None
            self._namespace_packages = None
            self._path_set = None

    def resolve_module_path(self, dotted: str, from_path: Optional[str] = None) -> Optional[str]:
        """Resolves a dotted module name to its workspace-relative file path,
        consulting scoped configured source roots, workspace root, and PyPA src/."""
        if self.source_roots is not None and from_path is not None:
            found = self.source_roots.resolve_explicit(dotted, from_path)
            if found is not None:
                return found
        direct = self.module_paths.get(dotted)
        if direct is not None:
            return direct
        if self.source_roots is not None and from_path is not None:
            return self.source_roots.resolve_implicit(dotted, from_path)
        return None

    def resolve_relative_import(
        self,
        from_path: str,
        level: int,
        module_name: Optional[str],
        attr_name: Optional[str] = None,
    ) -> Tuple[Optional[str], Optional[str], bool]:
        """Resolves a relative import (`level >= 1`) against all request files."""
        if self.source_roots is not None:
            return self.source_roots.resolve_relative(from_path, level, module_name, attr_name)
        parts = from_path.split("/")[:-1]
        drop = level - 1
        if drop < 0 or drop > len(parts):
            return None, None, False
        base = ".".join(parts[: len(parts) - drop])
        mod = f"{base}.{module_name}" if base and module_name else (base or module_name or "")
        sub = f"{mod}.{attr_name}" if mod and attr_name and attr_name != "*" else (attr_name or "")
        mod_file = self.module_paths.get(mod) if mod else None
        sub_file = self.module_paths.get(sub) if sub and attr_name != "*" else None
        is_ns = mod_file is None and mod in self.namespace_packages()
        return mod_file, sub_file, is_ns

    def is_namespace_package(self, dotted: str, from_path: Optional[str] = None) -> bool:
        if dotted in self.namespace_packages():
            return True
        return self.source_roots is not None and from_path is not None and self.source_roots.is_namespace_package(dotted, from_path)

    def is_workspace_root(self, top: str, from_path: Optional[str] = None) -> bool:
        if top in self.workspace_roots():
            return True
        return self.source_roots is not None and from_path is not None and self.source_roots.is_workspace_root(top, from_path)

    def canonical_module_of_path(self, path: str) -> str:
        other = self.analyzers.get(path)
        return other.module if other is not None else module_name_from_path(path)

    def path_set(self) -> set:
        """Relative paths of the importable module files of the request."""
        if self._path_set is None:
            self._path_set = set(self.module_paths.values())
        return self._path_set

    def has_node(self, kind: str, qualified_name: str, relative_path: str) -> bool:
        return (kind, qualified_name, relative_path) in self._nodes

    def add_contains(
        self,
        parent_ref: Dict[str, Any],
        child_ref: Dict[str, Any],
        evidence_item: Dict[str, Any],
    ) -> None:
        self._add_edge("CONTAINS", parent_ref, child_ref, "verified", [evidence_item], None)

    def add_calls(
        self,
        caller_ref: Dict[str, Any],
        target_ref: Dict[str, Any],
        resolution: str,
        evidence_item: Dict[str, Any],
        ambiguity: Optional[Dict[str, Any]],
    ) -> None:
        self._add_edge("CALLS", caller_ref, target_ref, resolution, [evidence_item], ambiguity)

    def add_inherits(
        self,
        class_ref: Dict[str, Any],
        base_ref: Dict[str, Any],
        resolution: str,
        evidence_item: Dict[str, Any],
        ambiguity: Optional[Dict[str, Any]],
    ) -> None:
        self._add_edge("INHERITS", class_ref, base_ref, resolution, [evidence_item], ambiguity)

    def add_imports(
        self,
        file_ref: Dict[str, Any],
        target_ref: Dict[str, Any],
        resolution: str,
        evidence_item: Dict[str, Any],
        ambiguity: Optional[Dict[str, Any]],
    ) -> None:
        self._add_edge("IMPORTS", file_ref, target_ref, resolution, [evidence_item], ambiguity)

    def add_tests(
        self,
        test_ref: Dict[str, Any],
        target_ref: Dict[str, Any],
        resolution: str,
        evidence_item: Dict[str, Any],
        ambiguity: Optional[Dict[str, Any]],
    ) -> None:
        self._add_edge("TESTS", test_ref, target_ref, resolution, [evidence_item], ambiguity)

    def workspace_roots(self) -> set:
        """First dotted segments of every workspace module (memoised)."""
        if self._workspace_roots is None:
            self._workspace_roots = {module.split(".", 1)[0] for module in self.module_set}
        return self._workspace_roots

    def namespace_packages(self) -> set:
        """PEP 420 namespace packages: dotted directory prefixes of workspace
        modules that have no __init__.py of their own (memoised)."""
        if self._namespace_packages is None:
            prefixes = set()
            for module in self.module_set:
                parts = module.split(".")
                for end in range(1, len(parts)):
                    prefixes.add(".".join(parts[:end]))
            self._namespace_packages = prefixes - set(self.module_paths)
        return self._namespace_packages

    def add_fact_warning(self, message: str) -> None:
        """Warning of an unresolved IMPORTS/INHERITS fact, capped per request
        (MAX_FACT_WARNINGS) so a repository full of unresolved bases cannot
        crowd the response budget; the cut is announced once."""
        self._fact_warnings += 1
        if self._fact_warnings > MAX_FACT_WARNINGS + 1:
            return
        if self._fact_warnings == MAX_FACT_WARNINGS + 1:
            self.add_warning(
                f"further unresolved IMPORTS/INHERITS warnings were not emitted ({MAX_FACT_WARNINGS} shown)"
            )
            return
        self.add_warning(message)

    def add_route(
        self,
        endpoint_ref: Dict[str, Any],
        handler_ref: Dict[str, Any],
        evidence_item: Dict[str, Any],
        resolution: str = "verified",
        ambiguity: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._add_edge("ROUTES_TO", endpoint_ref, handler_ref, resolution, [evidence_item], ambiguity)

    def register_symbol(self, qualified_name: str, kind: str, relative_path: str) -> None:
        self.symbol_registry[qualified_name] = (kind, relative_path)

    def register_class_members(
        self,
        class_qn: str,
        members: Dict[str, Tuple[str, str, str]],
    ) -> None:
        self.class_member_registry.setdefault(class_qn, {}).update(members)

    def add_warning(self, message: str) -> None:
        if not self._charge(utf8_size(canonical(message)) + 1):
            if not self._warnings_suppressed:
                self._warnings_suppressed = True
                self.warnings.append("further warnings were not emitted: the response size budget was reached")
            return
        self.warnings.append(message)

    def add_diagnostic(self, relative_path: str, code: str, message: str, line: int) -> None:
        self.diagnostics.append(
            {"relativePath": relative_path, "code": code, "message": message, "line": line}
        )

    def _add_edge(
        self,
        kind: str,
        from_ref: Dict[str, Any],
        to_ref: Dict[str, Any],
        resolution: str,
        evidence_items: List[Dict[str, Any]],
        ambiguity: Optional[Dict[str, Any]],
    ) -> None:
        key = (kind, canonical(from_ref), canonical(to_ref))
        edge = self._edges.get(key)
        if edge is not None:
            if self.budget_exceeded:
                return
            upgrading = _RESOLUTION_RANK.get(resolution, -1) > _RESOLUTION_RANK.get(edge["resolution"], -1)
            ambiguity_delta = 0
            if upgrading and ambiguity is not None:
                old_ambiguity = edge.get("ambiguity")
                new_size = utf8_size(canonical(ambiguity))
                if old_ambiguity is None:
                    ambiguity_delta = _AMBIGUITY_KEY_BYTES + new_size
                else:
                    ambiguity_delta = max(0, new_size - utf8_size(canonical(old_ambiguity)))
            seen = self._edge_evidence_keys[key]
            new_items: List[Tuple[str, Dict[str, Any]]] = []
            batch_seen: set = set()
            evidence_bytes = 0
            for item in evidence_items:
                evidence_key = canonical(item)
                if evidence_key in seen or evidence_key in batch_seen:
                    continue
                batch_seen.add(evidence_key)
                new_items.append((evidence_key, item))
                # Charged twice: the edge's list and the top-level evidence list.
                evidence_bytes += 2 * (utf8_size(evidence_key) + 1)
            total = ambiguity_delta + evidence_bytes
            if total > 0 and not self._charge(total):
                return  # atomic: edge keeps its existing resolution, ambiguity and evidence
            if upgrading:
                edge["resolution"] = resolution
                if ambiguity is None:
                    edge.pop("ambiguity", None)
                else:
                    edge["ambiguity"] = ambiguity
            for evidence_key, item in new_items:
                seen.add(evidence_key)
                edge["evidence"].append(item)
            return
        if self.budget_exceeded:
            return
        # No dangling edges: external targets are admitted explicitly as UnknownExternal nodes.
        if to_ref.get("kind") == "UnknownExternal":
            self.add_node("UnknownExternal", to_ref["qualifiedName"], None)
        for ref in (from_ref, to_ref):
            if (ref["kind"], ref["qualifiedName"], ref.get("relativePath") or "") not in self._nodes:
                return  # endpoint not admitted (size budget): no dangling edge
        edge = {"kind": kind, "from": from_ref, "to": to_ref, "resolution": resolution}
        edge["evidence"] = []
        if ambiguity is not None:
            edge["ambiguity"] = ambiguity
        size = utf8_size(canonical(edge)) + 1
        seen: set = set()
        admitted: List[Dict[str, Any]] = []
        for item in evidence_items:
            evidence_key = canonical(item)
            if evidence_key not in seen:
                seen.add(evidence_key)
                admitted.append(item)
                size += 2 * (utf8_size(evidence_key) + 1)
        if not self._charge(size):
            return
        edge["evidence"].extend(admitted)
        self._edges[key] = edge
        self._edge_order.append(key)
        self._edge_evidence_keys[key] = seen

    def response(self, request_id: Any, max_nodes: Optional[int]) -> Dict[str, Any]:
        nodes = sorted(
            self._nodes.values(),
            key=lambda node: (
                node["kind"],
                node["qualifiedName"],
                node.get("relativePath") or "",
            ),
        )
        edges = sorted(
            (self._edges[key] for key in self._edge_order),
            key=lambda edge: (
                edge["kind"],
                edge["from"]["kind"],
                edge["from"]["qualifiedName"],
                edge["from"].get("relativePath") or "",
                edge["to"]["kind"],
                edge["to"]["qualifiedName"],
                edge["to"].get("relativePath") or "",
                edge["resolution"],
            ),
        )

        diagnostics = list(self.diagnostics)
        if self.budget_exceeded:
            diagnostics.append(
                {
                    "relativePath": "",
                    "code": "RESPONSE_TRUNCATED",
                    "message": f"response size budget exceeded ({MAX_RESPONSE_BYTES} bytes of nodes, "
                               "edges, evidence and warnings); further nodes, edges, evidence and "
                               "warnings were not emitted (no dangling edges)",
                    "line": 0,
                }
            )

        if max_nodes is not None and len(nodes) > max_nodes:
            kept = nodes[:max_nodes]
            kept_keys = {
                (node["kind"], node["qualifiedName"], node.get("relativePath") or "")
                for node in kept
            }
            edges = [
                edge for edge in edges
                if (
                    edge["from"]["kind"],
                    edge["from"]["qualifiedName"],
                    edge["from"].get("relativePath") or "",
                ) in kept_keys
                and (
                    edge["to"]["kind"],
                    edge["to"]["qualifiedName"],
                    edge["to"].get("relativePath") or "",
                ) in kept_keys
            ]
            nodes = kept
            diagnostics.append(
                {
                    "relativePath": "",
                    "code": "RESPONSE_TRUNCATED",
                    "message": f"node budget exceeded: {max_nodes} nodes published; "
                               "the excess nodes and the edges whose endpoints were "
                               "not published were dropped",
                    "line": 0,
                }
            )

        # Top-level evidence: deduplicated and canonically sorted across emitted edges.
        evidence: Dict[str, Dict[str, Any]] = {}
        for edge in edges:
            for item in edge["evidence"]:
                evidence.setdefault(canonical(item), item)
        evidence_list = [evidence[key] for key in sorted(evidence.keys())]

        # Strict catalog validation before returning.
        for node in nodes:
            if node["kind"] not in NODE_KINDS:
                raise ValueError(f"node kind outside the catalog: {node['kind']}")
        for edge in edges:
            if edge["kind"] not in EDGE_KINDS or edge["resolution"] not in RESOLUTIONS:
                raise ValueError("edge kind or resolution outside the catalog")
        for item in evidence_list:
            if item["kind"] not in EVIDENCE_KINDS:
                raise ValueError(f"evidence kind outside the catalog: {item['kind']}")

        total_edges = len(edges)
        verified_edges = sum(1 for edge in edges if edge["resolution"] == "verified")
        coverage = round(verified_edges / total_edges, 4) if total_edges > 0 else 1.0

        response: Dict[str, Any] = {
            "id": request_id,
            "protocolVersion": PROTOCOL_VERSION,
            "status": "partial" if diagnostics else "ready",
            "worker": {"analyzerId": ANALYZER_ID, "analyzerVersion": ANALYZER_VERSION},
            "capabilities": {
                "astParse": True,
                "symbolResolution": True,
                "containsEdges": True,
                "callEdges": True,
                "importEdges": True,
                "routeDetection": "python-decorator-route-pattern",
                "frameworkLinkers": False,
            },
            "coverageRatio": coverage,
            "unsupportedConstructs": list(UNSUPPORTED_CONSTRUCTS),
            "warnings": list(self.warnings),
            "diagnostics": diagnostics,
            "nodes": nodes,
            "edges": edges,
            "evidence": evidence_list,
        }
        return response


def _is_importable_path(relative_path: str) -> bool:
    """True when every directory and the file stem of `relative_path` is a valid
    identifier, so an import statement can name the module it defines."""
    parts = relative_path.split("/")
    stem = parts[-1][:-3] if parts[-1].endswith(".py") else parts[-1]
    names = parts[:-1] if stem == "__init__" else [*parts[:-1], stem]
    return all(name.isidentifier() for name in names)


def _prefer_module_file(candidate: str, current: str) -> bool:
    """True when `candidate` should define a module over `current`: a package
    __init__.py beats a plain module (Python's import order), then the
    lexicographically smaller path (deterministic)."""
    candidate_package = candidate.endswith("/__init__.py") or candidate == "__init__.py"
    current_package = current.endswith("/__init__.py") or current == "__init__.py"
    if candidate_package != current_package:
        return candidate_package
    return candidate < current
