//! Route emission: resolves the registered handlers through the module tree, joins the prefixes
//! by the framework's rule and records the `ROUTES_TO` edges (see `routes.rs`).

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};

use serde_json::json;

use super::aliases::AliasBinding;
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
            let rebound = matches!(tables.tree.alias_binding(from, name), AliasBinding::Inexact);
            return match list.as_slice() {
                [only] if !rebound => Some(only.clone()),
                _ => None,
            };
        }
        let AliasBinding::Exact(entry) = tables.tree.alias_binding(from, name) else {
            return None;
        };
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

#[derive(Clone)]
struct Prefixed {
    /// Concatenated Actix prefix, or the Rocket base (a single literal).
    text: String,
    /// Every part of the prefix is a literal read from the request: the path is the one the
    /// framework serves. When it is not, the path would be a partial one and no route is
    /// emitted for the registration.
    readable: bool,
    /// Why a readable route is not proven (empty when the registration holds in every build
    /// configuration and the chain is known to be the framework's router).
    doubt: &'static str,
}

/// The places that apply `configure` functions, with the expansions already computed: one
/// per (fn, depth), so a deep or wide chain of `configure` calls is walked once per fn.
struct Applied<'a> {
    users: &'a BTreeMap<NodeKey, Vec<usize>>,
    configs: &'a [ConfigUse],
    exported: &'a BTreeSet<NodeKey>,
    memo: RefCell<BTreeMap<(NodeKey, usize), Vec<Prefixed>>>,
}

impl Applied<'_> {
    /// Every full prefix a `configure` fn is applied under (one per place), outermost first.
    fn of_fn(&self, key: &NodeKey, depth: usize) -> Vec<Prefixed> {
        if let Some(done) = self.memo.borrow().get(&(key.clone(), depth)) {
            return done.clone();
        }
        let mut out = Vec::new();
        for &index in self.users.get(key).map(Vec::as_slice).unwrap_or_default() {
            if out.len() >= MAX_ROUTES_PER_HANDLER {
                break;
            }
            for outer in self.expand(&self.configs[index].container, depth + 1) {
                if out.len() >= MAX_ROUTES_PER_HANDLER {
                    break;
                }
                out.push(outer);
            }
        }
        self.memo
            .borrow_mut()
            .insert((key.clone(), depth), out.clone());
        out
    }

    /// Every full prefix a container is mounted under (one per place a `configure` function is
    /// applied); `readable` when each part of it is a literal read from the request.
    fn expand(&self, container: &Container, depth: usize) -> Vec<Prefixed> {
        let mut text = String::new();
        let mut readable = true;
        for seg in &container.segs {
            match seg {
                Seg::Lit(s) if container.root == Root::Rocket => text.push_str(s),
                Seg::Lit(s) => text.push_str(&insert_slash(s)),
                Seg::Unknown => readable = false,
            }
        }
        let doubt = if container.uncertain {
            NOT_CERTAIN
        } else {
            container.shaky
        };
        match &container.root {
            Root::App | Root::Rocket => vec![Prefixed {
                text,
                readable,
                doubt,
            }],
            Root::Unknown => vec![Prefixed {
                text,
                readable: false,
                doubt,
            }],
            Root::Config(key) => {
                let applied = self.users.get(key).is_some_and(|users| !users.is_empty());
                if !applied && !self.exported.contains(key) {
                    // Private and applied nowhere in the request: the framework never runs it.
                    return Vec::new();
                }
                if !applied || depth >= MAX_CONFIG_DEPTH {
                    return vec![Prefixed {
                        text,
                        readable: false,
                        doubt,
                    }];
                }
                self.of_fn(key, depth)
                    .into_iter()
                    .map(|outer| Prefixed {
                        text: format!("{}{text}", outer.text),
                        readable: outer.readable && readable,
                        doubt: if outer.doubt.is_empty() {
                            doubt
                        } else {
                            outer.doubt
                        },
                    })
                    .collect()
            }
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
    for modid in tables.tree.uses.keys() {
        if let AliasBinding::Exact(entry) = tables.tree.alias_binding(modid, "scope") {
            if entry.path == ["actix_web", "web", "scope"] && !entry.leading_colon {
                regs.bare_scope.insert(modid.clone());
            }
        }
    }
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
            // A bare name that a block, a pattern or a parameter binds or may bind is matched
            // by name only.
            let proven = if target.shadowed {
                None
            } else {
                resolve_fn(
                    tables,
                    &scope,
                    &target.modid,
                    target.leading_colon,
                    &target.segs,
                    0,
                )
            };
            match proven {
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
            let proven = if target.shadowed {
                None
            } else {
                resolve_fn(
                    tables,
                    &scope,
                    &target.modid,
                    target.leading_colon,
                    &target.segs,
                    0,
                )
            };
            match proven {
                Some(key) => users.entry(key).or_default().push(index),
                None => regs.opaque = true,
            }
        }
    }

    let applied = Applied {
        users: &users,
        configs: &regs.configs,
        exported: &regs.exported,
        memo: RefCell::new(BTreeMap::new()),
    };
    for (index, decl) in decls.iter().enumerate() {
        if decl.gated {
            tables.warn(format!(
                "RUST_ROUTE_CFG_GATED: {} handler '{}' exists only in some build configurations; no route is claimed",
                decl.rel_path,
                clip(&decl.key.qualified)
            ));
            continue;
        }
        if decl.bad_scope {
            tables.warn(format!(
                "RUST_ROUTE_PREFIX_UNREADABLE: {} handler '{}' sits in a module whose `#[scope]` attribute is not one string literal without a trailing slash; no route is claimed for it",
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
            for prefix in applied.expand(&reg.container, 0) {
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
                    } else {
                        prefix.doubt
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
