# -*- coding: utf-8 -*-
"""Calls through names that an import statement binds (always heuristic: Python
name binding is dynamic, and the import may be outside the request)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, List, Tuple

from .protocol import bounded_text

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer


def resolve_imported_module(
    analyzer: FileAnalyzer,
    dotted: str,
    rest: List[str],
    binding_name: str,
    owner_qn: str,
    finish: Any,
) -> None:
    """Resolves `<module>.<rest...>` where `dotted` names the imported module."""
    module_set = analyzer.collector.module_set
    symbol_parts = list(rest)
    # Package chain: dotted + rest[0] may itself be a module in the analysis set.
    while (
        symbol_parts
        and len(symbol_parts) > 1
        and f"{dotted}.{symbol_parts[0]}" in module_set
    ):
        dotted = f"{dotted}.{symbol_parts[0]}"
        symbol_parts = symbol_parts[1:]

    if symbol_parts:
        symbol_name = symbol_parts[0]
        target_qn = f"{dotted}.{symbol_name}"
        registry_entry = analyzer.collector.symbol_registry.get(target_qn)
        if dotted in module_set and registry_entry is not None:
            target_kind, target_relative_path = registry_entry
            finish(
                "heuristic",
                {
                    "kind": target_kind,
                    "qualifiedName": target_qn,
                    "relativePath": target_relative_path,
                },
                f"CALLS: {owner_qn} → {target_qn} resolved through an imported "
                "module symbol (heuristic; no full type inference).",
                {
                    "candidates": [target_qn],
                    "reason": "imported module symbol; Python name binding is dynamic, "
                              "so no definitive resolution was made",
                },
            )
        else:
            # The import name is written once but quoted by every call:
            # the rationale and candidate use the bounded node name.
            external = analyzer.external_ref(target_qn)
            shown = external["qualifiedName"]
            finish(
                "heuristic",
                external,
                f"CALLS: {owner_qn} → {shown} matched as an external symbol "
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
            f"CALLS: {owner_qn} → {bounded_text(binding_name)} could not be resolved (unresolved); "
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
    module_set = analyzer.collector.module_set

    if binding[0] == "module":
        resolve_imported_module(analyzer, binding[1], rest, binding_name, owner_qn, finish)
        return

    # ("symbol", module_dotted, symbol_name)
    _, dotted_module, symbol_name = binding
    symbol_qn = f"{dotted_module}.{symbol_name}" if dotted_module else symbol_name
    registry_entry = analyzer.collector.symbol_registry.get(symbol_qn)
    if registry_entry is None and symbol_qn in module_set:
        # `from pkg import module`: the imported name is a workspace module,
        # not a symbol; resolve its attributes like a module binding.
        resolve_imported_module(analyzer, symbol_qn, rest, binding_name, owner_qn, finish)
        return

    if registry_entry is not None:
        target_kind, target_relative_path = registry_entry
        if len(rest) == 1 and target_kind == "Class":
            class_members = analyzer.collector.class_member_registry.get(symbol_qn, {})
            member = class_members.get(rest[0])
            if member is not None:
                member_kind, member_qn, member_path = member
                finish(
                    "heuristic",
                    {
                        "kind": member_kind,
                        "qualifiedName": member_qn,
                        "relativePath": member_path,
                    },
                    f"CALLS: {owner_qn} → {member_qn} resolved via the member table "
                    "of an imported class symbol (heuristic; no full type inference).",
                    {
                        "candidates": [member_qn],
                        "reason": "imported module symbol; Python name binding is dynamic, "
                                  "so no definitive resolution was made",
                    },
                )
                return
        finish(
            "heuristic",
            {
                "kind": target_kind,
                "qualifiedName": symbol_qn,
                "relativePath": target_relative_path,
            },
            f"CALLS: {owner_qn} → {symbol_qn} resolved through an imported "
            "module symbol (heuristic; no full type inference).",
            {
                "candidates": [symbol_qn],
                "reason": "imported module symbol; Python name binding is dynamic, "
                          "so no definitive resolution was made",
            },
        )
        return

    # Imported symbol outside the analysis set: import statement is textual evidence.
    external_qn = f"{symbol_qn}.{'.'.join(rest)}" if rest else symbol_qn
    external = analyzer.external_ref(external_qn)
    shown = external["qualifiedName"]
    finish(
        "heuristic",
        external,
        f"CALLS: {owner_qn} → {shown} matched as an external symbol "
        "based on the import statement (heuristic; no semantic verification).",
        {
            "candidates": [shown],
            "reason": "import outside the analysis set; no semantic verification",
        },
    )
