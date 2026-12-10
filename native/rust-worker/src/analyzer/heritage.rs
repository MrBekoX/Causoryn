//! IMPLEMENTS (`impl Trait for Type`: type -> trait) and INHERITS (`trait A: B`: trait ->
//! supertrait) edges. Labels follow the TS adapter convention: `verified` only on an exact
//! path proof, `heuristic` for name matches and for std / external-crate targets (known rule,
//! no semantic model), `unresolved` + explicit `UnknownExternal` otherwise. Candidate lists in
//! ambiguity blocks are capped so one popular trait name cannot multiply the response.
//!
//! The phase runs once per `Reach`: edges into the workspace first, then the heuristic ones to
//! `UnknownExternal` nodes, so a response budget drops the low-value facts first.

use serde_json::{json, Value};

use super::cfgs::{union, Gates};
use super::declarations::ItemCtx;
use super::resolve::{external_class, external_reason, is_prelude_trait, Scope, TypeRes};
use super::tables::{
    clip, insert_node, push_edge, push_evidence, raw_name, NodeKey, Reach, Tables, MAX_CANDIDATES,
};

enum Outcome {
    /// Target is in the analysis set; `bool` = proven by an exact module-tree path.
    InSet(NodeKey, bool),
    External(Vec<String>),
    /// Several same-named traits: the first candidates (sorted) and the total count.
    Ambiguous(Vec<String>, usize),
    Unresolved,
}

impl Outcome {
    fn reach(&self) -> Reach {
        match self {
            Outcome::InSet(..) => Reach::Workspace,
            _ => Reach::Outside,
        }
    }
}

/// The edge to record: its kind, the heritage owner and whether the module tree proved the owner.
pub(super) struct Site<'a> {
    pub(super) kind: &'static str,
    pub(super) owner: &'a NodeKey,
    pub(super) owner_exact: bool,
    /// Gates of the syntax that creates the fact (the `impl` item, or the trait item and its
    /// modules for a supertrait bound), module and file gates included.
    pub(super) fact_gates: Gates,
    /// Gates under which the source node exists: the implementing type's declaration for
    /// IMPLEMENTS, the trait's module for INHERITS (a gate on the trait item itself does not
    /// cap the edge to its own supertrait, but a gated supertrait still does).
    pub(super) source_gates: Gates,
}

/// One heritage edge ready to be recorded.
struct HeritageEdge {
    target: NodeKey,
    resolution: &'static str,
    evidence_kind: &'static str,
    rationale: String,
    ambiguity: Option<Value>,
}

fn classify(tables: &Tables, ctx: &ItemCtx, leading_colon: bool, segs: &[String]) -> Outcome {
    let scope = Scope::new(&tables.tree, &tables.mod_types);
    match scope.resolve_type(&ctx.modid, leading_colon, segs, 0) {
        TypeRes::Item(key) if key.kind == "Interface" => return Outcome::InSet(key, true),
        TypeRes::External(full) => return Outcome::External(full),
        TypeRes::NotInScope if segs.len() == 1 && is_prelude_trait(&segs[0]) => {
            return Outcome::External(segs.to_vec())
        }
        _ => {}
    }
    let last = segs.last().map(String::as_str).unwrap_or_default();
    match tables.traits_by_name.get(last).map(Vec::as_slice) {
        Some([only]) => Outcome::InSet(only.clone(), false),
        Some(many) if many.len() > 1 => {
            // `traits_by_name` lists are sorted and deduplicated once after the declarations.
            let mut names: Vec<String> = Vec::new();
            for key in many {
                if names.last() != Some(&key.qualified) {
                    names.push(key.qualified.clone());
                }
                if names.len() == MAX_CANDIDATES {
                    break;
                }
            }
            Outcome::Ambiguous(names, many.len())
        }
        _ => Outcome::Unresolved,
    }
}

fn unknown_external(tables: &mut Tables, name: String) -> NodeKey {
    insert_node(
        tables,
        NodeKey::virtual_("UnknownExternal", name),
        json!({}),
    )
}

fn ambiguity(candidates: &[String], reason: String) -> Option<Value> {
    Some(json!({ "candidates": candidates, "reason": reason }))
}

fn in_set_edge(
    tables: &Tables,
    site: &Site,
    (target, exact): (NodeKey, bool),
    written: &str,
) -> Option<HeritageEdge> {
    if target == *site.owner {
        return None;
    }
    let (kind, owner) = (site.kind, &site.owner.qualified);
    let target_gates = tables.item_gates.get(&target).cloned().unwrap_or_default();
    let holds_wherever_source_exists =
        union(&site.fact_gates, &target_gates).is_subset(&site.source_gates);
    if exact && site.owner_exact && holds_wherever_source_exists {
        return Some(HeritageEdge {
            rationale: format!(
                "{kind}: '{owner}' -> '{}', exact module-tree path (verified).",
                target.qualified
            ),
            target,
            resolution: "verified",
            evidence_kind: "semantic-symbol",
            ambiguity: None,
        });
    }
    let reason = if exact && site.owner_exact {
        "the fact holds only in some build configurations that do not all contain the source (cfg gate on the impl, the trait or a module); the path is exact"
            .to_string()
    } else if exact {
        "implementing type matched by name only; the trait path is exact".to_string()
    } else {
        format!("trait '{written}' matched one trait by name; the path is unproven")
    };
    Some(HeritageEdge {
        rationale: format!(
            "{kind}: '{owner}' -> '{}' (heuristic): {reason}.",
            target.qualified
        ),
        ambiguity: ambiguity(std::slice::from_ref(&target.qualified), reason),
        target,
        resolution: "heuristic",
        evidence_kind: "semantic-symbol",
    })
}

fn external_edge(tables: &mut Tables, site: &Site, full: &[String]) -> HeritageEdge {
    let name = clip(&full.join("::"));
    HeritageEdge {
        rationale: format!(
            "{}: '{}' -> '{name}' (heuristic, {}; UnknownExternal).",
            site.kind,
            site.owner.qualified,
            external_class(full)
        ),
        ambiguity: ambiguity(std::slice::from_ref(&name), external_reason(full)),
        target: unknown_external(tables, name),
        resolution: "heuristic",
        evidence_kind: "ast-span",
    }
}

fn ambiguous_edge(
    tables: &mut Tables,
    ctx: &ItemCtx,
    site: &Site,
    written: &str,
    (names, total): (Vec<String>, usize),
) -> HeritageEdge {
    let reason = format!(
        "'{written}' matches {total} traits and no path evidence selects one (first {} listed)",
        names.len()
    );
    tables.warn(format!(
        "{} unresolved: {} '{}' -> '{written}' (ambiguous, UnknownExternal node created)",
        site.kind, ctx.rel_path, site.owner.qualified
    ));
    HeritageEdge {
        rationale: format!(
            "{}: '{}' -> '{written}' matches {total} traits; none chosen (unresolved).",
            site.kind, site.owner.qualified
        ),
        ambiguity: ambiguity(&names, reason),
        target: unknown_external(tables, written.to_string()),
        resolution: "unresolved",
        evidence_kind: "ast-span",
    }
}

fn unresolved_edge(tables: &mut Tables, ctx: &ItemCtx, site: &Site, written: &str) -> HeritageEdge {
    tables.warn(format!(
        "{} unresolved: {} '{}' -> '{written}' (unresolved, UnknownExternal node created)",
        site.kind, ctx.rel_path, site.owner.qualified
    ));
    HeritageEdge {
        rationale: format!(
            "{}: '{written}' of '{}' is not resolved (unresolved; UnknownExternal).",
            site.kind, site.owner.qualified
        ),
        ambiguity: None,
        target: unknown_external(tables, written.to_string()),
        resolution: "unresolved",
        evidence_kind: "ast-span",
    }
}

/// Emits the edge from `site.owner` to the trait named by `path`, when its target belongs to
/// `reach` (the phase runs once per reach, workspace targets first).
pub(super) fn emit_heritage(
    tables: &mut Tables,
    ctx: &ItemCtx,
    reach: Reach,
    site: &Site,
    path: &syn::Path,
    lines: (usize, usize),
) {
    let segs: Vec<String> = path
        .segments
        .iter()
        .map(|segment| raw_name(&segment.ident))
        .collect();
    if segs.is_empty() {
        return;
    }
    let outcome = classify(tables, ctx, path.leading_colon.is_some(), &segs);
    if outcome.reach() != reach || !tables.reserve_fact() {
        return;
    }
    let written = clip(&segs.join("::"));
    let edge = match outcome {
        Outcome::InSet(target, exact) => in_set_edge(tables, site, (target, exact), &written),
        Outcome::External(full) => Some(external_edge(tables, site, &full)),
        Outcome::Ambiguous(names, total) => {
            Some(ambiguous_edge(tables, ctx, site, &written, (names, total)))
        }
        Outcome::Unresolved => Some(unresolved_edge(tables, ctx, site, &written)),
    };
    let Some(edge) = edge else {
        return;
    };
    let evidence = push_evidence(
        tables,
        edge.evidence_kind,
        ctx.rel_path,
        lines.0,
        lines.1,
        ctx.source_hash,
        edge.rationale,
    );
    push_edge(
        tables,
        site.kind,
        site.owner.clone(),
        edge.target,
        edge.resolution,
        evidence,
        edge.ambiguity,
    );
}
