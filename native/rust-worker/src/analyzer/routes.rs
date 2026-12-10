//! Route attributes (`#[get("/orders")]`, `#[route(..)]`) and the registrations that serve them.
//!
//! An attribute route is served by the framework only when the handler is registered, and under
//! the path the registration builds: Actix-Web joins the pattern of every enclosing
//! `web::scope(..)` (also through `configure` functions) with the pattern of the handler;
//! Rocket joins the base of `mount("/base", routes![..])` with the route path, drops the query
//! part and normalizes the slashes. So a `ROUTES_TO` edge is emitted only from what the request
//! shows:
//!
//! - `verified`: the handler resolves exactly (module tree) to an argument of a registration
//!   (`.service(h)`, `routes![h]`) whose every enclosing prefix is a string literal and whose
//!   chain ends at `App::new()` (or at a `configure` function that is applied to such a chain);
//!   one route per registration (a handler under two prefixes serves two routes);
//! - `heuristic` + `ambiguity`: the handler is registered but a prefix cannot be read (a router
//!   built elsewhere, a non-literal prefix, a `configure` function nobody applies in the
//!   request), the registration is gated by a build configuration, the handler path matched by
//!   name only, or the request holds no registration of the framework at all (a library crate
//!   whose handlers an application mounts) or one that cannot be read;
//! - no edge (and a warning): the request registers handlers through readable registrations and
//!   this one is in none of them (the framework never serves it), or the handler exists only in
//!   some build configurations (`#[cfg(feature = "..")]`).

use syn::punctuated::Punctuated;
use syn::{Attribute, Expr, Lit, Token};

use super::declarations::ItemCtx;
use super::tables::{span_lines, NodeKey, Tables};

const ROUTE_VERBS: [&str; 9] = [
    "GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "CONNECT", "TRACE",
];

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RouteOwner {
    /// A free fn: it can be named by a registration.
    FreeFn,
    /// A method of a trait or an impl: no registration names it by path.
    Method,
}

/// One route of one attribute: the method and the path as written.
pub(super) struct RouteAttr {
    pub(super) method: String,
    pub(super) path: String,
    pub(super) lines: (usize, usize),
}

/// A fn carrying route attributes, waiting for the registrations of the request.
pub(super) struct RouteDecl {
    pub(super) key: NodeKey,
    pub(super) owner: RouteOwner,
    /// The fn, its module or its file exists only in some build configurations.
    pub(super) gated: bool,
    /// The module carries a `#[scope]` attribute the macro rejects.
    pub(super) bad_scope: bool,
    pub(super) rel_path: String,
    pub(super) routes: Vec<RouteAttr>,
}

fn expr_to_method(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Lit(lit) => match &lit.lit {
            Lit::Str(s) => Some(s.value().to_ascii_uppercase()),
            _ => None,
        },
        Expr::Path(path) => path
            .path
            .segments
            .last()
            .map(|segment| segment.ident.to_string().to_ascii_uppercase()),
        _ => None,
    }
}

/// Parses `#[get("/orders")]`, `#[route("/orders", method = "GET")]` (one route per listed
/// method) and `#[route("/orders", method(GET))]`. Returns `(method, path as written)` pairs.
fn parse_route_attr(attr: &Attribute) -> Vec<(String, String)> {
    let Some(ident) = attr
        .path()
        .segments
        .last()
        .map(|segment| segment.ident.to_string().to_ascii_uppercase())
    else {
        return Vec::new();
    };

    let mut verb: Option<String> = None;
    if ROUTE_VERBS.contains(&ident.as_str()) {
        verb = Some(ident);
    } else if ident != "ROUTE" {
        return Vec::new();
    }

    let Ok(exprs) = attr.parse_args_with(Punctuated::<Expr, Token![,]>::parse_terminated) else {
        return Vec::new();
    };

    let is_method_name = |expr: &Expr| {
        matches!(
            expr,
            Expr::Path(p)
                if p.path
                    .segments
                    .last()
                    .map(|segment| segment.ident == "method")
                    .unwrap_or(false)
        )
    };
    let mut path: Option<String> = None;
    let mut arg_methods: Vec<String> = Vec::new();
    for expr in exprs {
        match expr {
            Expr::Lit(lit) => {
                if let Lit::Str(s) = &lit.lit {
                    if path.is_none() {
                        path = Some(s.value());
                    }
                }
            }
            Expr::Assign(assign) => {
                if is_method_name(&assign.left) {
                    arg_methods.extend(expr_to_method(&assign.right));
                }
            }
            Expr::Call(call) if is_method_name(&call.func) => {
                arg_methods.extend(call.args.iter().filter_map(expr_to_method));
            }
            _ => {}
        }
    }

    let Some(path) = path else {
        return Vec::new();
    };
    let methods = if arg_methods.is_empty() {
        verb.into_iter().collect()
    } else {
        arg_methods
    };
    methods
        .into_iter()
        .map(|method| (method, path.clone()))
        .collect()
}

/// The attribute names the `#[scope]` macro rewrites (actix-web-codegen 4.6.0 `scope.rs`
/// `has_allowed_methods_in_scope` and `route.rs` `MethodType::from_path`): `Path::is_ident`, so
/// one segment, no leading `::`, exact case.
const SCOPE_REWRITTEN: [&str; 12] = [
    "connect", "delete", "get", "head", "options", "patch", "post", "put", "query", "trace",
    "route", "ROUTE",
];

/// The `#[scope("/prefix")]` attribute of actix-web-codegen on an inline module: every route
/// attribute of a fn directly in the module that the macro rewrites (`SCOPE_REWRITTEN`: a bare
/// `#[get(..)]`, `#[route(..)]`, `#[ROUTE(..)]`; not `#[actix_web::get(..)]`, `#[::actix_web::get]`
/// or an alias such as `#[GET]`) gets the prefix by plain string concatenation
/// (`format!("{prefix}{path}")`, no slash is inserted).
#[derive(Clone, PartialEq, Eq, Default)]
pub(super) enum ScopePrefix {
    #[default]
    None,
    Lit(String),
    /// A `scope` attribute the macro rejects (not one string literal, a trailing slash) or
    /// several of them: the framework serves nothing readable for the module.
    Bad,
}

pub(super) fn scope_prefix_of(attrs: &[Attribute]) -> ScopePrefix {
    let mut found = ScopePrefix::None;
    for attr in attrs {
        if !attr
            .path()
            .segments
            .last()
            .is_some_and(|segment| segment.ident == "scope")
        {
            continue;
        }
        found = match (found, attr.parse_args::<syn::LitStr>()) {
            (ScopePrefix::None, Ok(lit)) if !lit.value().ends_with('/') => {
                ScopePrefix::Lit(lit.value())
            }
            _ => ScopePrefix::Bad,
        };
    }
    found
}

/// Records the route attributes of a fn for `emit_routes`.
pub(super) fn collect_route_decl(
    tables: &mut Tables,
    ctx: &ItemCtx,
    attrs: &[Attribute],
    key: &NodeKey,
    owner: RouteOwner,
) {
    let mut routes = Vec::new();
    let scope = match owner {
        RouteOwner::FreeFn => &ctx.scope_prefix,
        RouteOwner::Method => &ScopePrefix::None,
    };
    for attr in attrs {
        for (method, path) in parse_route_attr(attr) {
            let rewritten = SCOPE_REWRITTEN
                .iter()
                .any(|name| attr.path().is_ident(name));
            let path = match scope {
                ScopePrefix::Lit(prefix) if rewritten => format!("{prefix}{path}"),
                _ => path,
            };
            routes.push(RouteAttr {
                method,
                path,
                lines: span_lines(attr),
            });
        }
    }
    if routes.is_empty() {
        return;
    }
    tables.route_decls.push(RouteDecl {
        key: key.clone(),
        owner,
        gated: !ctx.with(attrs).is_empty(),
        bad_scope: *scope == ScopePrefix::Bad,
        rel_path: ctx.rel_path.to_string(),
        routes,
    });
}
