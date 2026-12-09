//! `use` tree flattening (one entry per imported name or glob), bounded in leaves, path depth
//! and group nesting so a hostile `use` item cannot multiply memory or output.

use syn::UseTree;

use super::tables::raw_name;

/// Bound on leaves per `use` item (adversarial brace nesting must not explode).
pub(super) const MAX_LEAVES_PER_USE: usize = 4096;
/// Leaves whose path is longer than this (segments) are dropped.
const MAX_PATH_SEGMENTS: usize = 64;
/// Brace groups nested deeper than this are not walked.
const MAX_GROUP_DEPTH: usize = 64;

#[derive(Clone, Debug)]
pub(super) struct UseEntry {
    /// Name bound in the module; `None` for a glob (`use a::*`) or an `as _` import.
    pub(super) alias: Option<String>,
    pub(super) glob: bool,
    /// Path as written (without the glob star).
    pub(super) path: Vec<String>,
    pub(super) leading_colon: bool,
    pub(super) file: String,
    pub(super) lines: (usize, usize),
    /// Gates of the `use` item and of the modules around it.
    pub(super) gates: super::cfgs::Gates,
}

struct Flat<'a> {
    leading_colon: bool,
    file: &'a str,
    lines: (usize, usize),
    limit: usize,
    /// Set when a leaf or group was dropped by a bound.
    truncated: bool,
}

/// Flattens one `use` tree into at most `limit` entries; `false` when something was dropped.
pub(super) fn flatten_use(
    tree: &UseTree,
    leading_colon: bool,
    file: &str,
    lines: (usize, usize),
    limit: usize,
    out: &mut Vec<UseEntry>,
) -> bool {
    let mut flat = Flat {
        leading_colon,
        file,
        lines,
        limit,
        truncated: false,
    };
    walk(tree, &mut Vec::new(), &mut flat, out, 0);
    !flat.truncated
}

fn push(
    out: &mut Vec<UseEntry>,
    flat: &mut Flat,
    path: &[String],
    alias: Option<String>,
    glob: bool,
) {
    if out.len() >= flat.limit || path.len() > MAX_PATH_SEGMENTS {
        flat.truncated = true;
        return;
    }
    out.push(UseEntry {
        alias,
        glob,
        path: path.to_vec(),
        leading_colon: flat.leading_colon,
        file: flat.file.to_string(),
        lines: flat.lines,
        gates: super::cfgs::Gates::new(),
    });
}

fn walk(
    tree: &UseTree,
    prefix: &mut Vec<String>,
    flat: &mut Flat,
    out: &mut Vec<UseEntry>,
    depth: usize,
) {
    if depth > MAX_GROUP_DEPTH + MAX_PATH_SEGMENTS || out.len() >= flat.limit {
        flat.truncated = true;
        return;
    }
    match tree {
        UseTree::Path(p) => {
            prefix.push(raw_name(&p.ident));
            walk(&p.tree, prefix, flat, out, depth + 1);
            prefix.pop();
        }
        UseTree::Name(n) => {
            let name = raw_name(&n.ident);
            if name == "self" {
                if let Some(last) = prefix.last().cloned() {
                    push(out, flat, prefix, Some(last), false);
                }
            } else {
                prefix.push(name.clone());
                push(out, flat, prefix, Some(name), false);
                prefix.pop();
            }
        }
        UseTree::Rename(r) => {
            let name = raw_name(&r.ident);
            let alias = raw_name(&r.rename);
            let alias = if alias == "_" { None } else { Some(alias) };
            if name == "self" {
                push(out, flat, prefix, alias, false);
            } else {
                prefix.push(name);
                push(out, flat, prefix, alias, false);
                prefix.pop();
            }
        }
        UseTree::Glob(_) => push(out, flat, prefix, None, true),
        UseTree::Group(g) => {
            for item in &g.items {
                if out.len() >= flat.limit {
                    flat.truncated = true;
                    break;
                }
                walk(item, prefix, flat, out, depth + 1);
            }
        }
    }
}
