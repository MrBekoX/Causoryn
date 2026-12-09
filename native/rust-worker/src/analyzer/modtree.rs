//! Module tree: crate roots, `mod x;` file lookup (Rust Reference "Modules"), confined
//! `#[path]` handling, per-module `use` entries and declared item names.
//!
//! The worker only receives `.rs` files (no `Cargo.toml`), so crate roots are found by Cargo's
//! layout conventions. Files that no root reaches are "orphans": they get a pseudo root and
//! nothing that needs the real crate root (`crate::`) is ever claimed `verified` for them.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use syn::spanned::Spanned;
use syn::Item;

use super::cfgs::{gate_set, union, Gates};
pub(super) use super::modpaths::dir_of;
use super::modpaths::{
    children_dir, is_crate_root, is_fallback_root, join_path, normalize, path_attr,
};
use super::resolve::GlobMemo;
use super::tables::{clip, join_q, module_path_of, raw_name, FileEntry};
use super::uses::{flatten_use, UseEntry, MAX_LEAVES_PER_USE};

/// Maximum nesting depth of inline `mod x { .. }` blocks walked per file (hostile nesting must
/// not make any pass quadratic or overflow the stack); shared by every pass.
pub(super) const MAX_INLINE_DEPTH: usize = 128;

/// `use` leaves kept per file; the rest is dropped with one warning.
const MAX_USES_PER_FILE: usize = 10_000;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct ModId {
    /// Crate root file path; `?<path>` for the pseudo root of an orphan tree.
    pub(super) root: String,
    pub(super) segs: Vec<String>,
}

impl ModId {
    pub(super) fn is_orphan(&self) -> bool {
        self.root.starts_with('?')
    }

    /// Whether `cargo test` runs the `#[test]` fns of this crate: not an orphan tree (a file
    /// no `mod` declaration and no target layout reaches is not compiled) and not an
    /// `examples/` or `benches/` target (Cargo builds examples, and only runs benches with
    /// `--benches`; both have `test = false` by default).
    pub(super) fn runs_tests(&self) -> bool {
        if self.is_orphan() {
            return false;
        }
        let segs: Vec<&str> = self.root.split('/').collect();
        let n = segs.len();
        let outside_src = !segs[..n - 1].contains(&"src");
        let dir_is = |back: usize| n > back && matches!(segs[n - 1 - back], "examples" | "benches");
        let direct = n >= 2 && outside_src && dir_is(1);
        let nested = segs[n - 1] == "main.rs" && n >= 3 && outside_src && dir_is(2);
        !(direct || nested)
    }

    pub(super) fn child(&self, name: &str) -> ModId {
        let mut segs = self.segs.clone();
        segs.push(name.to_string());
        ModId {
            root: self.root.clone(),
            segs,
        }
    }

    pub(super) fn parent(&self) -> Option<ModId> {
        if self.segs.is_empty() {
            return None;
        }
        Some(ModId {
            root: self.root.clone(),
            segs: self.segs[..self.segs.len() - 1].to_vec(),
        })
    }

    pub(super) fn crate_root(&self) -> ModId {
        ModId {
            root: self.root.clone(),
            segs: Vec::new(),
        }
    }
}

pub(super) enum ModTarget {
    Found(String),
    Missing,
    /// Skipped on purpose (unsafe `#[path]`, both `x.rs` and `x/mod.rs`): already reported.
    Skipped,
}

/// One `mod x;` declaration (out-of-line modules only), the source of an IMPORTS edge.
pub(super) struct ModDecl {
    pub(super) file: String,
    pub(super) sym_module: String,
    pub(super) name: String,
    pub(super) target: ModTarget,
    pub(super) line: (usize, usize),
    /// The gates of the declaration: its own `#[cfg]`s and those of every module above it
    /// and of its file (`cfgs.rs`).
    pub(super) gates: Gates,
}

#[derive(Default)]
pub(super) struct ModuleTree {
    /// `(module, depth, query budget left)` -> followed globs of the module (see
    /// `Scope::glob_modules`); filled while resolving, never read by anything else.
    pub(super) glob_memo: std::cell::RefCell<BTreeMap<(ModId, usize, u32), GlobMemo>>,
    pub(super) mod_file: BTreeMap<ModId, String>,
    pub(super) children: BTreeMap<ModId, BTreeMap<String, ModId>>,
    pub(super) uses: BTreeMap<ModId, Vec<UseEntry>>,
    /// Module -> alias name -> index into `uses` (first binding wins); built once.
    pub(super) alias_index: BTreeMap<ModId, BTreeMap<String, usize>>,
    /// Module -> indices of glob entries in `uses`; built once.
    pub(super) glob_index: BTreeMap<ModId, Vec<usize>>,
    pub(super) names: BTreeMap<ModId, BTreeSet<String>>,
    /// File path -> owning module (first discovery wins; sorted input keeps it deterministic).
    pub(super) file_mod: BTreeMap<String, ModId>,
    pub(super) mod_decls: Vec<ModDecl>,
    /// Modules that exist only in some build configurations (a gated `mod`, a gated ancestor,
    /// or a file with an inner `#![cfg(..)]`) with the gates of the module and of every
    /// module above it.
    pub(super) gates: BTreeMap<ModId, Gates>,
    pub(super) warnings: Vec<String>,
    pub(super) ambiguous: Vec<(String, String, usize)>,
}

struct Job {
    index: usize,
    id: ModId,
    mod_rs: bool,
    gates: Gates,
}

struct Walker<'a> {
    files: &'a [FileEntry],
    trees: &'a [Option<syn::File>],
    index: BTreeMap<&'a str, usize>,
    tree: ModuleTree,
    visited: BTreeSet<usize>,
    queue: VecDeque<Job>,
    /// `use` leaves recorded for the file being walked (reset per file).
    file_uses: usize,
    /// The `RUST_USE_LIMIT` warning is raised once per file.
    use_warned: bool,
}

/// Builds the module tree from the parsed files (`trees[i]` belongs to `files[i]`).
pub(super) fn build(files: &[FileEntry], trees: &[Option<syn::File>]) -> ModuleTree {
    let index = files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.path.as_str(), i))
        .collect();
    let mut walker = Walker {
        files,
        trees,
        index,
        tree: ModuleTree::default(),
        visited: BTreeSet::new(),
        queue: VecDeque::new(),
        file_uses: 0,
        use_warned: false,
    };
    for (i, file) in files.iter().enumerate() {
        if is_crate_root(&file.path) {
            walker.start(i, file.path.clone(), true);
        }
    }
    for (i, file) in files.iter().enumerate() {
        if is_fallback_root(&file.path) && !walker.visited.contains(&i) {
            walker.start(i, file.path.clone(), true);
        }
    }
    for (i, file) in files.iter().enumerate() {
        if !walker.visited.contains(&i) {
            let mod_rs = file.path.ends_with("/mod.rs") || file.path == "mod.rs";
            walker.start(i, format!("?{}", file.path), mod_rs);
        }
    }
    walker.tree.index_uses();
    walker.tree
}

impl ModuleTree {
    /// Indexes `use` entries so alias lookups do not scan every entry of a module.
    fn index_uses(&mut self) {
        for (module, entries) in &self.uses {
            let aliases = self.alias_index.entry(module.clone()).or_default();
            let globs = self.glob_index.entry(module.clone()).or_default();
            for (index, entry) in entries.iter().enumerate() {
                if entry.glob {
                    globs.push(index);
                } else if let Some(alias) = &entry.alias {
                    if !entry.path.is_empty() {
                        aliases.entry(alias.clone()).or_insert(index);
                    }
                }
            }
        }
    }

    /// Whether `module` declares an item (or inline/file module) called `name`.
    pub(super) fn declares(&self, module: &ModId, name: &str) -> bool {
        self.names
            .get(module)
            .is_some_and(|names| names.contains(name))
    }

    /// Whether `module` exists only in some build configurations.
    /// The gates of a module and of everything above it (empty for an ungated module).
    pub(super) fn gates_of(&self, module: &ModId) -> &Gates {
        static EMPTY: Gates = Gates::new();
        self.gates.get(module).unwrap_or(&EMPTY)
    }

    /// The gates of the module that owns `file` (empty when the file has no module).
    pub(super) fn file_gates(&self, file: &str) -> &Gates {
        static EMPTY: Gates = Gates::new();
        self.file_mod
            .get(file)
            .map_or(&EMPTY, |module| self.gates_of(module))
    }

    pub(super) fn is_gated(&self, module: &ModId) -> bool {
        self.gates.contains_key(module)
    }

    pub(super) fn alias(&self, module: &ModId, name: &str) -> Option<&UseEntry> {
        let index = *self.alias_index.get(module)?.get(name)?;
        self.uses.get(module)?.get(index)
    }

    /// The first `limit` glob imports of `module` (in source order) and how many it has in all.
    /// Only the returned entries are visited, so a module with thousands of globs costs `limit`
    /// per call, not its glob count.
    pub(super) fn globs(&self, module: &ModId, limit: usize) -> (Vec<&UseEntry>, usize) {
        let (Some(indices), Some(entries)) = (self.glob_index.get(module), self.uses.get(module))
        else {
            return (Vec::new(), 0);
        };
        let first = indices.iter().take(limit).map(|&i| &entries[i]).collect();
        (first, indices.len())
    }
}

impl<'a> Walker<'a> {
    fn start(&mut self, index: usize, root: String, mod_rs: bool) {
        if !self.visited.insert(index) {
            return;
        }
        let id = ModId {
            root,
            segs: Vec::new(),
        };
        let path = self.files[index].path.clone();
        self.tree.file_mod.insert(path.clone(), id.clone());
        self.tree.mod_file.insert(id.clone(), path);
        self.queue.push_back(Job {
            index,
            id,
            mod_rs,
            gates: Gates::new(),
        });
        while let Some(job) = self.queue.pop_front() {
            self.walk_job(job);
        }
    }

    fn walk_job(&mut self, job: Job) {
        let (files, trees) = (self.files, self.trees);
        let Some(tree) = &trees[job.index] else {
            return;
        };
        let file = files[job.index].path.clone();
        let ctx = Ctx {
            file: &file,
            file_dir: dir_of(&file).to_string(),
            root_dir: root_dir_of(&job.id, &file, &self.tree),
            sym_module: module_path_of(&file),
            gates: union(&job.gates, &gate_set(&tree.attrs)),
        };
        if !ctx.gates.is_empty() {
            self.tree.gates.insert(job.id.clone(), ctx.gates.clone());
        }
        let base = children_dir(&file, job.mod_rs);
        self.file_uses = 0;
        self.use_warned = false;
        self.walk_items(&ctx, &tree.items, &job.id, &base, false, 0);
    }

    fn walk_items(
        &mut self,
        ctx: &Ctx,
        items: &[Item],
        id: &ModId,
        base: &str,
        in_inline: bool,
        depth: usize,
    ) {
        for item in items {
            match item {
                Item::Use(item_use) => {
                    let room = MAX_USES_PER_FILE.saturating_sub(self.file_uses);
                    let limit = room.min(MAX_LEAVES_PER_USE);
                    let mut leaves = Vec::new();
                    let complete = limit > 0
                        && flatten_use(
                            &item_use.tree,
                            item_use.leading_colon.is_some(),
                            ctx.file,
                            (
                                item_use.span().start().line.max(1),
                                item_use.span().end().line,
                            ),
                            limit,
                            &mut leaves,
                        );
                    if !complete && !self.use_warned {
                        self.use_warned = true;
                        self.tree.warnings.push(format!(
                            "RUST_USE_LIMIT: {}:{} a `use` item exceeds the leaf/depth limits (at most {MAX_LEAVES_PER_USE} leaves per item, {MAX_USES_PER_FILE} per file); the remaining leaves were not recorded",
                            ctx.file,
                            item_use.span().start().line.max(1)
                        ));
                    }
                    let gates = union(&ctx.gates, &gate_set(&item_use.attrs));
                    if !gates.is_empty() {
                        for leaf in &mut leaves {
                            leaf.gates = gates.clone();
                        }
                    }
                    self.file_uses += leaves.len();
                    self.tree.uses.entry(id.clone()).or_default().extend(leaves);
                }
                Item::Mod(item_mod) => self.walk_mod(ctx, item_mod, id, base, in_inline, depth),
                other => {
                    if let Some(name) = declared_name(other) {
                        self.tree.names.entry(id.clone()).or_default().insert(name);
                    }
                }
            }
        }
    }

    fn walk_mod(
        &mut self,
        ctx: &Ctx,
        item_mod: &syn::ItemMod,
        id: &ModId,
        base: &str,
        in_inline: bool,
        depth: usize,
    ) {
        let name = raw_name(&item_mod.ident);
        self.tree
            .names
            .entry(id.clone())
            .or_default()
            .insert(name.clone());
        let attr = path_attr(&item_mod.attrs);
        let mod_gates = union(&ctx.gates, &gate_set(&item_mod.attrs));
        // The span of an inline module covers its whole body (cost proportional to its size),
        // so it is only computed where a line is actually needed.
        let line_of = || {
            let span = item_mod.span();
            (span.start().line.max(1), span.end().line)
        };
        if let Some((_, items)) = &item_mod.content {
            if depth >= MAX_INLINE_DEPTH {
                if depth == MAX_INLINE_DEPTH {
                    self.tree.warnings.push(format!(
                        "RUST_INLINE_MOD_DEPTH: {}:{} inline `mod` blocks nest deeper than {MAX_INLINE_DEPTH}; the deeper items were not analyzed",
                        ctx.file,
                        line_of().0
                    ));
                }
                return;
            }
            let sym_module = join_q(&ctx.sym_module, &name);
            let child = id.child(&name);
            if !mod_gates.is_empty() {
                self.tree.gates.insert(child.clone(), mod_gates.clone());
            }
            self.tree
                .children
                .entry(id.clone())
                .or_default()
                .insert(name.clone(), child.clone());
            self.tree
                .mod_file
                .insert(child.clone(), ctx.file.to_string());
            let new_base = match attr {
                Some(p) => {
                    let anchor = if in_inline {
                        base
                    } else {
                        ctx.file_dir.as_str()
                    };
                    match self.confined(ctx, anchor, &p, &name, line_of()) {
                        Some(dir) => dir,
                        None => return,
                    }
                }
                None => join_path(base, &name),
            };
            let inner = Ctx {
                file: ctx.file,
                file_dir: ctx.file_dir.clone(),
                root_dir: ctx.root_dir.clone(),
                sym_module,
                gates: mod_gates,
            };
            self.walk_items(&inner, items, &child, &new_base, true, depth + 1);
            return;
        }
        let line = line_of();
        let (target, via_path) = self.locate(ctx, base, in_inline, &name, attr, line);
        if let ModTarget::Found(file) = &target {
            let idx = self.index[file.as_str()];
            let child = match self.tree.file_mod.get(file) {
                Some(existing) => existing.clone(),
                None => id.child(&name),
            };
            self.tree
                .children
                .entry(id.clone())
                .or_default()
                .insert(name.clone(), child.clone());
            if self.visited.insert(idx) {
                self.tree.file_mod.insert(file.clone(), child.clone());
                self.tree.mod_file.insert(child.clone(), file.clone());
                self.queue.push_back(Job {
                    index: idx,
                    id: child,
                    mod_rs: via_path || file.ends_with("/mod.rs"),
                    gates: mod_gates.clone(),
                });
            }
        }
        self.tree.mod_decls.push(ModDecl {
            file: ctx.file.to_string(),
            sym_module: ctx.sym_module.clone(),
            name,
            target,
            line,
            gates: mod_gates,
        });
    }

    /// Resolves the file of `mod name;`; the bool tells whether `#[path]` chose it.
    fn locate(
        &mut self,
        ctx: &Ctx,
        base: &str,
        in_inline: bool,
        name: &str,
        attr: Option<String>,
        line: (usize, usize),
    ) -> (ModTarget, bool) {
        if let Some(p) = attr {
            let anchor = if in_inline {
                base
            } else {
                ctx.file_dir.as_str()
            };
            let Some(path) = self.confined(ctx, anchor, &p, name, line) else {
                return (ModTarget::Skipped, true);
            };
            return if self.index.contains_key(path.as_str()) {
                (ModTarget::Found(path), true)
            } else {
                (ModTarget::Missing, true)
            };
        }
        let flat = join_path(base, &format!("{name}.rs"));
        let nested = join_path(base, &format!("{name}/mod.rs"));
        match (
            self.index.contains_key(flat.as_str()),
            self.index.contains_key(nested.as_str()),
        ) {
            (true, true) => {
                self.tree
                    .ambiguous
                    .push((ctx.file.to_string(), name.to_string(), line.0));
                (ModTarget::Skipped, false)
            }
            (true, false) => (ModTarget::Found(flat), false),
            (false, true) => (ModTarget::Found(nested), false),
            (false, false) => (ModTarget::Missing, false),
        }
    }

    /// Joins and normalises a `#[path]` value; it must stay inside the crate root directory.
    fn confined(
        &mut self,
        ctx: &Ctx,
        anchor: &str,
        value: &str,
        name: &str,
        line: (usize, usize),
    ) -> Option<String> {
        let joined = normalize(&join_path(anchor, value));
        let inside =
            |path: &str| ctx.root_dir.is_empty() || path.starts_with(&format!("{}/", ctx.root_dir));
        match joined {
            Some(path) if !value.starts_with('/') && inside(&path) => Some(path),
            _ => {
                self.tree.warnings.push(format!(
                    "RUST_PATH_ATTR_SKIPPED: {}:{} #[path = \"{}\"] on 'mod {}' is absolute, malformed or leaves the crate root directory; the module file was not followed",
                    ctx.file,
                    line.0,
                    clip(&value.escape_default().to_string()),
                    clip(name)
                ));
                None
            }
        }
    }
}

struct Ctx<'c> {
    file: &'c str,
    file_dir: String,
    root_dir: String,
    sym_module: String,
    /// The gates of the module being walked (its own and those of every module above it).
    gates: Gates,
}

/// Directory of the crate root file that owns `id` (confinement boundary of `#[path]`).
fn root_dir_of(id: &ModId, file: &str, tree: &ModuleTree) -> String {
    let root = id.root.strip_prefix('?').unwrap_or(&id.root);
    match tree.mod_file.get(&id.crate_root()) {
        Some(root_file) => dir_of(root_file).to_string(),
        None => dir_of(if root.is_empty() { file } else { root }).to_string(),
    }
}

fn declared_name(item: &Item) -> Option<String> {
    let ident = match item {
        Item::Fn(i) => &i.sig.ident,
        Item::Struct(i) => &i.ident,
        Item::Enum(i) => &i.ident,
        Item::Union(i) => &i.ident,
        Item::Trait(i) => &i.ident,
        Item::TraitAlias(i) => &i.ident,
        Item::Const(i) => &i.ident,
        Item::Static(i) => &i.ident,
        Item::Type(i) => &i.ident,
        Item::Macro(i) => i.ident.as_ref()?,
        _ => return None,
    };
    Some(raw_name(ident))
}
