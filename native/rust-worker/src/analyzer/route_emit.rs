//! Route emission: resolves the registered handlers through the module tree, joins the prefixes
//! by the framework's rule and records the `ROUTES_TO` edges (see `routes.rs`).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::json;

use super::modtree::ModId;
use super::resolve::{Prefix, Scope};
use super::route_scan::{scan_items, ConfigUse, Container, Regs, Root, Seg};
use super::routes::{RouteAttr, RouteDecl, RouteOwner};
use super::tables::{
    clip, insert_node, module_path_of, push_edge, push_evidence, FileEntry, NodeKey, Tables,
};

/// Routes of one handler are bounded so a config function applied everywhere cannot multiply
/// the output.
const MAX_ROUTES_PER_HANDLER: usize = 64;

/// How deep `configure` functions are followed (a function applied by a function ...).
const MAX_CONFIG_DEPTH: usize = 8;

/* ------------------------------------------------------------------------------------------ */
/* Resolution and emission                                                                    */
/* ------------------------------------------------------------------------------------------ */

/// The free fn a path names, proven through the module tree (`None` when it is not provable).
fn resolve_fn(
    tables: &Tables,
    scope: &Scope,
    from: &ModId,
    leading_colon: bool,
    segs: &[String],
    depth: usize,
) -> Option<NodeKey> {
    let name = segs.last()?;
    if depth > 4 {
        return None;
    }
    if segs.len() == 1 && !leading_colon {
        if let Some(list) = tables.mod_fns.get(&(from.clone(), name.clone())) {
            return match list.as_slice() {
                [only] => Some(only.clone()),
                _ => None,
            };
        }
        let entry = tables.tree.alias(from, name)?;
        return resolve_fn(
            tables,
            scope,
            from,
            entry.leading_colon,
            &entry.path,
            depth + 1,
        );
    }
    match scope.module_prefix(from, leading_colon, &segs[..segs.len() - 1], 0) {
        Prefix::Module(module, consumed) if consumed == segs.len() - 1 => {
            match tables.mod_fns.get(&(module, name.clone()))?.as_slice() {
                [only] => Some(only.clone()),
                _ => None,
            }
        }
        _ => None,
    }
}

/// `insert_slash` of actix-router: a non-empty pattern gets a leading `/`.
fn insert_slash(path: &str) -> String {
    if !path.is_empty() && !path.starts_with('/') {
        format!("/{path}")
    } else {
        path.to_string()
    }
}

/// Rocket's `RouteUri`: `format!("{base}/{path}")` with empty segments dropped.
fn rocket_join(base: &str, path: &str) -> String {
    let joined: Vec<&str> = base
        .split('/')
        .chain(path.split('/'))
        .filter(|segment| !segment.is_empty())
        .collect();
    format!("/{}", joined.join("/"))
}

struct Prefixed {
    /// Concatenated Actix prefix, or the Rocket base (a single literal).
    text: String,
    /// Every part of the prefix is a literal read from the request: the path is the one the
    /// framework serves. When it is not, the path would be a partial one and no route is
    /// emitted for the registration.
    readable: bool,
    /// Readable, and the registration holds in every build configuration.
    certain: bool,
}

/// Every full prefix a container is mounted under (one per place a `configure` function is
/// applied); `readable` when each part of it is a literal read from the request.
fn expand(
    container: &Container,
    (users, configs, exported): (
        &BTreeMap<NodeKey, Vec<usize>>,
        &[ConfigUse],
        &BTreeSet<NodeKey>,
    ),
    depth: usize,
) -> Vec<Prefixed> {
    let mut text = String::new();
    let mut readable = true;
    for seg in &container.segs {
        match seg {
            Seg::Lit(s) if container.root == Root::Rocket => text.push_str(s),
            Seg::Lit(s) => text.push_str(&insert_slash(s)),
            Seg::Unknown => readable = false,
        }
    }
    let certain = readable && !container.uncertain;
    match &container.root {
        Root::App | Root::Rocket => vec![Prefixed {
            text,
            readable,
            certain,
        }],
        Root::Unknown => vec![Prefixed {
            text,
            readable: false,
            certain: false,
        }],
        Root::Config(key) => {
            let applied = users.get(key).map(Vec::as_slice).unwrap_or_default();
            if applied.is_empty() && !exported.contains(key) {
                // Private and applied nowhere in the request: the framework never runs it.
                return Vec::new();
            }
            if applied.is_empty() || depth >= MAX_CONFIG_DEPTH {
                return vec![Prefixed {
                    text,
                    readable: false,
                    certain: false,
                }];
            }
            let mut out = Vec::new();
            for &index in applied {
                for outer in expand(
                    &configs[index].container,
                    (users, configs, exported),
                    depth + 1,
                ) {
                    if out.len() >= MAX_ROUTES_PER_HANDLER {
                        break;
                    }
                    out.push(Prefixed {
                        text: format!("{}{text}", outer.text),
                        readable: outer.readable && readable,
                        certain: outer.certain && certain,
                    });
                }
            }
            out
        }
    }
}

/// A route the walker will emit: whether it is proven, and why not when it is not.
struct Found {
    certain: bool,
    reason: String,
}

fn strip_query(path: &str) -> &str {
    path.split('?').next().unwrap_or(path)
}

fn emit_one(
    tables: &mut Tables,
    decl: &RouteDecl,
    attr: &RouteAttr,
    path: &str,
    found: &Found,
    how: &str,
) {
    let Some(hash) = tables.hashes.get(&decl.rel_path).cloned() else {
        return;
    };
    let endpoint = insert_node(
        tables,
        NodeKey::virtual_("Endpoint", format!("{} {path}", attr.method)),
        json!({ "method": attr.method, "path": path }),
    );
    let (resolution, ambiguity, qualifier) = if found.certain {
        ("verified", None, "verified".to_string())
    } else {
        (
            "heuristic",
            Some(json!({
                "candidates": [decl.key.qualified.clone()],
                "reason": found.reason.clone(),
            })),
            format!("heuristic: {}", found.reason),
        )
    };
    let evidence = push_evidence(
        tables,
        "route-attribute",
        &decl.rel_path,
        attr.lines.0,
        attr.lines.1,
        &hash,
        format!(
            "ROUTES_TO: the route attribute of item '{}' is served as '{} {path}' ({how}; route-attribute; {qualifier}; syn AST).",
            decl.key.qualified, attr.method
        ),
    );
    push_edge(
        tables,
        "ROUTES_TO",
        endpoint,
        decl.key.clone(),
        resolution,
        evidence,
        ambiguity,
    );
}

const NOT_CERTAIN: &str = "the registration exists only in some build configurations";

/// Emits `ROUTES_TO` for every handler with a route attribute (see the module comment).
pub(super) fn emit_routes(tables: &mut Tables, files: &[FileEntry], trees: &[Option<syn::File>]) {
    let decls = std::mem::take(&mut tables.route_decls);
    if decls.is_empty() {
        return;
    }
    let mut regs = Regs::default();
    for (index, entry) in files.iter().enumerate() {
        let (Some(tree), Some(modid)) = (&trees[index], tables.tree.file_mod.get(&entry.path))
        else {
            continue;
        };
        let module = module_path_of(&entry.path);
        let gated = tables.tree.is_gated(modid);
        scan_items(
            &mut regs,
            &tree.items,
            (modid, &module, &entry.path),
            gated,
            0,
        );
    }

    // The route handlers by name, for registrations whose path is not provable.
    let mut by_name: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    let mut by_key: BTreeMap<NodeKey, usize> = BTreeMap::new();
    for (index, decl) in decls.iter().enumerate() {
        if decl.owner == RouteOwner::FreeFn {
            let name = decl.key.qualified.rsplit("::").next().unwrap_or_default();
            by_name.entry(name.to_string()).or_default().push(index);
            by_key.insert(decl.key.clone(), index);
        }
    }

    // Registrations of each handler: (registration, path proven exactly).
    let mut for_decl: Vec<Vec<(usize, bool)>> = vec![Vec::new(); decls.len()];
    // `configure` functions and the places that apply them.
    let mut users: BTreeMap<NodeKey, Vec<usize>> = BTreeMap::new();
    {
        let scope = Scope::new(&tables.tree, &tables.mod_types);
        for (index, reg) in regs.handlers.iter().enumerate() {
            let target = &reg.target;
            match resolve_fn(
                tables,
                &scope,
                &target.modid,
                target.leading_colon,
                &target.segs,
                0,
            ) {
                Some(key) => {
                    // Proven: a fn without route attributes is simply not a route handler.
                    if let Some(&decl) = by_key.get(&key) {
                        for_decl[decl].push((index, true));
                    }
                }
                None => {
                    let name = target.segs.last().cloned().unwrap_or_default();
                    if let Some([only]) = by_name.get(&name).map(Vec::as_slice) {
                        for_decl[*only].push((index, false));
                    }
                }
            }
        }
        for (index, config) in regs.configs.iter().enumerate() {
            let target = &config.target;
            match resolve_fn(
                tables,
                &scope,
                &target.modid,
                target.leading_colon,
                &target.segs,
                0,
            ) {
                Some(key) => users.entry(key).or_default().push(index),
                None => regs.opaque = true,
            }
        }
    }

    for (index, decl) in decls.iter().enumerate() {
        if decl.gated {
            tables.warn(format!(
                "RUST_ROUTE_CFG_GATED: {} handler '{}' exists only in some build configurations; no route is claimed",
                decl.rel_path,
                clip(&decl.key.qualified)
            ));
            continue;
        }
        let mut found: BTreeMap<(usize, String), Found> = BTreeMap::new();
        let registered = &for_decl[index];
        let mut unreadable: Vec<usize> = Vec::new();
        if registered.is_empty() {
            let reason = if !regs.seen {
                "the analysed files hold no registration of a route table (a library crate whose handlers an application mounts); the path is the attribute's own"
            } else if regs.opaque {
                "a registration in the analysed files cannot be read (a router returned by a call, a closure given to `configure`), and this handler may be registered through it; the path is the attribute's own"
            } else {
                tables.warn(format!(
                    "RUST_ROUTE_NOT_REGISTERED: {} handler '{}' is passed to no registration of the request; the framework serves nothing for it",
                    decl.rel_path,
                    clip(&decl.key.qualified)
                ));
                continue;
            };
            for (n, attr) in decl.routes.iter().enumerate() {
                let path = insert_slash(strip_query(&attr.path));
                found.insert(
                    (n, path),
                    Found {
                        certain: false,
                        reason: reason.to_string(),
                    },
                );
            }
        }
        for &(reg_index, exact) in registered {
            let reg = &regs.handlers[reg_index];
            let rocket = reg.container.root == Root::Rocket;
            for prefix in expand(&reg.container, (&users, &regs.configs, &regs.exported), 0) {
                for (n, attr) in decl.routes.iter().enumerate() {
                    let (path, base_ok) = if rocket {
                        (
                            rocket_join(&prefix.text, strip_query(&attr.path)),
                            prefix.text.starts_with('/') && !prefix.text.contains(['<', '?']),
                        )
                    } else {
                        (format!("{}{}", prefix.text, insert_slash(&attr.path)), true)
                    };
                    if !prefix.readable || !base_ok {
                        unreadable.push(reg_index);
                        continue;
                    }
                    let reason = if !exact {
                        "the handler path in the registration is matched by name only"
                    } else if decl.owner == RouteOwner::Method {
                        "the handler is a method"
                    } else if !prefix.certain {
                        NOT_CERTAIN
                    } else {
                        ""
                    };
                    let certain = reason.is_empty();
                    let entry = found.entry((n, path)).or_insert(Found {
                        certain,
                        reason: reason.to_string(),
                    });
                    if certain && !entry.certain {
                        *entry = Found {
                            certain,
                            reason: String::new(),
                        };
                    }
                    if found.len() >= MAX_ROUTES_PER_HANDLER {
                        break;
                    }
                }
            }
        }
        unreadable.sort_unstable();
        unreadable.dedup();
        for &reg_index in &unreadable {
            let (file, line) = &regs.handlers[reg_index].target.at;
            tables.warn(format!(
                "RUST_ROUTE_PREFIX_UNREADABLE: {file}:{line} registration of handler '{}' sits under a prefix that cannot be read from the request (a non-literal `scope` or `mount` base, a router built elsewhere, a `configure` function applied from a place that is not read); no route is claimed for it",
                clip(&decl.key.qualified)
            ));
        }
        if found.is_empty() && !unreadable.is_empty() {
            continue;
        }
        if found.is_empty() {
            tables.warn(format!(
                "RUST_ROUTE_NOT_REGISTERED: {} handler '{}' is registered only inside a private `configure` function that nothing in the request applies; the framework serves nothing for it",
                decl.rel_path,
                clip(&decl.key.qualified)
            ));
            continue;
        }
        let how = if registered.is_empty() {
            "no registration read"
        } else {
            "registered in the request"
        };
        for ((n, path), result) in &found {
            emit_one(tables, decl, &decl.routes[*n], path, result, how);
        }
    }
}
