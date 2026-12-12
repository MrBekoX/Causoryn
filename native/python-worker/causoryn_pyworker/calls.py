# -*- coding: utf-8 -*-
"""Pass 2 AST call walking and target resolution (verified/heuristic/unresolved).

A call is verified only when the name it calls provably denotes the declaration
the edge points at: no local binding of the calling scope shadows it (scopes.py),
nothing rebinds a module or class name after its definition (bindings.py), no
decorator may replace the function (decorators.py) and no subclass of the
request, instance attribute or `global` write may redirect a `self` call
(classgraph.py). When one of these cannot be excluded the edge is heuristic and
names its candidates.
"""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

from .bindings import stable_definition
from .calls_imported import resolve_conditional_imported, resolve_imported
from .calls_member import (
    call_super,
    live_definition_decorator,
    member_uncertainty,
    override_targets,
    resolve_star_import_call,
)
from .calls_util import dotted_chain
from .decorators import replacing_decorator
from .mro import mangle_name, resolve_mro_member
from .protocol import MAX_AST_DEPTH, bounded_name, bounded_text
from .scopes import Scope, first_parameter

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)
_TYPE_ALIAS = getattr(ast, "TypeAlias", None)
Owner = Tuple[str, str, Optional[str]]


class _Walk:
    """The callable whose body is being walked."""

    def __init__(
        self,
        analyzer: FileAnalyzer,
        owner: Owner,
        node: ast.AST,
        scope: Optional[Scope],
        method_classes: Optional[Dict[int, Optional[str]]] = None,
    ) -> None:
        self.analyzer = analyzer
        self.owner = owner
        self.node = node
        self.scope = scope
        # id(def node) -> qualified name of the class that declares it as a member.
        self.method_classes = method_classes or {}


def resolve_file_calls(analyzer: FileAnalyzer) -> None:
    """Walks all declared callables in `analyzer` and emits CALLS edges."""
    method_classes = {id(entry[0]): entry[3] for entry in analyzer.callables}
    try:
        for node, kind, qualified, class_qn in analyzer.callables:
            if analyzer.collector.budget_exceeded:
                return  # nothing more can be admitted
            scope = analyzer.scopes.scope_of(node) if analyzer.scopes is not None else None
            walk = _Walk(analyzer, (kind, qualified, class_qn), node, scope, method_classes)
            try:
                for statement in node.body:
                    _walk_calls(walk, statement, scope, depth=1)
            except RecursionError:
                # Isolated per callable: its remaining calls are skipped.
                analyzer.recursion_exceeded = True
    finally:
        analyzer._walk_depth = 0
        analyzer._release_source_lines()


def _outer_header_expressions(node: Any) -> List[Optional[ast.AST]]:
    """Header expressions evaluated in the enclosing scope (before PEP 695 type_params)."""
    found: List[Optional[ast.AST]] = list(node.decorator_list)
    if not isinstance(node, ast.ClassDef):
        found.extend(node.args.defaults)
        found.extend(node.args.kw_defaults)
    return found


def _type_param_header_expressions(node: Any) -> List[Optional[ast.AST]]:
    """Header expressions evaluated in the PEP 695 type-parameter scope when present."""
    found: List[Optional[ast.AST]] = []
    for param in getattr(node, "type_params", None) or []:
        bound = getattr(param, "bound", None)
        default_value = getattr(param, "default_value", None)
        if bound is not None:
            found.append(bound)
        if default_value is not None:
            found.append(default_value)
    if isinstance(node, ast.ClassDef):
        found.extend(node.bases)
        found.extend(keyword.value for keyword in node.keywords)
    else:
        args = node.args
        for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg]:
            if arg is not None:
                found.append(arg.annotation)
        found.append(node.returns)
    return found


def _header_expressions(node: Any) -> List[Optional[ast.AST]]:
    """All header expressions of a nested `def` or `class` (used by routefactory.py)."""
    return [*_outer_header_expressions(node), *_type_param_header_expressions(node)]


def _walk_calls(walk: _Walk, statement: ast.AST, scope: Optional[Scope], depth: int) -> None:
    analyzer = walk.analyzer
    if depth > MAX_AST_DEPTH:
        analyzer.depth_exceeded = True
        return
    if analyzer.collector.budget_exceeded:
        return  # nothing more can be admitted

    if isinstance(statement, ast.Call):
        analyzer._walk_depth = depth
        handled_super = _resolve_call(walk, statement, scope)
        analyzer._walk_depth = 0
        if handled_super:
            assert isinstance(statement.func, ast.Attribute) and isinstance(statement.func.value, ast.Call)
            for child in [*statement.func.value.args, *statement.args, *(kw.value for kw in statement.keywords)]:
                _walk_calls(walk, child, scope, depth + 1)
            return

    if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        for child in _outer_header_expressions(statement):
            if child is not None:
                _walk_calls(walk, child, scope, depth + 1)
        tp_scope = (
            analyzer.scopes.type_param_scope_of(statement)
            if analyzer.scopes is not None
            else None
        ) or scope
        for child in _type_param_header_expressions(statement):
            if child is not None:
                _walk_calls(walk, child, tp_scope, depth + 1)
        if isinstance(statement, ast.ClassDef):
            body_scope = analyzer.scopes.scope_of(statement) if analyzer.scopes is not None else None
            for child in statement.body:
                _walk_calls(walk, child, body_scope, depth + 1)
        return
    if _TYPE_ALIAS is not None and isinstance(statement, _TYPE_ALIAS):
        tp_scope = (
            analyzer.scopes.type_param_scope_of(statement)
            if analyzer.scopes is not None
            else None
        ) or scope
        for param in getattr(statement, "type_params", None) or []:
            for expr in (getattr(param, "bound", None), getattr(param, "default_value", None)):
                if expr is not None:
                    _walk_calls(walk, expr, tp_scope, depth + 1)
        value = getattr(statement, "value", None)
        if value is not None:
            _walk_calls(walk, value, tp_scope, depth + 1)
        return
    inner = analyzer.scopes.scope_of(statement) if analyzer.scopes is not None else None
    if isinstance(statement, ast.Lambda):
        for child in [*statement.args.defaults, *statement.args.kw_defaults]:
            if child is not None:
                _walk_calls(walk, child, scope, depth + 1)
        _walk_calls(walk, statement.body, inner, depth + 1)
        return
    if isinstance(statement, _COMPREHENSIONS):
        for index, generator in enumerate(statement.generators):
            _walk_calls(walk, generator.iter, scope if index == 0 else inner, depth + 1)
            _walk_calls(walk, generator.target, inner, depth + 1)
            for condition in generator.ifs:
                _walk_calls(walk, condition, inner, depth + 1)
        for element in ([statement.key, statement.value] if isinstance(statement, ast.DictComp) else [statement.elt]):
            _walk_calls(walk, element, inner, depth + 1)
        return
    for child in ast.iter_child_nodes(statement):
        _walk_calls(walk, child, scope, depth + 1)


def _unresolved(owner_qn: str, text: str) -> str:
    return (
        f"CALLS: {owner_qn} \u2192 {bounded_text(text)} could not be resolved (unresolved); "
        "no fabricated target was produced."
    )


def _resolve_call(walk: _Walk, call: ast.Call, scope: Optional[Scope]) -> bool:
    analyzer = walk.analyzer
    owner_kind, owner_qn, _ = walk.owner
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
        _call_name(walk, func.id, scope, finish)
        return False

    if isinstance(func, ast.Attribute):
        if call_super(walk, call, scope, finish):
            return True
        chain = dotted_chain(func)
        if chain is None:
            source = analyzer.render(func)
            finish("unresolved", analyzer.external_ref(source), _unresolved(owner_qn, source))
            return False
        _call_chain(walk, chain, scope, finish)
        return False

    source = analyzer.render(func)
    finish("unresolved", analyzer.external_ref(source), _unresolved(owner_qn, source))
    return False


def _lookup(scope: Optional[Scope], name: str) -> Tuple[str, Optional[Scope]]:
    return scope.resolve(name) if scope is not None else ("unknown", None)


def _target(analyzer: FileAnalyzer, kind: str, qualified: str, path: str) -> Dict[str, Any]:
    return {"kind": kind, "qualifiedName": qualified, "relativePath": path}


def _heuristic(
    analyzer: FileAnalyzer,
    owner_qn: str,
    finish: Any,
    targets: List[Dict[str, Any]],
    reason: str,
    subject: str,
) -> None:
    """One heuristic edge per candidate; each names every candidate."""
    candidates = sorted({target["qualifiedName"] for target in targets})
    for target in targets:
        finish(
            "heuristic",
            target,
            f"CALLS: {owner_qn} \u2192 {target['qualifiedName']} is a candidate for {bounded_text(subject)} "
            f"(heuristic): {bounded_text(reason)}.",
            {"candidates": candidates, "reason": bounded_text(reason)},
        )


def _call_name(walk: _Walk, name: str, scope: Optional[Scope], finish: Any) -> None:
    analyzer = walk.analyzer
    owner_qn = walk.owner[1]
    kind, defining = _lookup(scope, name)
    if kind in ("local", "free") and defining is not None:
        _call_local(walk, name, defining, finish)
        return
    if name in analyzer.module_symbols:
        target_kind, target_qn = analyzer.module_symbols[name]
        reason = (
            "the scopes of the file could not be built"
            if kind == "unknown"
            else _module_symbol_uncertainty(analyzer, name, target_kind)
        )
        if reason is None:
            finish(
                "verified",
                analyzer.ref(target_kind, target_qn),
                f"CALLS: {owner_qn} \u2192 {target_qn} resolved via the AST name binding of "
                f"'{name}' defined in the same module (verified).",
            )
            return
        targets = [analyzer.ref(target_kind, target_qn), *_other_candidates(analyzer, name, target_qn)]
        _heuristic(analyzer, owner_qn, finish, targets, reason, name)
        return
    if name in analyzer.import_bindings:
        resolve_imported(analyzer, analyzer.import_bindings[name], name, [], owner_qn, finish)
        return
    if name in analyzer.conditional_import_bindings:
        if resolve_conditional_imported(analyzer, analyzer.conditional_import_bindings[name], name, [], owner_qn, finish):
            return
    if resolve_star_import_call(analyzer, name, [], owner_qn, finish):
        return
    finish("unresolved", analyzer.external_ref(name), _unresolved(owner_qn, name))


def _other_candidates(analyzer: FileAnalyzer, name: str, target_qn: str) -> List[Dict[str, Any]]:
    """Other objects a rebound module name may denote: imported symbols of the
    same name and the function an assignment binds it to."""
    found: List[Dict[str, Any]] = []
    seen = {target_qn}
    collector = analyzer.collector
    import_list: List[Tuple[str, ...]] = []
    direct = analyzer.import_bindings.get(name)
    if direct is not None:
        import_list.append(direct)
    import_list.extend(analyzer.conditional_import_bindings.get(name, []))
    for binding in import_list:
        if binding[0] == "symbol":
            mod_path = collector.resolve_module_path(binding[1], analyzer.path) if binding[1] else None
            canon_mod = collector.canonical_module_of_path(mod_path) if mod_path is not None else binding[1]
            qualified = f"{canon_mod}.{binding[2]}" if canon_mod else binding[2]
            entry = collector.symbol_registry.get(qualified)
            if entry is not None and qualified not in seen:
                seen.add(qualified)
                found.append(_target(analyzer, entry[0], qualified, entry[1]))
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    if root is not None:
        for item in root.bindings.get(name, []):
            node = item.node
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Name):
                other = analyzer.module_symbols.get(node.value.id)
                if other is not None and other[1] not in seen:
                    seen.add(other[1])
                    found.append(analyzer.ref(other[0], other[1]))
    return found


def _module_symbol_uncertainty(analyzer: FileAnalyzer, name: str, kind: str) -> Optional[str]:
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    reason = stable_definition(analyzer, root, name)
    if reason is not None:
        return reason
    if kind in ("Function", "Class"):
        return live_definition_decorator(analyzer, root, name)
    return None


def _call_local(walk: _Walk, name: str, defining: Scope, finish: Any) -> None:
    analyzer = walk.analyzer
    owner_qn = walk.owner[1]
    bindings = defining.bindings.get(name, [])
    if len(bindings) == 1 and defining.kind == "function":
        only = bindings[0]
        if only.kind in ("def", "class") and only.direct:
            qualified = bounded_name(f"{defining.qn}.{name}")
            target_kind = "Class" if only.kind == "class" else "Function"
            if analyzer.collector.has_node(target_kind, qualified, analyzer.path):
                replaced = replacing_decorator(analyzer, only.node, defining)
                if replaced is None:
                    finish(
                        "verified",
                        analyzer.ref(target_kind, qualified),
                        f"CALLS: {owner_qn} \u2192 {qualified} resolved via the local definition of "
                        f"'{name}' in {defining.qn} (verified).",
                    )
                else:
                    _heuristic(
                        analyzer, owner_qn, finish, [analyzer.ref(target_kind, qualified)],
                        f"the decorator '{replaced}' of the definition may replace the {target_kind.lower()}", name,
                    )
                return
        if only.kind == "import" and only.alias is not None:
            from .imports import import_binding

            _, binding, _ = import_binding(analyzer.path, only.node, only.alias, analyzer.collector)
            resolve_imported(analyzer, binding, name, [], owner_qn, finish)
            return
    finish("unresolved", analyzer.external_ref(name), _unresolved(owner_qn, name))


def _call_chain(walk: _Walk, chain: List[str], scope: Optional[Scope], finish: Any) -> None:
    analyzer = walk.analyzer
    owner_qn = walk.owner[1]
    root, rest = chain[0], chain[1:]
    text = ".".join(chain)
    kind, defining = _lookup(scope, root)

    instance_class = _instance_class(walk, root, kind, defining) if rest else None
    if instance_class is not None:
        _call_self(walk, instance_class, root, rest, finish)
        return

    if kind in ("local", "free") or kind == "unknown":
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    # SameModuleClass.<m>: own class member table or inherited via C3 MRO.
    if len(rest) == 1 and root in analyzer.module_symbols:
        target_kind, target_qn = analyzer.module_symbols[root]
        if target_kind == "Class":
            member = analyzer.class_members.get(target_qn, {}).get(rest[0])
            defining_class = target_qn
            defining_analyzer = analyzer
            mro_reason: Optional[str] = None
            target_ref: Optional[Dict[str, Any]] = None
            if member is not None:
                target_ref = analyzer.ref(member[0], member[1])
            else:
                inherited = resolve_mro_member(analyzer.collector, target_qn, rest[0], start_after=True)
                if inherited is not None:
                    defining_class = inherited.owner_class
                    defining_analyzer = inherited.owner_analyzer
                    mro_reason = inherited.uncertain_reason
                    target_ref = _target(analyzer, inherited.member_kind, inherited.member_qn, inherited.member_path)
            if target_ref is None:
                finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
                return
            reason = (
                _module_symbol_uncertainty(analyzer, root, "Class")
                or mro_reason
                or member_uncertainty(
                    analyzer,
                    target_qn,
                    rest[0],
                    1,
                    check_family=False,
                    defining_class=defining_class,
                    defining_analyzer=defining_analyzer,
                )
            )
            if reason is None:
                finish(
                    "verified",
                    target_ref,
                    f"CALLS: {owner_qn} \u2192 {target_ref['qualifiedName']} resolved via the member table "
                    f"of class {target_qn} (verified).",
                )
            else:
                _heuristic(analyzer, owner_qn, finish, [target_ref], reason, text)
            return
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    if root in analyzer.module_symbols:
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    if root in analyzer.import_bindings:
        resolve_imported(analyzer, analyzer.import_bindings[root], root, rest, owner_qn, finish)
        return

    if root in analyzer.conditional_import_bindings:
        if resolve_conditional_imported(analyzer, analyzer.conditional_import_bindings[root], root, rest, owner_qn, finish):
            return

    if resolve_star_import_call(analyzer, root, rest, owner_qn, finish):
        return

    finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))


def _instance_class(walk: _Walk, root: str, kind: str, defining: Optional[Scope]) -> Optional[str]:
    """The class whose instance `root` is: `root` is the first parameter of a
    method, read in that method or, as a free variable, in a nested function."""
    if kind not in ("local", "free") or defining is None or not isinstance(defining.node, ast.AST):
        return None
    class_qn = walk.method_classes.get(id(defining.node))
    if class_qn is None or root != first_parameter(defining.node):
        return None
    bindings = defining.bindings.get(root, [])
    if len(bindings) != 1 or bindings[0].kind != "param":
        return None
    for decorator in getattr(defining.node, "decorator_list", []):
        if isinstance(decorator, ast.Name) and decorator.id == "staticmethod":
            return None
    return class_qn


def _call_self(walk: _Walk, owner_class_qn: str, root: str, rest: List[str], finish: Any) -> None:
    analyzer = walk.analyzer
    owner_qn = walk.owner[1]
    text = ".".join([root, *rest])
    member = analyzer.class_members.get(owner_class_qn, {}).get(rest[0])
    defining_class = owner_class_qn
    defining_analyzer = analyzer
    mro_reason: Optional[str] = None
    target: Optional[Dict[str, Any]] = None
    if member is not None:
        target = analyzer.ref(member[0], member[1])
    else:
        mangled_from = owner_class_qn if mangle_name(owner_class_qn, rest[0]) is not None else None
        inherited = resolve_mro_member(
            analyzer.collector, owner_class_qn, rest[0], start_after=True, mangled_from=mangled_from
        )
        if inherited is not None:
            defining_class = inherited.owner_class
            defining_analyzer = inherited.owner_analyzer
            mro_reason = inherited.uncertain_reason
            target = _target(analyzer, inherited.member_kind, inherited.member_qn, inherited.member_path)

    if target is None:
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    uncertainty = member_uncertainty(
        analyzer,
        owner_class_qn,
        rest[0],
        len(rest),
        check_family=True,
        defining_class=defining_class,
        defining_analyzer=defining_analyzer,
    )
    if uncertainty == "":
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return
    reason = mro_reason or uncertainty
    if reason is None:
        finish(
            "verified",
            target,
            f"CALLS: {owner_qn} \u2192 {target['qualifiedName']} resolved '{bounded_text(text if len(rest) == 1 else root + '.' + rest[0])}' "
            f"via the MRO member table of {owner_class_qn} (verified).",
        )
        return
    candidates = [target, *override_targets(analyzer, owner_class_qn, rest[0])]
    _heuristic(analyzer, owner_qn, finish, candidates, reason, text)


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
    ambiguity as the CALLS edge, for in-workspace non-Test targets only."""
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


__all__ = ["dotted_chain", "resolve_file_calls"]
