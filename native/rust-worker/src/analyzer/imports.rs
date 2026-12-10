//! IMPORTS edges (File -> File) from `mod x;` declarations and `use` paths, following the TS
//! adapter convention: `verified` when the module tree proves the target file, `heuristic`
//! when only the module is proven (the imported item is not declared there) or the target is
//! std / an external crate (explicit `UnknownExternal`, named by crate), `unresolved` otherwise.
//!
//! Output is bounded: declarations that map to the same (file, target, resolution) share one
//! edge with a single rationale and at most `MAX_EVIDENCE_PER_EDGE` evidence spans.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use super::cfgs::union;
use super::modtree::{ModId, ModTarget, ModuleTree};
use super::resolve::{external_class, external_reason, Prefix, Scope};
use super::tables::{clip, insert_node, join_q, push_edge, push_evidence, NodeKey, Reach, Tables};
use super::uses::UseEntry;

/// Evidence spans kept per IMPORTS edge (the rationale states the total).
const MAX_EVIDENCE_PER_EDGE: usize = 8;

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Target {
    File(String),
    External(String),
}

struct Spec {
    file: String,
    lines: (usize, usize),
    target: Target,
    resolution: &'static str,
    rationale: String,
    ambiguity: Option<Value>,
    warn: Option<String>,
}

/// Why a gated declaration is never `verified`: the graph is a view of the code in every build
/// configuration, and the declaration holds only in some of them.
const GATED_REASON: &str = "the declaration exists only in some build configurations (cfg gate on the item, its module or its file)";

fn gated_ambiguity(target: &str) -> Value {
    json!({ "candidates": [clip(target)], "reason": GATED_REASON })
}

fn external_spec(file: &str, lines: (usize, usize), full: &[String], written: &str) -> Spec {
    let name = full[0].clone();
    let root = &full[..1];
    Spec {
        file: file.to_string(),
        lines,
        rationale: format!(
            "IMPORTS: 'use {written}' leaves the set (heuristic, {}; UnknownExternal).",
            external_class(root)
        ),
        ambiguity: Some(json!({ "candidates": [clip(&name)], "reason": external_reason(root) })),
        target: Target::External(clip(&name)),
        resolution: "heuristic",
        warn: None,
    }
}

fn unresolved_spec(file: &str, lines: (usize, usize), written: &str, why: &str) -> Spec {
    Spec {
        file: file.to_string(),
        lines,
        rationale: format!("IMPORTS: '{written}' is not resolved ({why}); UnknownExternal."),
        ambiguity: None,
        target: Target::External(written.to_string()),
        resolution: "unresolved",
        warn: Some(format!(
            "IMPORTS unresolved: {file} -> '{written}' (unresolved, UnknownExternal node created)"
        )),
    }
}

fn mod_specs(tree: &ModuleTree) -> Vec<Spec> {
    let mut specs = Vec::new();
    for decl in &tree.mod_decls {
        match &decl.target {
            ModTarget::Found(target) if *target == decl.file => {}
            ModTarget::Found(target) => {
                // Capped when the declaration or the loaded file exists in a configuration its
                // own file does not (`cfgs.rs`): gates of the `mod` item, of its modules and of
                // the loaded file, against the gates of the declaring file.
                let gated = !union(&decl.gates, tree.file_gates(target))
                    .is_subset(tree.file_gates(&decl.file));
                specs.push(Spec {
                    file: decl.file.clone(),
                    lines: decl.line,
                    rationale: if gated {
                        format!(
                            "IMPORTS: 'mod {}' loads {target} (heuristic: {GATED_REASON}).",
                            clip(&decl.name)
                        )
                    } else {
                        format!(
                            "IMPORTS: 'mod {}' loads {target} (verified; module file lookup).",
                            clip(&decl.name)
                        )
                    },
                    ambiguity: gated.then(|| gated_ambiguity(target)),
                    target: Target::File(target.clone()),
                    resolution: if gated { "heuristic" } else { "verified" },
                    warn: None,
                });
            }
            ModTarget::Missing => {
                let name = clip(&join_q(&decl.sym_module, &decl.name));
                specs.push(unresolved_spec(
                    &decl.file,
                    decl.line,
                    &name,
                    "no module file in the set",
                ));
            }
            ModTarget::Skipped => {}
        }
    }
    specs
}

/// IMPORTS spec for a `use` path that walked into the workspace module `module`; `None` when the
/// import only points back at its own file.
fn module_use_spec(
    tree: &ModuleTree,
    entry: &UseEntry,
    (module, consumed): (&ModId, usize),
    written: &str,
) -> Option<Spec> {
    let Some(target) = tree.mod_file.get(module) else {
        return Some(unresolved_spec(
            &entry.file,
            entry.lines,
            written,
            "module has no file",
        ));
    };
    let remaining = entry.path.len() - consumed;
    let exact = remaining == 0 || tree.declares(module, &entry.path[consumed]);
    if !exact && remaining != 1 {
        return Some(unresolved_spec(
            &entry.file,
            entry.lines,
            written,
            "the path leaves the module tree early",
        ));
    }
    if *target == entry.file {
        return None;
    }
    let gated = !union(&entry.gates, tree.gates_of(module)).is_subset(tree.file_gates(&entry.file));
    let (resolution, ambiguity, how) = if exact && gated {
        (
            "heuristic",
            Some(gated_ambiguity(target)),
            "cfg-gated `use`".to_string(),
        )
    } else if exact {
        ("verified", None, "module tree".to_string())
    } else {
        let item = clip(&entry.path[consumed]);
        let reason = format!(
            "'{item}' is not declared in {target}; it may be re-exported or macro-generated"
        );
        (
            "heuristic",
            Some(json!({ "candidates": [target.clone()], "reason": reason })),
            format!("'{item}' not declared there"),
        )
    };
    Some(Spec {
        file: entry.file.clone(),
        lines: entry.lines,
        // The target file is the edge's `to`; only the basis is stated here.
        rationale: format!("IMPORTS: 'use {written}' ({resolution}: {how})."),
        ambiguity,
        target: Target::File(target.clone()),
        resolution,
        warn: None,
    })
}

fn use_specs(tables: &Tables) -> Vec<Spec> {
    let tree = &tables.tree;
    let mut specs = Vec::new();
    for (modid, entries) in &tree.uses {
        for entry in entries {
            let written = clip(&entry.path.join("::"));
            let scope = Scope::new(tree, &tables.mod_types);
            let spec = match scope.module_prefix(modid, entry.leading_colon, &entry.path, 0) {
                Prefix::External(full) => {
                    Some(external_spec(&entry.file, entry.lines, &full, &written))
                }
                Prefix::Module(module, consumed) => {
                    module_use_spec(tree, entry, (&module, consumed), &written)
                }
                Prefix::Unknown => Some(unresolved_spec(
                    &entry.file,
                    entry.lines,
                    &written,
                    "path not followable: orphan file, glob, alias or super past the root",
                )),
            };
            specs.extend(spec);
        }
    }
    specs
}

/// Declarations that share one edge: (file, target, resolution).
struct Group {
    first: Spec,
    count: usize,
    /// The smallest spans seen (at most `MAX_EVIDENCE_PER_EDGE`).
    spans: BTreeSet<(usize, usize)>,
}

fn group_specs(specs: Vec<Spec>) -> Vec<Group> {
    let mut groups: BTreeMap<(String, Target, &'static str), Group> = BTreeMap::new();
    for spec in specs {
        let key = (spec.file.clone(), spec.target.clone(), spec.resolution);
        let lines = spec.lines;
        let group = groups.entry(key).or_insert_with(|| Group {
            first: spec,
            count: 0,
            spans: BTreeSet::new(),
        });
        group.count += 1;
        group.spans.insert(lines);
        if group.spans.len() > MAX_EVIDENCE_PER_EDGE {
            group.spans.pop_last();
        }
    }
    groups.into_values().collect()
}

/// The IMPORTS edges to emit, split by where they point (workspace files first, then the
/// heuristic and unresolved ones to `UnknownExternal` nodes).
pub(super) struct ImportPlan {
    workspace: Vec<Group>,
    outside: Vec<Group>,
}

pub(super) fn plan_imports(tables: &Tables) -> ImportPlan {
    let mut specs = mod_specs(&tables.tree);
    specs.extend(use_specs(tables));
    let (workspace, outside) = group_specs(specs)
        .into_iter()
        .partition(|group| matches!(group.first.target, Target::File(_)));
    ImportPlan { workspace, outside }
}

impl ImportPlan {
    /// Emits the planned edges of one `Reach` (each reach once; the groups are consumed).
    pub(super) fn emit(&mut self, tables: &mut Tables, reach: Reach) {
        let groups = match reach {
            Reach::Workspace => std::mem::take(&mut self.workspace),
            Reach::Outside => std::mem::take(&mut self.outside),
        };
        for group in groups {
            emit_group(tables, group);
        }
    }
}

fn emit_group(tables: &mut Tables, group: Group) {
    let Some(hash) = tables.hashes.get(&group.first.file).cloned() else {
        return;
    };
    if !tables.reserve_fact() {
        return;
    }
    let Group {
        first,
        count,
        spans,
    } = group;
    let from = NodeKey::with_path("File", first.file.clone(), &first.file);
    let to = match &first.target {
        Target::File(path) => NodeKey::with_path("File", path.clone(), path),
        Target::External(name) => insert_node(
            tables,
            NodeKey::virtual_("UnknownExternal", name.clone()),
            json!({}),
        ),
    };
    if let Some(message) = first.warn {
        tables.warn(message);
    }
    let rationale = if count > 1 {
        format!(
            "{} {count} declarations; first {} spans listed.",
            first.rationale,
            spans.len()
        )
    } else {
        first.rationale
    };
    for (start, end) in spans {
        let evidence = push_evidence(
            tables,
            "ast-span",
            &first.file,
            start,
            end,
            &hash,
            rationale.clone(),
        );
        push_edge(
            tables,
            "IMPORTS",
            from.clone(),
            to.clone(),
            first.resolution,
            evidence,
            first.ambiguity.clone(),
        );
    }
}
