# -*- coding: utf-8 -*-
"""Pass 2 AST call walking and target resolution (verified/heuristic/unresolved)."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

from .protocol import MAX_AST_DEPTH, bounded_text

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer


def resolve_file_calls(analyzer: FileAnalyzer) -> None:
    """Walks all declared callables in `analyzer` and emits CALLS edges."""
    try:
        for node, kind, qualified, class_qn in analyzer.callables:
            if analyzer.collector.budget_exceeded:
                return  # nothing more can be admitted
            try:
                for statement in node.body:
                    _walk_calls(analyzer, statement, (kind, qualified, class_qn), depth=1)
            except RecursionError:
                # Isolated per callable: its remaining calls are skipped.
                analyzer.recursion_exceeded = True
    finally:
        analyzer._walk_depth = 0
        analyzer._release_source_lines()


def _walk_calls(
    analyzer: FileAnalyzer,
    statement: ast.AST,
    owner: Tuple[str, str, Optional[str]],
    depth: int,
) -> None:
    if depth > MAX_AST_DEPTH:
        analyzer.depth_exceeded = True
        return
    if analyzer.collector.budget_exceeded:
        return  # nothing more can be admitted

    if isinstance(statement, ast.Call):
        # Each walk level is one Python frame: renders of this call know
        # at least this many frames are in use (see FileAnalyzer.render).
        analyzer._walk_depth = depth
        _resolve_call(analyzer, statement, owner)
        analyzer._walk_depth = 0

    # Do not descend into nested definitions: their bodies are walked under
    # their own callable entries recorded during Pass 1.
    for child in ast.iter_child_nodes(statement):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        _walk_calls(analyzer, child, owner, depth + 1)


def _resolve_call(
    analyzer: FileAnalyzer,
    call: ast.Call,
    owner: Tuple[str, str, Optional[str]],
) -> None:
    owner_kind, owner_qn, owner_class_qn = owner
    caller_ref = analyzer.ref(owner_kind, owner_qn)
    func = call.func

    def finish(
        resolution: str,
        target_ref: Dict[str, Any],
        rationale: str,
        ambiguity: Optional[Dict[str, Any]] = None,
    ) -> None:
        analyzer.collector.add_calls(
            caller_ref,
            target_ref,
            resolution,
            analyzer.evidence("ast-span", call, rationale),
            ambiguity,
        )
        if owner_kind == "Test":
            _add_tests_edge(analyzer, caller_ref, owner_qn, target_ref, resolution, call, rationale, ambiguity)

    if isinstance(func, ast.Name):
        name = func.id
        if name in analyzer.module_symbols:
            target_kind, target_qn = analyzer.module_symbols[name]
            finish(
                "verified",
                analyzer.ref(target_kind, target_qn),
                f"CALLS: {owner_qn} → {target_qn} resolved via the AST name binding of "
                f"'{name}' defined in the same module (verified).",
            )
        elif name in analyzer.import_bindings:
            _resolve_imported(analyzer, name, [], owner_qn, finish)
        else:
            finish(
                "unresolved",
                analyzer.external_ref(name),
                f"CALLS: {owner_qn} → {bounded_text(name)} could not be resolved (unresolved); "
                "no fabricated target was produced.",
            )
        return

    if isinstance(func, ast.Attribute):
        chain = dotted_chain(func)
        if chain is None:
            source = analyzer.render(func)
            finish(
                "unresolved",
                analyzer.external_ref(source),
                f"CALLS: {owner_qn} → {source} could not be resolved (unresolved); "
                "no fabricated target was produced.",
            )
            return

        root, rest = chain[0], chain[1:]

        # self.<m>: enclosing class member table (lexically definite).
        if root == "self" and owner_class_qn is not None and rest:
            member = analyzer.class_members.get(owner_class_qn, {}).get(rest[0])
            if member is not None:
                finish(
                    "verified",
                    analyzer.ref(member[0], member[1]),
                    f"CALLS: {owner_qn} → {member[1]} resolved 'self.{bounded_text(rest[0])}' via the "
                    f"member table of the enclosing class {owner_class_qn} (verified).",
                )
            else:
                finish(
                    "unresolved",
                    analyzer.external_ref(".".join(chain)),
                    f"CALLS: {owner_qn} → {bounded_text('.'.join(chain))} could not be resolved (unresolved); "
                    "no fabricated target was produced.",
                )
            return

        # SameModuleClass.<m>: class member table in the same module.
        if len(rest) == 1 and root in analyzer.module_symbols:
            target_kind, target_qn = analyzer.module_symbols[root]
            if target_kind == "Class":
                member = analyzer.class_members.get(target_qn, {}).get(rest[0])
                if member is not None:
                    finish(
                        "verified",
                        analyzer.ref(member[0], member[1]),
                        f"CALLS: {owner_qn} → {member[1]} resolved via the member table "
                        f"of class {target_qn} defined in the same module (verified).",
                    )
                else:
                    finish(
                        "unresolved",
                        analyzer.external_ref(".".join(chain)),
                        f"CALLS: {owner_qn} → {bounded_text('.'.join(chain))} could not be resolved (unresolved); "
                        "no fabricated target was produced.",
                    )
                return
            # Attribute access on a module-level function (e.g. func.attr) is unresolved.
            finish(
                "unresolved",
                analyzer.external_ref(".".join(chain)),
                f"CALLS: {owner_qn} → {bounded_text('.'.join(chain))} could not be resolved (unresolved); "
                "no fabricated target was produced.",
            )
            return

        if root in analyzer.import_bindings:
            _resolve_imported(analyzer, root, rest, owner_qn, finish)
            return

        finish(
            "unresolved",
            analyzer.external_ref(".".join(chain)),
            f"CALLS: {owner_qn} → {bounded_text('.'.join(chain))} could not be resolved (unresolved); "
            "no fabricated target was produced.",
        )
        return

    source = analyzer.render(func)
    finish(
        "unresolved",
        analyzer.external_ref(source),
        f"CALLS: {owner_qn} → {source} could not be resolved (unresolved); "
        "no fabricated target was produced.",
    )


def _add_tests_edge(
    analyzer: FileAnalyzer,
    test_ref: Dict[str, Any],
    test_qn: str,
    target_ref: Dict[str, Any],
    resolution: str,
    call: ast.Call,
    call_rationale: str,
    ambiguity: Optional[Dict[str, Any]],
) -> None:
    """TESTS edge for a call made by a Test: same target, resolution and
    ambiguity as the CALLS edge, for in-workspace non-Test targets only
    (adapters/typescript convention). A heuristic TestCase classification
    weakens a verified call."""
    if target_ref["kind"] in ("UnknownExternal", "Test"):
        return
    if resolution == "unresolved":
        return
    if resolution == "verified" and analyzer.test_classification.get(test_qn) == "heuristic":
        resolution = "heuristic"
        ambiguity = {
            "candidates": [target_ref["qualifiedName"]],
            "reason": "the test belongs to a class classified as a unittest TestCase through an "
                      "unverified base class name",
        }
    rationale = (
        "TESTS:" + call_rationale[len("CALLS:"):]
        if call_rationale.startswith("CALLS:")
        else f"TESTS: {call_rationale}"
    )
    analyzer.collector.add_tests(
        test_ref,
        target_ref,
        resolution,
        analyzer.evidence("ast-span", call, rationale),
        ambiguity,
    )


def dotted_chain(node: ast.AST) -> Optional[List[str]]:
    """Reduces an Attribute/Name chain to a root-to-leaf list of names, or None."""
    parts: List[str] = []
    current: ast.AST = node
    while isinstance(current, ast.Attribute):
        parts.append(current.attr)
        current = current.value
    if not isinstance(current, ast.Name):
        return None
    parts.append(current.id)
    parts.reverse()
    return parts


def _resolve_imported_module(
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


def _resolve_imported(
    analyzer: FileAnalyzer,
    binding_name: str,
    rest: List[str],
    owner_qn: str,
    finish: Any,
) -> None:
    binding = analyzer.import_bindings.get(binding_name)
    if binding is None:
        return
    module_set = analyzer.collector.module_set

    if binding[0] == "module":
        _resolve_imported_module(analyzer, binding[1], rest, binding_name, owner_qn, finish)
        return

    # ("symbol", module_dotted, symbol_name)
    _, dotted_module, symbol_name = binding
    symbol_qn = f"{dotted_module}.{symbol_name}" if dotted_module else symbol_name
    registry_entry = analyzer.collector.symbol_registry.get(symbol_qn)
    if registry_entry is None and symbol_qn in module_set:
        # `from pkg import module`: the imported name is a workspace module,
        # not a symbol; resolve its attributes like a module binding.
        _resolve_imported_module(analyzer, symbol_qn, rest, binding_name, owner_qn, finish)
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
