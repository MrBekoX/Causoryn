# -*- coding: utf-8 -*-
"""Request-level graph collector, size budgets, and deterministic response assembly."""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from .protocol import (
    ANALYZER_ID,
    ANALYZER_VERSION,
    EDGE_KINDS,
    EVIDENCE_KINDS,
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


class RequestCollector:
    """Request-scoped node/edge/evidence collector producing deterministic output."""

    def __init__(self) -> None:
        self._nodes: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._edges: Dict[Tuple[str, str, str, str], Dict[str, Any]] = {}
        self._edge_order: List[Tuple[str, str, str, str]] = []
        # Canonical keys of each edge's evidence: merging is a set lookup
        # instead of re-serializing the edge's whole evidence list per call.
        self._edge_evidence_keys: Dict[Tuple[str, str, str, str], set] = {}
        self.warnings: List[str] = []
        self.diagnostics: List[Dict[str, Any]] = []
        self.module_set: set = set()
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
            widen_node_span(self._nodes[key], span)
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
            self.module_set.add(module_name_from_path(relative_path))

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

    def add_route(
        self,
        endpoint_ref: Dict[str, Any],
        handler_ref: Dict[str, Any],
        evidence_item: Dict[str, Any],
    ) -> None:
        self._add_edge("ROUTES_TO", endpoint_ref, handler_ref, "verified", [evidence_item], None)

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
        key = (kind, canonical(from_ref), canonical(to_ref), resolution)
        edge = self._edges.get(key)
        if edge is not None:
            seen = self._edge_evidence_keys[key]
            for item in evidence_items:
                evidence_key = canonical(item)
                if evidence_key in seen:
                    continue
                # Charged twice: the edge's list and the top-level evidence list.
                if not self._charge(2 * (utf8_size(evidence_key) + 1)):
                    return  # the edge keeps the evidence it already has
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
                "importEdges": False,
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
