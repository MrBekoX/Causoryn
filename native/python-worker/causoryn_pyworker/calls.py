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

from .bindings import definitions, last_binding, stable_definition
from .calls_imported import resolve_imported
from .calls_util import dotted_chain
from .classgraph import class_graph
from .decorators import decorator_origin, replacing_decorator, singledispatch_candidates
from .protocol import MAX_AST_DEPTH, bounded_name, bounded_text
from .scopes import Scope, first_parameter

if TYPE_CHECKING:
    from .analyzer import FileAnalyzer

_COMPREHENSIONS = (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)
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


def _header_expressions(node: Any) -> List[Optional[ast.AST]]:
    """The expressions a nested `def` or `class` statement evaluates in the
    scope that contains it: decorators, defaults, annotations, bases."""
    found: List[Optional[ast.AST]] = list(node.decorator_list)
    if isinstance(node, ast.ClassDef):
        found.extend(node.bases)
        found.extend(keyword.value for keyword in node.keywords)
    else:
        args = node.args
        found.extend(args.defaults)
        found.extend(args.kw_defaults)
        for arg in [*args.posonlyargs, *args.args, *args.kwonlyargs, args.vararg, args.kwarg]:
            if arg is not None:
                found.append(arg.annotation)
        found.append(node.returns)
    return found


def _walk_calls(walk: _Walk, statement: ast.AST, scope: Optional[Scope], depth: int) -> None:
    analyzer = walk.analyzer
    if depth > MAX_AST_DEPTH:
        analyzer.depth_exceeded = True
        return
    if analyzer.collector.budget_exceeded:
        return  # nothing more can be admitted

    if isinstance(statement, ast.Call):
        # Each walk level is one Python frame: renders of this call know
        # at least this many frames are in use (see FileAnalyzer.render).
        analyzer._walk_depth = depth
        _resolve_call(walk, statement, scope)
        analyzer._walk_depth = 0

    if isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        # The body of a nested function is walked under its own callable
        # entry; its decorators, defaults and bases run in this scope. The
        # body of a nested class runs when its class statement does, that
        # is, in the calling function, in the scope of the class body.
        for child in _header_expressions(statement):
            if child is not None:
                _walk_calls(walk, child, scope, depth + 1)
        if isinstance(statement, ast.ClassDef):
            body_scope = analyzer.scopes.scope_of(statement) if analyzer.scopes is not None else None
            for child in statement.body:
                _walk_calls(walk, child, body_scope, depth + 1)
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
            # The iterable of the first generator is evaluated in the enclosing scope.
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


def _resolve_call(walk: _Walk, call: ast.Call, scope: Optional[Scope]) -> None:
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
        return

    if isinstance(func, ast.Attribute):
        chain = dotted_chain(func)
        if chain is None:
            source = analyzer.render(func)
            finish("unresolved", analyzer.external_ref(source), _unresolved(owner_qn, source))
            return
        _call_chain(walk, chain, scope, finish)
        return

    source = analyzer.render(func)
    finish("unresolved", analyzer.external_ref(source), _unresolved(owner_qn, source))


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
        reason = None
        if kind == "unknown":
            reason = "the scopes of the file could not be built"
        else:
            reason = _module_symbol_uncertainty(analyzer, name, target_kind)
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
    finish("unresolved", analyzer.external_ref(name), _unresolved(owner_qn, name))


def _other_candidates(analyzer: FileAnalyzer, name: str, target_qn: str) -> List[Dict[str, Any]]:
    """Other objects a rebound module name may denote: the imported symbol of
    the same name and the function an assignment binds it to."""
    found: List[Dict[str, Any]] = []
    collector = analyzer.collector
    binding = analyzer.import_bindings.get(name)
    if binding is not None and binding[0] == "symbol":
        qualified = f"{binding[1]}.{binding[2]}" if binding[1] else binding[2]
        entry = collector.symbol_registry.get(qualified)
        if entry is not None:
            found.append(_target(analyzer, entry[0], qualified, entry[1]))
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    if root is not None:
        for item in root.bindings.get(name, []):
            node = item.node
            if isinstance(node, ast.Assign) and isinstance(node.value, ast.Name):
                other = analyzer.module_symbols.get(node.value.id)
                if other is not None and other[1] != target_qn:
                    found.append(analyzer.ref(other[0], other[1]))
    return found


def _module_symbol_uncertainty(analyzer: FileAnalyzer, name: str, kind: str) -> Optional[str]:
    root = analyzer.scopes.root if analyzer.scopes is not None else None
    reason = stable_definition(analyzer, root, name)
    if reason is not None:
        return reason
    if kind in ("Function", "Class"):
        return _live_definition_decorator(analyzer, root, name)
    return None


def _live_definition_decorator(analyzer: FileAnalyzer, scope: Optional[Scope], name: str) -> Optional[str]:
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

            _, binding, _ = import_binding(analyzer.path, only.node, only.alias)
            resolve_imported(analyzer, binding, name, [], owner_qn, finish)
            return
    finish("unresolved", analyzer.external_ref(name), _unresolved(owner_qn, name))


def _call_chain(walk: _Walk, chain: List[str], scope: Optional[Scope], finish: Any) -> None:
    analyzer = walk.analyzer
    owner_qn = walk.owner[1]
    root, rest = chain[0], chain[1:]
    text = ".".join(chain)
    kind, defining = _lookup(scope, root)

    # self.<m>: the member table of the enclosing class, unless a subclass or an
    # instance attribute may redirect the call.
    instance_class = _instance_class(walk, root, kind, defining) if rest else None
    if instance_class is not None:
        _call_self(walk, instance_class, root, rest, finish)
        return

    if kind in ("local", "free") or kind == "unknown":
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    # SameModuleClass.<m>: class member table in the same module.
    if len(rest) == 1 and root in analyzer.module_symbols:
        target_kind, target_qn = analyzer.module_symbols[root]
        if target_kind == "Class":
            member = analyzer.class_members.get(target_qn, {}).get(rest[0])
            if member is None:
                finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
                return
            reason = _module_symbol_uncertainty(analyzer, root, "Class") or _member_uncertainty(
                analyzer, target_qn, rest[0], 1, check_family=False
            )
            targets = [analyzer.ref(member[0], member[1])]
            if reason is None:
                finish(
                    "verified",
                    targets[0],
                    f"CALLS: {owner_qn} \u2192 {member[1]} resolved via the member table "
                    f"of class {target_qn} defined in the same module (verified).",
                )
            else:
                _heuristic(analyzer, owner_qn, finish, targets, reason, text)
            return
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    if root in analyzer.module_symbols:
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return

    if root in analyzer.import_bindings:
        resolve_imported(analyzer, analyzer.import_bindings[root], root, rest, owner_qn, finish)
        return

    finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))


def _instance_class(walk: _Walk, root: str, kind: str, defining: Optional[Scope]) -> Optional[str]:
    """The class whose instance `root` is: `root` is the first parameter of a
    method, read in that method or, as a free variable, in a function nested
    in it (a decorator or callback closure that uses `self`)."""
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
    if member is None:
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return
    reason = _member_uncertainty(analyzer, owner_class_qn, rest[0], len(rest), check_family=True)
    if reason == "":
        # `self.attr.m()` calls m on another object: no call of `attr` itself.
        finish("unresolved", analyzer.external_ref(text), _unresolved(owner_qn, text))
        return
    target = analyzer.ref(member[0], member[1])
    if reason is None:
        finish(
            "verified",
            target,
            f"CALLS: {owner_qn} \u2192 {member[1]} resolved '{bounded_text(text if len(rest) == 1 else root + '.' + rest[0])}' "
            f"via the member table of the enclosing class {owner_class_qn} (verified).",
        )
        return
    candidates = [target, *_override_targets(analyzer, owner_class_qn, rest[0])]
    _heuristic(analyzer, owner_qn, finish, candidates, reason, text)


def _override_targets(analyzer: FileAnalyzer, class_qn: str, name: str) -> List[Dict[str, Any]]:
    graph = class_graph(analyzer.collector)
    found: List[Dict[str, Any]] = []
    for descendant in [*_override_classes(graph, class_qn), *_dynamic_classes(graph, class_qn, name)]:
        if graph.binds(descendant, name):
            entry = graph.entry(descendant)
            member = entry.analyzer.class_members.get(descendant, {}).get(name)
            if member is not None:
                found.append(_target(analyzer, member[0], member[1], entry.path))
    return found


def _override_classes(graph: Any, class_qn: str) -> List[str]:
    """The classes that can run instead of `class_qn` for a call on `self`: its
    descendants, and the other bases of a descendant (a sibling mixin may come
    before `class_qn` in the MRO of the descendant and bind the name)."""
    descendants = graph.descendants(class_qn)
    lineage = {class_qn, *graph.ancestors(class_qn)}
    siblings = {other for d in descendants for other in graph.ancestors(d) if other not in lineage}
    return [*descendants, *sorted(siblings - set(descendants))]


def _dynamic_classes(graph: Any, class_qn: str, name: str) -> List[str]:
    return [other for other in graph.dynamic_binders(name) if other != class_qn]


def _member_uncertainty(
    analyzer: FileAnalyzer, class_qn: str, name: str, depth: int, check_family: bool
) -> Optional[str]:
    """Why a call that reaches the member `name` of class `class_qn` may run
    something else (None: it cannot). The empty string means that the chain
    after the member is not a call of the member at all."""
    scope = analyzer.scopes.classes.get(class_qn) if analyzer.scopes is not None else None
    reason = stable_definition(analyzer, scope, name)
    if reason is not None:
        return reason
    defs = definitions(scope, name)
    if depth > 1:
        # `self.attr.m()` runs the getter of a property, and nothing else of `attr`.
        if not any(_is_property(analyzer, node, scope) for node in defs):
            return ""
    else:
        decorated = _live_definition_decorator(analyzer, scope, name)
        if decorated is not None:
            return decorated
    if not check_family or (name.startswith("__") and not name.endswith("__")):
        # A name-mangled private name is bound by the class that contains the call.
        return None
    graph = class_graph(analyzer.collector)
    for descendant in graph.descendants(class_qn):
        if graph.binds(descendant, name):
            return f"a subclass of the request ({descendant}) binds '{name}', and the call is dispatched on the instance"
    lineage = {class_qn, *graph.ancestors(class_qn)}
    for descendant in graph.descendants(class_qn):
        for other in graph.ancestors(descendant):
            if other not in lineage and graph.binds(other, name):
                return (
                    f"{other}, another base of the subclass {descendant}, binds '{name}' "
                    f"and may precede {class_qn} in its MRO"
                )
    branch = {class_qn, *graph.descendants(class_qn)}
    for descendant in graph.descendants(class_qn):
        # index of the first base of D that leads to class_qn
        leads = [i for target, i in graph.base_index.get(descendant, {}).items() if target in branch]
        if not leads:
            continue
        for opaque, index in graph.opaque.get(descendant, []):
            if index < min(leads):
                return f"{opaque}, a base of the subclass {descendant} that the worker cannot resolve, comes before {class_qn} in its bases and may bind '{name}'"
    for other in _dynamic_classes(graph, class_qn, name):
        return f"{other} has a base class that the worker cannot resolve (it may derive from {class_qn}) and binds '{name}'"
    for member_class in [class_qn, *graph.ancestors(class_qn), *graph.descendants(class_qn)]:
        rewriting = graph.rewriter(member_class)
        if rewriting is not None and (rewriting[2] or name in rewriting[1]):
            return f"the class decorator '{rewriting[0]}' of {member_class} may replace its methods (setattr on the class)"
        outside = graph.written_from_outside(member_class, name)
        if outside is not None:
            return outside
        names, dynamic, intercepts = graph.stores(member_class)
        if name in names:
            return f"a method of {member_class} assigns an instance attribute '{name}' that shadows the method"
        if dynamic:
            return f"{member_class} writes instance attributes by a computed name, which may shadow '{name}'"
        if intercepts:
            return f"{member_class} intercepts attribute access (__getattribute__ or __setattr__)"
    return None


def _is_property(analyzer: FileAnalyzer, node: ast.AST, scope: Optional[Scope]) -> bool:
    for decorator in getattr(node, "decorator_list", []):
        if scope is not None and decorator_origin(analyzer, decorator, scope) == "property":
            return True
    return False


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


# dotted_chain lives in calls_util (heritage and the decorator rules import it);
# it is re-exported here for the package interface.
__all__ = ["dotted_chain", "resolve_file_calls"]
