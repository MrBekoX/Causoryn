# -*- coding: utf-8 -*-
"""Calls through names that an import statement binds (always heuristic: Python
name binding is dynamic, and the import may be outside the request)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

from .protocol import bounded_text

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer


def _canonical_module(analyzer: FileAnalyzer, dotted: str) -> Optional[str]:
    collector = analyzer.collector
    if dotted in collector.module_set:
        return dotted
    path = collector.resolve_module_path(dotted, analyzer.path)
    if path is not None:
        return collector.canonical_module_of_path(path)
    return None


def _lookup_imported_symbol(
    analyzer: FileAnalyzer, binding: Tuple[str, ...], rest: List[str]
) -> Tuple[Optional[Dict[str, Any]], Optional[str]]:
    """Resolves a single import binding + attribute suffix to a workspace ref
    (or None + external qualified name)."""
    collector = analyzer.collector
    if binding[0] == "module":
        dotted = binding[1]
        symbol_parts = list(rest)
        while (
            symbol_parts
            and len(symbol_parts) > 1
            and _canonical_module(analyzer, f"{dotted}.{symbol_parts[0]}") is not None
        ):
            dotted = f"{dotted}.{symbol_parts[0]}"
            symbol_parts = symbol_parts[1:]
        if not symbol_parts:
            return None, None
        symbol_name = symbol_parts[0]
        canon = _canonical_module(analyzer, dotted)
        if canon is not None:
            target_qn = f"{canon}.{symbol_name}"
            registry_entry = collector.symbol_registry.get(target_qn)
            if registry_entry is not None:
                return {"kind": registry_entry[0], "qualifiedName": target_qn, "relativePath": registry_entry[1]}, None
        return None, f"{dotted}.{symbol_name}"

    _, dotted_module, symbol_name = binding
    raw_qn = f"{dotted_module}.{symbol_name}" if dotted_module else symbol_name
    canon_mod = _canonical_module(analyzer, dotted_module) if dotted_module else ""
    canon_qn = f"{canon_mod}.{symbol_name}" if canon_mod else raw_qn
    registry_entry = collector.symbol_registry.get(canon_qn) or collector.symbol_registry.get(raw_qn)
    resolved_qn = canon_qn if canon_qn in collector.symbol_registry else raw_qn
    if registry_entry is None and _canonical_module(analyzer, raw_qn) is not None:
        return _lookup_imported_symbol(analyzer, ("module", raw_qn), rest)
    if registry_entry is not None:
        target_kind, target_relative_path = registry_entry
        if len(rest) == 1 and target_kind == "Class":
            class_members = collector.class_member_registry.get(resolved_qn, {})
            member = class_members.get(rest[0])
            if member is not None:
                return {"kind": member[0], "qualifiedName": member[1], "relativePath": member[2]}, None
            from .mro import resolve_mro_member

            inherited = resolve_mro_member(collector, resolved_qn, rest[0], start_after=True)
            if inherited is not None:
                return {
                    "kind": inherited.member_kind,
                    "qualifiedName": inherited.member_qn,
                    "relativePath": inherited.member_path,
                }, None
        return {"kind": target_kind, "qualifiedName": resolved_qn, "relativePath": target_relative_path}, None

    external_qn = f"{raw_qn}.{'.'.join(rest)}" if rest else raw_qn
    return None, external_qn


def resolve_imported_module(
    analyzer: FileAnalyzer,
    dotted: str,
    rest: List[str],
    binding_name: str,
    owner_qn: str,
    finish: Any,
) -> None:
    """Resolves `<module>.<rest...>` where `dotted` names the imported module."""
    ref, external_qn = _lookup_imported_symbol(analyzer, ("module", dotted), rest)
    if ref is not None:
        target_qn = ref["qualifiedName"]
        finish(
            "heuristic",
            ref,
            f"CALLS: {owner_qn} \u2192 {target_qn} resolved through an imported "
            "module symbol (heuristic; no full type inference).",
            {
                "candidates": [target_qn],
                "reason": "imported module symbol; Python name binding is dynamic, "
                          "so no definitive resolution was made",
            },
        )
    elif external_qn is not None:
        external = analyzer.external_ref(external_qn)
        shown = external["qualifiedName"]
        finish(
            "heuristic",
            external,
            f"CALLS: {owner_qn} \u2192 {shown} matched as an external symbol "
            "based on the import statement (heuristic; no semantic verification).",
            {
                "candidates": [shown],
                "reason": "import outside the analysis set; no semantic verification",
            },
        )
    else:
        finish(
            "unresolved",
            analyzer.external_ref(binding_name),
            f"CALLS: {owner_qn} \u2192 {bounded_text(binding_name)} could not be resolved (unresolved); "
            "no fabricated target was produced.",
        )


def resolve_imported(
    analyzer: FileAnalyzer,
    binding: Tuple[str, ...],
    binding_name: str,
    rest: List[str],
    owner_qn: str,
    finish: Any,
) -> None:
    if binding[0] == "module":
        resolve_imported_module(analyzer, binding[1], rest, binding_name, owner_qn, finish)
        return

    ref, external_qn = _lookup_imported_symbol(analyzer, binding, rest)
    if ref is not None:
        target_qn = ref["qualifiedName"]
        finish(
            "heuristic",
            ref,
            f"CALLS: {owner_qn} \u2192 {target_qn} resolved through an imported "
            "module symbol (heuristic; no full type inference).",
            {
                "candidates": [target_qn],
                "reason": "imported module symbol; Python name binding is dynamic, "
                          "so no definitive resolution was made",
            },
        )
        return

    if external_qn is None:
        finish(
            "unresolved",
            analyzer.external_ref(binding_name),
            f"CALLS: {owner_qn} \u2192 {bounded_text(binding_name)} could not be resolved (unresolved); "
            "no fabricated target was produced.",
        )
        return

    external = analyzer.external_ref(external_qn)
    shown = external["qualifiedName"]
    finish(
        "heuristic",
        external,
        f"CALLS: {owner_qn} \u2192 {shown} matched as an external symbol "
        "based on the import statement (heuristic; no semantic verification).",
        {
            "candidates": [shown],
            "reason": "import outside the analysis set; no semantic verification",
        },
    )


def resolve_conditional_imported(
    analyzer: FileAnalyzer,
    bindings: List[Tuple[str, ...]],
    binding_name: str,
    rest: List[str],
    owner_qn: str,
    finish: Any,
) -> bool:
    """Resolves a call through conditional/fallback imports (`try/except
    ImportError`, `if/else`, etc.) to heuristic candidate edges."""
    targets: List[Dict[str, Any]] = []
    seen_qns: set = set()
    for binding in bindings:
        ref, external_qn = _lookup_imported_symbol(analyzer, binding, rest)
        if ref is not None:
            qn = ref["qualifiedName"]
            if qn not in seen_qns:
                seen_qns.add(qn)
                targets.append(ref)
        elif external_qn is not None:
            ext = analyzer.external_ref(external_qn)
            qn = ext["qualifiedName"]
            if qn not in seen_qns:
                seen_qns.add(qn)
                targets.append(ext)
    if not targets:
        return False
    subject = ".".join([binding_name, *rest]) if rest else binding_name
    candidates = sorted({t["qualifiedName"] for t in targets})
    reason = "conditional or fallback import; which branch runs depends on the runtime environment"
    for target in targets:
        finish(
            "heuristic",
            target,
            f"CALLS: {owner_qn} \u2192 {target['qualifiedName']} is a candidate for {bounded_text(subject)} "
            f"(heuristic): {reason}.",
            {"candidates": candidates, "reason": reason},
        )
    return True
