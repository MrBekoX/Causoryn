# -*- coding: utf-8 -*-
"""Class-member uncertainty, name-mangling checks, `super()` MRO dispatch, and
workspace star-import call resolution (extracted from calls.py to keep modules <=500 lines)."""

from __future__ import annotations

import ast
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Set, Tuple

from .bindings import definitions, last_binding, stable_definition
from .classgraph import class_graph
from .decorators import decorator_origin, replacing_decorator
from .mro import mangle_name, resolve_mro_member, same_mangle_prefix, super_mro_member
from .protocol import bounded_text
from .scopes import Scope

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer


def live_definition_decorator(analyzer: FileAnalyzer, scope: Optional[Scope], name: str) -> Optional[str]:
    """The decorator that may replace the live definition of `name` in `scope`, if any."""
    last = last_binding(scope, name)
    if last is not None and last.kind in ("def", "class") and last.direct:
        live = [last.node]
    else:
        live = [] if scope is None else [b.node for b in scope.bindings.get(name, []) if b.kind in ("def", "class")]
    for node in live:
        replaced = replacing_decorator(analyzer, node, scope)
        if replaced is not None:
            what = "class" if isinstance(node, ast.ClassDef) else "function"
            return f"the decorator '{replaced}' of the definition may replace the {what}"
    return None


def _is_property(analyzer: FileAnalyzer, node: ast.AST, scope: Optional[Scope]) -> bool:
    for decorator in getattr(node, "decorator_list", []):
        if scope is not None and decorator_origin(analyzer, decorator, scope) == "property":
            return True
    return False


def _override_classes(graph: Any, class_qn: str) -> List[str]:
    """Classes that can run instead of `class_qn` for a call on `self`: its
    descendants, and the other bases of a descendant (sibling mixins)."""
    descendants = graph.descendants(class_qn)
    lineage = {class_qn, *graph.ancestors(class_qn)}
    siblings = {other for d in descendants for other in graph.ancestors(d) if other not in lineage}
    return [*descendants, *sorted(siblings - set(descendants))]


def _dynamic_classes(graph: Any, class_qn: str, name: str, mangled: Optional[str] = None) -> List[str]:
    if mangled is None:
        return [other for other in graph.dynamic_binders(name) if other != class_qn]
    found: List[str] = []
    for other in graph.dynamic:
        if other == class_qn:
            continue
        if (same_mangle_prefix(other, class_qn) and graph.binds(other, name)) or graph.binds(other, mangled):
            found.append(other)
    return found


def override_targets(analyzer: FileAnalyzer, class_qn: str, name: str) -> List[Dict[str, Any]]:
    graph = class_graph(analyzer.collector)
    mangled = mangle_name(class_qn, name)
    found: List[Dict[str, Any]] = []
    seen: Set[str] = set()
    for candidate_cls in [*_override_classes(graph, class_qn), *_dynamic_classes(graph, class_qn, name, mangled)]:
        lookup_names = [name] if mangled is None else (
            [name, mangled] if same_mangle_prefix(candidate_cls, class_qn) else [mangled]
        )
        for attr in lookup_names:
            if not graph.binds(candidate_cls, attr):
                continue
            entry = graph.entry(candidate_cls)
            member = entry.analyzer.class_members.get(candidate_cls, {}).get(attr) if entry is not None else None
            if member is not None and member[1] not in seen:
                seen.add(member[1])
                found.append({"kind": member[0], "qualifiedName": member[1], "relativePath": entry.path})
    return found


def _class_written_or_rewritten(graph: Any, member_class: str, name: str, mangled: Optional[str]) -> Optional[str]:
    rewriting = graph.rewriter(member_class)
    if rewriting is not None and (
        rewriting[2] or name in rewriting[1] or (mangled is not None and mangled in rewriting[1])
    ):
        return f"the class decorator '{rewriting[0]}' of {member_class} may replace its methods (setattr on the class)"
    outside = graph.written_from_outside(member_class, name)
    if outside is not None:
        return outside
    if mangled is not None:
        outside_mangled = graph.written_from_outside(member_class, mangled)
        if outside_mangled is not None:
            return outside_mangled
    return None


def member_uncertainty(
    analyzer: FileAnalyzer,
    class_qn: str,
    name: str,
    depth: int,
    check_family: bool,
    defining_class: Optional[str] = None,
    defining_analyzer: Optional[FileAnalyzer] = None,
) -> Optional[str]:
    """Why a call that reaches member `name` of `class_qn` (defined on
    `defining_class` when inherited) may run something else (None: it cannot).
    The empty string means the chain after the member is not a call of it."""
    def_cls = defining_class or class_qn
    def_analyzer = defining_analyzer or analyzer
    scope = def_analyzer.scopes.classes.get(def_cls) if def_analyzer.scopes is not None else None
    reason = stable_definition(def_analyzer, scope, name)
    if reason is not None:
        return reason
    defs = definitions(scope, name)
    if depth > 1:
        if not any(_is_property(def_analyzer, node, scope) for node in defs):
            return ""
    else:
        decorated = live_definition_decorator(def_analyzer, scope, name)
        if decorated is not None:
            return decorated

    graph = class_graph(analyzer.collector)
    mangled = mangle_name(class_qn, name)

    if not check_family:
        # SameModuleClass.m(): subclasses and instance stores do not redirect it,
        # but class decorators and external class writes on the class/ancestors do.
        for member_class in [class_qn, *graph.ancestors(class_qn)]:
            changed = _class_written_or_rewritten(graph, member_class, name, mangled)
            if changed is not None:
                return changed
        return None

    for descendant in graph.descendants(class_qn):
        if mangled is None:
            if graph.binds(descendant, name):
                return f"a subclass of the request ({descendant}) binds '{name}', and the call is dispatched on the instance"
        elif (same_mangle_prefix(descendant, class_qn) and graph.binds(descendant, name)) or graph.binds(descendant, mangled):
            return f"a subclass of the request ({descendant}) collides with name-mangled '{mangled}', and the call is dispatched on the instance"

    lineage = {class_qn, *graph.ancestors(class_qn)}
    for descendant in graph.descendants(class_qn):
        for other in graph.ancestors(descendant):
            if other in lineage:
                continue
            if mangled is None:
                if graph.binds(other, name):
                    return (
                        f"{other}, another base of the subclass {descendant}, binds '{name}' "
                        f"and may precede {class_qn} in its MRO"
                    )
            elif (same_mangle_prefix(other, class_qn) and graph.binds(other, name)) or graph.binds(other, mangled):
                return (
                    f"{other}, another base of the subclass {descendant}, collides with name-mangled '{mangled}' "
                    f"and may precede {class_qn} in its MRO"
                )

    branch = {class_qn, *graph.descendants(class_qn)}
    for descendant in graph.descendants(class_qn):
        leads = [i for target, i in graph.base_index.get(descendant, {}).items() if target in branch]
        if not leads:
            continue
        for opaque, index in graph.opaque.get(descendant, []):
            if index < min(leads):
                return f"{opaque}, a base of the subclass {descendant} that the worker cannot resolve, comes before {class_qn} in its bases and may bind '{name}'"

    for other in _dynamic_classes(graph, class_qn, name, mangled):
        return f"{other} has a base class that the worker cannot resolve (it may derive from {class_qn}) and binds '{name}'"

    for member_class in [class_qn, *graph.ancestors(class_qn), *graph.descendants(class_qn)]:
        changed = _class_written_or_rewritten(graph, member_class, name, mangled)
        if changed is not None:
            return changed
        names, dynamic, intercepts = graph.stores(member_class)
        if mangled is None:
            if name in names:
                return f"a method of {member_class} assigns an instance attribute '{name}' that shadows the method"
        elif (same_mangle_prefix(member_class, class_qn) and name in names) or mangled in names:
            return f"a method of {member_class} assigns an instance attribute '{name}' that shadows the mangled method"
        if dynamic:
            return f"{member_class} writes instance attributes by a computed name, which may shadow '{name}'"
        if intercepts:
            return f"{member_class} intercepts attribute access (__getattribute__ or __setattr__)"
    return None


def _enclosing_method_class(walk: Any, scope: Optional[Scope]) -> Optional[str]:
    current = scope
    while current is not None:
        if current.kind == "function":
            class_qn = walk.method_classes.get(id(current.node))
            if class_qn is not None:
                for decorator in getattr(current.node, "decorator_list", []):
                    if isinstance(decorator, ast.Name) and decorator.id == "staticmethod":
                        return None
                return class_qn
        current = current.parent
    return walk.owner[2]


def call_super(walk: Any, call: ast.Call, scope: Optional[Scope], finish: Any) -> bool:
    """Resolves `super().m()` and `super(Cls, self).m()` along C3 MRO."""
    func = call.func
    if not (isinstance(func, ast.Attribute) and isinstance(func.value, ast.Call)):
        return False
    super_call = func.value
    if not (isinstance(super_call.func, ast.Name) and super_call.func.id == "super"):
        return False
    if super_call.keywords:
        return False

    analyzer = walk.analyzer
    owner_qn = walk.owner[1]
    kind, _ = scope.resolve("super") if scope is not None else ("unknown", None)
    if (
        kind != "global"
        or "super" in analyzer.module_symbols
        or "super" in analyzer.import_bindings
        or "super" in analyzer.conditional_import_bindings
    ):
        return False

    owner_class_qn = _enclosing_method_class(walk, scope)
    if owner_class_qn is None:
        return False

    if len(super_call.args) == 2:
        first_arg = super_call.args[0]
        if not isinstance(first_arg, ast.Name):
            return False
        sym = analyzer.module_symbols.get(first_arg.id)
        if sym is None or sym[0] != "Class" or sym[1] != owner_class_qn:
            return False
    elif len(super_call.args) != 0:
        return False

    attr = func.attr
    hit = super_mro_member(analyzer.collector, owner_class_qn, attr)
    if hit is None:
        return False

    reason = hit.uncertain_reason
    if reason is None and hit.owner_analyzer is not None:
        reason = member_uncertainty(
            analyzer,
            hit.owner_class,
            attr,
            1,
            check_family=False,
            defining_class=hit.owner_class,
            defining_analyzer=hit.owner_analyzer,
        )
    if reason is None:
        graph = class_graph(analyzer.collector)
        for cls in [owner_class_qn, *graph.ancestors(owner_class_qn), *graph.descendants(owner_class_qn)]:
            _, _, intercepts = graph.stores(cls)
            if intercepts:
                reason = f"{cls} intercepts attribute access (__getattribute__ or __setattr__)"
                break

    target = {"kind": hit.member_kind, "qualifiedName": hit.member_qn, "relativePath": hit.member_path}
    text = f"super().{attr}"
    if reason is None and not hit.extra_candidates:
        finish(
            "verified",
            target,
            f"CALLS: {owner_qn} \u2192 {hit.member_qn} resolved '{bounded_text(text)}' "
            f"along the C3 MRO after {owner_class_qn} (verified).",
        )
        return True

    targets = [target, *hit.extra_candidates]
    candidates = sorted({t["qualifiedName"] for t in targets})
    why = reason or f"super().{attr} dispatch depends on the runtime MRO"
    for item in targets:
        finish(
            "heuristic",
            item,
            f"CALLS: {owner_qn} \u2192 {item['qualifiedName']} is a candidate for {bounded_text(text)} "
            f"(heuristic): {bounded_text(why)}.",
            {"candidates": candidates, "reason": bounded_text(why)},
        )
    return True


def resolve_star_import_call(
    analyzer: FileAnalyzer,
    name: str,
    rest: List[str],
    owner_qn: str,
    finish: Any,
) -> bool:
    """Resolves a bare or class-member call to a symbol exported by a workspace
    wildcard import (`from mod import *`) as heuristic candidate edge(s)."""
    root_scope = analyzer.scopes.root if analyzer.scopes is not None else None
    if root_scope is None or not root_scope.star_imports:
        return False
    collector = analyzer.collector
    targets: List[Dict[str, Any]] = []
    seen_qns: Set[str] = set()
    for star in root_scope.star_imports:
        level = star.level or 0
        if level > 0:
            path, _, _ = collector.resolve_relative_import(analyzer.path, level, star.module, None)
        else:
            path = collector.resolve_module_path(star.module or "", analyzer.path) if star.module else None
        if path is None:
            continue
        exports = collector.file_exports.get(path)
        if exports is None or not exports(name):
            continue
        canon = collector.canonical_module_of_path(path)
        symbol_qn = f"{canon}.{name}"
        entry = collector.symbol_registry.get(symbol_qn)
        if entry is None:
            continue
        target_kind, target_path = entry
        if rest:
            if len(rest) == 1 and target_kind == "Class":
                member = collector.class_member_registry.get(symbol_qn, {}).get(rest[0])
                if member is not None and member[1] not in seen_qns:
                    seen_qns.add(member[1])
                    targets.append({"kind": member[0], "qualifiedName": member[1], "relativePath": member[2]})
                elif member is None:
                    inherited = resolve_mro_member(collector, symbol_qn, rest[0], start_after=True)
                    if inherited is not None and inherited.member_qn not in seen_qns:
                        seen_qns.add(inherited.member_qn)
                        targets.append({
                            "kind": inherited.member_kind,
                            "qualifiedName": inherited.member_qn,
                            "relativePath": inherited.member_path,
                        })
            continue
        if symbol_qn not in seen_qns:
            seen_qns.add(symbol_qn)
            targets.append({"kind": target_kind, "qualifiedName": symbol_qn, "relativePath": target_path})

    if not targets:
        return False
    subject = ".".join([name, *rest]) if rest else name
    candidates = sorted({t["qualifiedName"] for t in targets})
    reason = "resolved through a workspace wildcard import ('from ... import *'); wildcard imports bind names dynamically"
    for target in targets:
        finish(
            "heuristic",
            target,
            f"CALLS: {owner_qn} \u2192 {target['qualifiedName']} is a candidate for {bounded_text(subject)} "
            f"(heuristic): {reason}.",
            {"candidates": candidates, "reason": reason},
        )
    return True
