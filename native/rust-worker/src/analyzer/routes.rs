//! Route attribute parsing (`#[get("/orders")]`, `#[route(...)]`) and `ROUTES_TO` emission.

use serde_json::json;
use syn::{Attribute, Expr, Lit};

use super::tables::{insert_node, push_edge, push_evidence, span_lines, NodeKey, Tables};

const ROUTE_VERBS: [&str; 9] = [
    "GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "CONNECT", "TRACE",
];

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

/// Parses `#[get("/orders")]`, `#[route("/orders", method = "GET")]`, and
/// `#[route("/orders", method(GET))]`. Returns `(method, normalized_path)`.
fn parse_route_attr(attr: &Attribute) -> Option<(String, String)> {
    let ident = attr
        .path()
        .segments
        .last()
        .map(|segment| segment.ident.to_string().to_ascii_uppercase())?;

    let mut method: Option<String> = None;
    if ROUTE_VERBS.contains(&ident.as_str()) {
        method = Some(ident);
    } else if ident != "ROUTE" {
        return None;
    }

    let exprs = attr
        .parse_args_with(syn::punctuated::Punctuated::<Expr, syn::token::Comma>::parse_terminated)
        .ok()?;

    let mut path: Option<String> = None;
    let mut arg_method: Option<String> = None;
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
                let is_method_name = matches!(
                    &*assign.left,
                    Expr::Path(p)
                        if p.path
                            .segments
                            .last()
                            .map(|segment| segment.ident == "method")
                            .unwrap_or(false)
                );
                if is_method_name {
                    arg_method = expr_to_method(&assign.right);
                }
            }
            Expr::Call(call) => {
                let is_method_name = matches!(
                    &*call.func,
                    Expr::Path(p)
                        if p.path
                            .segments
                            .last()
                            .map(|segment| segment.ident == "method")
                            .unwrap_or(false)
                );
                if is_method_name {
                    for arg in &call.args {
                        if let Some(m) = expr_to_method(arg) {
                            arg_method = Some(m);
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if arg_method.is_some() {
        method = arg_method;
    }
    let method = method?;
    let path = path?;
    let normalized_path = if path.starts_with('/') {
        path
    } else {
        format!("/{path}")
    };
    Some((method, normalized_path))
}

pub(super) fn emit_route(
    tables: &mut Tables,
    attr: &Attribute,
    target: &NodeKey,
    rel_path: &str,
    source_hash: &str,
) -> bool {
    if let Some((method, path)) = parse_route_attr(attr) {
        let endpoint_key = insert_node(
            tables,
            NodeKey::virtual_("Endpoint", format!("{method} {path}")),
            json!({ "method": method, "path": path }),
        );
        let (start_line, end_line) = span_lines(attr);
        let evidence = push_evidence(
            tables,
            "route-attribute",
            rel_path,
            start_line,
            end_line,
            source_hash,
            format!(
                "ROUTES_TO: the #[{attr_path}] attribute is syntactically attached to item '{target}' (route-attribute; verified; syn AST).",
                attr_path = format!("{method} \"{path}\"").to_lowercase(),
                target = target.qualified
            ),
        );
        push_edge(
            tables,
            "ROUTES_TO",
            endpoint_key,
            target.clone(),
            "verified",
            evidence,
            None,
        );
        return true;
    }
    false
}
