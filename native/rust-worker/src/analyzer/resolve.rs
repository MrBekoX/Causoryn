//! Path resolution over the module tree: `crate::`/`self::`/`super::`, child modules, `use`
//! aliases and glob imports. Everything is purely syntactic; a result is only "exact" when the
//! whole path is proven through the tree. Work per query is bounded by a budget.

use std::cell::Cell;
use std::collections::BTreeMap;

use super::aliases::AliasBinding;
use super::modtree::{ModId, ModuleTree};
use super::tables::{clip, NodeKey};

pub(super) type ModTypes = BTreeMap<(ModId, String), Vec<NodeKey>>;

/// What following the globs of one module produced, with the query budget it cost.
#[derive(Clone)]
pub(super) struct GlobMemo {
    pub(super) targets: Vec<ModId>,
    pub(super) blind: bool,
    pub(super) spent: u32,
}

const MAX_DEPTH: usize = 8;
/// Upper bound on lookups per top-level query (glob cycles / dense glob webs).
const QUERY_BUDGET: u32 = 1024;
/// A module with more glob imports than this is treated as "blind": scanning them all per
/// lookup would make dense `use` files quadratic.
const MAX_GLOBS_SCANNED: usize = 32;
/// Entries kept in `ModuleTree::glob_memo`; past it the walks are simply not remembered.
const MAX_GLOB_MEMO: usize = 10_000;

/// Traits of the std prelude that heritage clauses commonly name bare (no `use` needed).
const PRELUDE_TRAITS: &[&str] = &[
    "AsMut",
    "AsRef",
    "Clone",
    "Copy",
    "Default",
    "Drop",
    "DoubleEndedIterator",
    "Eq",
    "ExactSizeIterator",
    "Extend",
    "Fn",
    "FnMut",
    "FnOnce",
    "From",
    "FromIterator",
    "Into",
    "IntoIterator",
    "Iterator",
    "Ord",
    "PartialEq",
    "PartialOrd",
    "Send",
    "Sized",
    "Sync",
    "ToOwned",
    "ToString",
    "TryFrom",
    "TryInto",
    "Unpin",
];

pub(super) fn is_std_root(name: &str) -> bool {
    matches!(name, "std" | "core" | "alloc")
}

/// Bare names that name a std trait without a `use` (prelude or derive-macro namespace).
pub(super) fn is_prelude_trait(name: &str) -> bool {
    PRELUDE_TRAITS.contains(&name)
}

/// Whether a path that leaves the analysis set belongs to the standard library (a known rule) or
/// is an external crate (by exclusion).
fn is_std_path(full: &[String]) -> bool {
    full.first()
        .is_some_and(|root| is_std_root(root) || (full.len() == 1 && is_prelude_trait(root)))
}

/// Short class of an external path, for rationales.
pub(super) fn external_class(full: &[String]) -> &'static str {
    if is_std_path(full) {
        "std item"
    } else {
        "external crate"
    }
}

/// Why a path leaves the analysis set; one wording for IMPORTS and heritage `ambiguity.reason`.
pub(super) fn external_reason(full: &[String]) -> String {
    let name = clip(&full.join("::"));
    if is_std_path(full) {
        format!("'{name}' is a std/core/alloc item (known rule; std is not in the analysis set)")
    } else {
        format!("'{name}' is not defined in the workspace: external crate by exclusion (Cargo.toml unread)")
    }
}

pub(super) enum Prefix {
    /// Walked to `module`, having consumed `usize` leading segments (0 = item of the module).
    Module(ModId, usize),
    /// The path leaves the workspace; the fully alias-expanded path.
    External(Vec<String>),
    Unknown,
}

pub(super) enum TypeRes {
    Item(NodeKey),
    External(Vec<String>),
    /// A bare name that no scope, alias or glob provides.
    NotInScope,
    Unknown,
}

enum Start {
    At(ModId, usize),
    Done(Prefix),
}

pub(super) struct Scope<'a> {
    tree: &'a ModuleTree,
    types: &'a ModTypes,
    budget: Cell<u32>,
}

impl<'a> Scope<'a> {
    pub(super) fn new(tree: &'a ModuleTree, types: &'a ModTypes) -> Self {
        Scope {
            tree,
            types,
            budget: Cell::new(QUERY_BUDGET),
        }
    }

    fn spend(&self) -> bool {
        let left = self.budget.get();
        if left == 0 {
            return false;
        }
        self.budget.set(left - 1);
        true
    }

    pub(super) fn module_prefix(
        &self,
        from: &ModId,
        leading_colon: bool,
        segs: &[String],
        depth: usize,
    ) -> Prefix {
        if segs.is_empty() || depth > MAX_DEPTH || !self.spend() {
            return Prefix::Unknown;
        }
        if leading_colon {
            return Prefix::External(segs.to_vec());
        }
        let (mut cur, mut consumed) = match segs[0].as_str() {
            "crate" => {
                if from.is_orphan() {
                    return Prefix::Unknown;
                }
                (from.crate_root(), 1)
            }
            "self" => (from.clone(), 1),
            "super" => {
                let mut cur = from.clone();
                let mut count = 0;
                while count < segs.len() && segs[count] == "super" {
                    cur = match cur.parent() {
                        Some(parent) => parent,
                        None => return Prefix::Unknown,
                    };
                    count += 1;
                }
                (cur, count)
            }
            _ => match self.start_bare(from, segs, depth) {
                Start::At(module, consumed) => (module, consumed),
                Start::Done(prefix) => return prefix,
            },
        };
        while consumed < segs.len() {
            let Some(child) = self.child(&cur, &segs[consumed]) else {
                break;
            };
            cur = child;
            consumed += 1;
        }
        Prefix::Module(cur, consumed)
    }

    fn child(&self, module: &ModId, name: &str) -> Option<ModId> {
        self.tree.children.get(module)?.get(name).cloned()
    }

    /// Modules `module` glob-imports that resolve inside the workspace, and whether some glob
    /// could not be followed (or there are too many to scan), so a name that none of the
    /// followed globs provides may still come from one of them.
    ///
    /// Only the first `MAX_GLOBS_SCANNED` globs are read. The walk is a pure function of the
    /// module, the depth and the budget left (the tree does not change), so its answer and the
    /// budget it used are kept under that key and replayed for every later query that arrives
    /// in the same state; the result is the one an unshared walk would produce.
    fn glob_modules(&self, module: &ModId, depth: usize) -> (Vec<ModId>, bool) {
        let budget_before = self.budget.get();
        let key = (module.clone(), depth, budget_before);
        let memo = self.tree.glob_memo.borrow().get(&key).cloned();
        if let Some(memo) = memo {
            self.budget.set(budget_before - memo.spent);
            return (memo.targets, memo.blind);
        }
        let (globs, total) = self.tree.globs(module, MAX_GLOBS_SCANNED);
        let mut blind = total > MAX_GLOBS_SCANNED;
        let mut targets = Vec::new();
        for glob in globs {
            match self.module_prefix(module, glob.leading_colon, &glob.path, depth + 1) {
                Prefix::Module(target, count) if count == glob.path.len() => targets.push(target),
                _ => blind = true,
            }
        }
        let mut memo = self.tree.glob_memo.borrow_mut();
        if memo.len() < MAX_GLOB_MEMO {
            memo.insert(
                key,
                GlobMemo {
                    targets: targets.clone(),
                    blind,
                    spent: budget_before - self.budget.get(),
                },
            );
        }
        (targets, blind)
    }

    fn start_bare(&self, from: &ModId, segs: &[String], depth: usize) -> Start {
        let first = segs[0].as_str();
        if let Some(child) = self.child(from, first) {
            return Start::At(child, 1);
        }
        let binding = self.tree.alias_binding(from, first);
        if matches!(binding, AliasBinding::Inexact) {
            return Start::Done(Prefix::Unknown);
        }
        if let AliasBinding::Exact(entry) = binding {
            let mut full = entry.path.clone();
            full.extend_from_slice(&segs[1..]);
            return match self.module_prefix(from, entry.leading_colon, &full, depth + 1) {
                Prefix::Module(module, count) if count >= entry.path.len() => {
                    Start::At(module, 1 + count - entry.path.len())
                }
                Prefix::External(expanded) => Start::Done(Prefix::External(expanded)),
                _ => Start::Done(Prefix::Unknown),
            };
        }
        if self.tree.declares(from, first) {
            return Start::At(from.clone(), 0);
        }
        let mut hits: Vec<(ModId, usize)> = Vec::new();
        let (targets, blind_glob) = self.glob_modules(from, depth);
        for module in targets {
            if let Some(child) = self.child(&module, first) {
                hits.push((child, 1));
            } else if self.tree.declares(&module, first) {
                hits.push((module, 0));
            }
        }
        hits.sort();
        hits.dedup();
        if hits.len() == 1 {
            let (module, consumed) = hits.remove(0);
            return Start::At(module, consumed);
        }
        if !hits.is_empty() || blind_glob {
            return Start::Done(Prefix::Unknown);
        }
        Start::Done(Prefix::External(segs.to_vec()))
    }

    /// Looks `name` up as a type/trait in `module` (declared, aliased or glob-imported).
    pub(super) fn lookup_type(&self, module: &ModId, name: &str, depth: usize) -> TypeRes {
        if depth > MAX_DEPTH || !self.spend() {
            return TypeRes::Unknown;
        }
        let binding = self.tree.alias_binding(module, name);
        if let Some(list) = self.types.get(&(module.clone(), name.to_string())) {
            return if list.len() == 1 && !matches!(binding, AliasBinding::Inexact) {
                TypeRes::Item(list[0].clone())
            } else {
                TypeRes::Unknown
            };
        }
        match binding {
            AliasBinding::Exact(entry) => {
                return self.resolve_type(module, entry.leading_colon, &entry.path, depth + 1)
            }
            AliasBinding::Inexact => return TypeRes::Unknown,
            AliasBinding::None => {}
        }
        let mut hits: Vec<NodeKey> = Vec::new();
        let (targets, mut blind_glob) = self.glob_modules(module, depth);
        for target in targets {
            match self.lookup_type(&target, name, depth + 1) {
                TypeRes::Item(key) => hits.push(key),
                TypeRes::NotInScope => {}
                _ => blind_glob = true,
            }
        }
        hits.sort();
        hits.dedup();
        match (hits.len(), blind_glob) {
            (1, false) => TypeRes::Item(hits.remove(0)),
            (0, false) => TypeRes::NotInScope,
            _ => TypeRes::Unknown,
        }
    }

    pub(super) fn resolve_type(
        &self,
        from: &ModId,
        leading_colon: bool,
        segs: &[String],
        depth: usize,
    ) -> TypeRes {
        if segs.is_empty() || depth > MAX_DEPTH {
            return TypeRes::Unknown;
        }
        if segs.len() == 1 && !leading_colon {
            return self.lookup_type(from, &segs[0], depth);
        }
        match self.module_prefix(from, leading_colon, segs, depth) {
            Prefix::External(full) => TypeRes::External(full),
            Prefix::Module(module, consumed) if consumed + 1 == segs.len() => {
                match self.lookup_type(&module, &segs[consumed], depth) {
                    TypeRes::NotInScope => TypeRes::Unknown,
                    other => other,
                }
            }
            _ => TypeRes::Unknown,
        }
    }
}
