# -*- coding: utf-8 -*-
"""C3 MRO linearization, inherited/super() member lookup, and name-mangling rules."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Dict, List, NamedTuple, Optional, Set, Tuple

if TYPE_CHECKING:
    from .classgraph import ClassGraph
    from .collector import RequestCollector

MAX_MRO_DEPTH = 32


class MroMember(NamedTuple):
    owner_class: str
    owner_analyzer: Any
    member_kind: str
    member_qn: str
    member_path: str
    uncertain_reason: Optional[str]
    extra_candidates: List[Dict[str, Any]]


def mangle_name(class_qn: str, attr_name: str) -> Optional[str]:
    """Python §4.2.2 private name mangling (`__x` -> `_Class__x`), or None."""
    if not (attr_name.startswith("__") and not attr_name.endswith("__")):
        return None
    simple = class_qn.rsplit(".", 1)[-1].lstrip("_")
    if not simple:
        return None
    return f"_{simple}{attr_name}"


def same_mangle_prefix(class_a: str, class_b: str) -> bool:
    """True when two classes share the same non-empty mangling prefix."""
    sa = class_a.rsplit(".", 1)[-1].lstrip("_")
    sb = class_b.rsplit(".", 1)[-1].lstrip("_")
    return bool(sa) and sa == sb


def _c3_merge(seqs: List[List[str]]) -> Optional[List[str]]:
    result: List[str] = []
    work = [list(s) for s in seqs if s]
    while work:
        chosen: Optional[str] = None
        for seq in work:
            head = seq[0]
            if all(head not in other[1:] for other in work):
                chosen = head
                break
        if chosen is None:
            return None
        result.append(chosen)
        work = [[item for item in seq if item != chosen] for seq in work]
        work = [seq for seq in work if seq]
    return result


def c3_mro(graph: ClassGraph, class_qn: str) -> Tuple[List[str], Optional[str]]:
    """Computes the C3 MRO of `class_qn` over resolved workspace bases.

    Returns `(mro_list, unmodeled_reason)` where `unmodeled_reason` is non-None
    if a cycle, C3 conflict, or unmodeled/rebound base prevents proving the exact MRO.
    """
    cache: Dict[str, Tuple[List[str], Optional[str]]] = graph.__dict__.setdefault("_mro_cache", {})
    if class_qn in cache:
        return cache[class_qn]

    visiting: Set[str] = set()

    def compute(cls: str, depth: int) -> Tuple[List[str], Optional[str]]:
        if cls in cache:
            return cache[cls]
        if cls in visiting or depth > MAX_MRO_DEPTH:
            return [cls], f"inheritance hierarchy of {cls} exceeds MRO depth or has a cycle"
        visiting.add(cls)
        try:
            bases = graph.direct_bases.get(cls, [])
            unmodeled: Optional[str] = graph.unmodeled_base.get(cls)
            if not bases:
                res = ([cls], unmodeled)
                cache[cls] = res
                return res
            parent_mros: List[List[str]] = []
            for base in bases:
                bmro, breason = compute(base, depth + 1)
                parent_mros.append(bmro)
                if unmodeled is None and breason is not None:
                    unmodeled = breason
            merged = _c3_merge([*parent_mros, list(bases)])
            if merged is None:
                fallback = [cls]
                for bmro in parent_mros:
                    for item in bmro:
                        if item not in fallback:
                            fallback.append(item)
                res = (fallback, unmodeled or f"C3 MRO of {cls} could not be linearized statically")
            else:
                res = ([cls, *merged], unmodeled)
            cache[cls] = res
            return res
        finally:
            visiting.discard(cls)

    return compute(class_qn, 0)


def _member_on(graph: ClassGraph, cls: str, name: str, mangled_from: Optional[str]) -> Optional[Tuple[Any, Tuple[str, str]]]:
    entry = graph.entry(cls)
    if entry is None:
        return None
    members = entry.analyzer.class_members.get(cls, {})
    if mangled_from is None:
        hit = members.get(name)
        return (entry, hit) if hit is not None else None
    mangled = mangle_name(mangled_from, name)
    if same_mangle_prefix(cls, mangled_from):
        hit = members.get(name)
        if hit is not None:
            return entry, hit
    if mangled is not None:
        hit = members.get(mangled)
        if hit is not None:
            return entry, hit
    return None


def _binds_on(graph: ClassGraph, cls: str, name: str, mangled_from: Optional[str]) -> bool:
    if mangled_from is None:
        return graph.binds(cls, name)
    mangled = mangle_name(mangled_from, name)
    if same_mangle_prefix(cls, mangled_from) and graph.binds(cls, name):
        return True
    return mangled is not None and graph.binds(cls, mangled)


def resolve_mro_member(
    collector: RequestCollector,
    class_qn: str,
    name: str,
    start_after: bool = False,
    mangled_from: Optional[str] = None,
) -> Optional[MroMember]:
    """Resolves member `name` along the C3 MRO of `class_qn`."""
    from .classgraph import class_graph

    graph = class_graph(collector)
    mro, mro_reason = c3_mro(graph, class_qn)
    search = mro[1:] if start_after else mro
    uncertain: Optional[str] = mro_reason
    for cls in search:
        found = _member_on(graph, cls, name, mangled_from)
        if found is not None:
            entry, (kind, qn) = found
            return MroMember(cls, entry.analyzer, kind, qn, entry.path, uncertain, [])
        if _binds_on(graph, cls, name, mangled_from):
            # Bound to a non-def attribute in an intermediate class: stops MRO lookup.
            return None
        if uncertain is None and cls in graph.unmodeled_base:
            uncertain = graph.unmodeled_base[cls]
    return None


def super_mro_member(
    collector: RequestCollector,
    owner_class_qn: str,
    name: str,
) -> Optional[MroMember]:
    """Resolves `super().<name>()` starting after `owner_class_qn` in C3 MRO.

    Checks all analyzed descendants of `owner_class_qn` so cooperative multiple
    inheritance (diamond MROs where a sibling class comes after `owner_class_qn`
    in a subclass's MRO) downgrades honestly to heuristic with every candidate.
    """
    from .classgraph import class_graph

    graph = class_graph(collector)
    mangled_from = owner_class_qn if mangle_name(owner_class_qn, name) is not None else None
    primary = resolve_mro_member(collector, owner_class_qn, name, start_after=True, mangled_from=mangled_from)

    extras: List[Dict[str, Any]] = []
    seen_qns: Set[str] = {primary.member_qn} if primary is not None else set()
    uncertain: Optional[str] = primary.uncertain_reason if primary is not None else None

    for desc in graph.descendants(owner_class_qn):
        desc_mro, desc_reason = c3_mro(graph, desc)
        if owner_class_qn not in desc_mro:
            continue
        idx = desc_mro.index(owner_class_qn)
        for cls in desc_mro[idx + 1:]:
            found = _member_on(graph, cls, name, mangled_from)
            if found is not None:
                entry, (kind, qn) = found
                if qn not in seen_qns:
                    seen_qns.add(qn)
                    extras.append({"kind": kind, "qualifiedName": qn, "relativePath": entry.path})
                    uncertain = uncertain or (
                        f"subclass {desc} places {cls} after {owner_class_qn} in its MRO (cooperative super())"
                    )
                break
            if _binds_on(graph, cls, name, mangled_from):
                uncertain = uncertain or f"subclass {desc} places {cls} binding '{name}' after {owner_class_qn} in its MRO"
                break
        if desc_reason is not None and uncertain is None:
            uncertain = desc_reason

    for dyn in graph.dynamic_binders(name):
        if dyn == owner_class_qn:
            continue
        if mangled_from is not None and not same_mangle_prefix(dyn, mangled_from):
            continue
        entry = graph.entry(dyn)
        member = entry.analyzer.class_members.get(dyn, {}).get(name) if entry is not None else None
        if member is not None and member[1] not in seen_qns:
            seen_qns.add(member[1])
            extras.append({"kind": member[0], "qualifiedName": member[1], "relativePath": entry.path})
        uncertain = uncertain or f"{dyn} has an unresolved base class and binds '{name}'"

    if primary is None:
        if not extras:
            return None
        first = extras[0]
        return MroMember(
            owner_class_qn,
            None,
            first["kind"],
            first["qualifiedName"],
            first["relativePath"],
            uncertain or "super() target found only via subclass MRO",
            extras[1:],
        )

    return primary._replace(uncertain_reason=uncertain, extra_candidates=extras)
