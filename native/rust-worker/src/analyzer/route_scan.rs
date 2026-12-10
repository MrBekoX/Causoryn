//! Registration scan of the route table: which handlers are passed to `.service(..)`,
//! `mount(..)`/`routes![..]` and `configure(..)`, under which literal prefixes (see `routes.rs`).

use std::collections::BTreeSet;

use syn::punctuated::Punctuated;
use syn::visit::Visit;
use syn::{Expr, ExprMethodCall, Item, Lit, Token};

use super::call_scopes::BindScope;
use super::cfgs::is_gated;
use super::modtree::{ModId, MAX_INLINE_DEPTH};
use super::route_walk::scan_fn;
use super::tables::{join_q, raw_name, span_lines, NodeKey};

/* ------------------------------------------------------------------------------------------ */
/* Registrations                                                                              */
/* ------------------------------------------------------------------------------------------ */

#[derive(Clone)]
pub(super) enum Seg {
    Lit(String),
    Unknown,
}

#[derive(Clone, PartialEq, Eq)]
pub(super) enum Root {
    /// A chain that starts at `App::new()`: nothing above it.
    App,
    /// A Rocket `mount(base, routes![..])`.
    Rocket,
    /// A chain whose parent cannot be read.
    Unknown,
    /// The `cfg: &mut ServiceConfig` parameter of this fn: the prefixes of every place that
    /// applies the fn with `configure` come first.
    Config(NodeKey),
}

/// Where registrations are added: the prefixes (outermost first) and what they hang from.
#[derive(Clone)]
pub(super) struct Container {
    pub(super) segs: Vec<Seg>,
    pub(super) root: Root,
    /// The registration sits in code that exists only in some build configurations.
    pub(super) uncertain: bool,
    /// Why the chain the registration hangs from may not be the one it looks like (empty when
    /// it is): see `UNROOTED` and `REBOUND`.
    pub(super) shaky: &'static str,
}

/// A Rocket `mount` on a value that is not built by `rocket::build()` / `rocket::custom(..)` in
/// this body (a parameter, a call's result): who built it is not read.
pub(super) const UNROOTED: &str = "the Rocket instance it is mounted on is not built by `rocket::build()` or `rocket::custom(..)` in this function (a parameter or another value); who builds it is not read";

/// A block-level glob import or pattern macro in the body may rebind the `ServiceConfig`
/// parameter.
pub(super) const REBOUND: &str = "a glob import or macro in a block of this function may rebind the `ServiceConfig` parameter the registration is made on";

pub(super) struct PathRef {
    /// Where the path is written: file and line.
    pub(super) at: (String, usize),
    pub(super) leading_colon: bool,
    pub(super) segs: Vec<String>,
    pub(super) modid: ModId,
    /// A bare name that a local binding or a block-level `use` binds or may bind: the path
    /// does not name the module-level item of that name for certain.
    pub(super) shadowed: bool,
}

pub(super) struct HandlerReg {
    pub(super) target: PathRef,
    pub(super) container: Container,
}

pub(super) struct ConfigUse {
    pub(super) target: PathRef,
    pub(super) container: Container,
}

#[derive(Default)]
pub(super) struct Regs {
    pub(super) handlers: Vec<HandlerReg>,
    pub(super) configs: Vec<ConfigUse>,
    /// The request builds a route table of the framework somewhere (`App::new()`,
    /// `rocket::build()`, `web::scope(..)`, `routes![..]`, a `ServiceConfig` parameter).
    pub(super) seen: bool,
    /// A registration the walker cannot read: a router returned by a call, a closure given to
    /// `configure`, a `mount` of something other than `routes![..]`.
    pub(super) opaque: bool,
    /// Free `fn`s that are not private: a `configure` function of these may be applied by a
    /// crate outside the request; a private one that nothing in the request applies is never run.
    pub(super) exported: BTreeSet<NodeKey>,
    /// Modules where a bare `scope(..)` is actix-web's `web::scope` (`use actix_web::web::scope;`).
    pub(super) bare_scope: BTreeSet<ModId>,
}

pub(super) struct Cx<'a> {
    pub(super) modid: &'a ModId,
    pub(super) rel_path: &'a str,
    /// The fn being scanned (a free fn only): the identity of its `cfg` parameter.
    pub(super) fn_key: Option<NodeKey>,
    pub(super) gated: bool,
}

pub(super) fn path_names(path: &syn::Path) -> Vec<String> {
    path.segments
        .iter()
        .map(|segment| raw_name(&segment.ident))
        .collect()
}

/// The names of a called path. A qualified-self path (`<X>::f`) is type-relative and none of
/// the registration forms is spelled that way: it has no names, so it matches no form.
pub(super) fn call_names(func: &syn::ExprPath) -> Vec<String> {
    if func.qself.is_some() {
        return Vec::new();
    }
    path_names(&func.path)
}

pub(super) fn ends_with(names: &[String], tail: &[&str]) -> bool {
    names.len() >= tail.len()
        && names[names.len() - tail.len()..]
            .iter()
            .zip(tail)
            .all(|(a, b)| a == b)
}

pub(super) fn unwrap_expr(mut expr: &Expr) -> &Expr {
    loop {
        match expr {
            Expr::Paren(p) => expr = &p.expr,
            Expr::Group(g) => expr = &g.expr,
            Expr::Reference(r) => expr = &r.expr,
            _ => return expr,
        }
    }
}

/// The method calls of a chain in source order and the expression the chain starts from.
pub(super) fn flatten(call: &ExprMethodCall) -> (Vec<&ExprMethodCall>, &Expr) {
    let mut calls = vec![call];
    let mut current: &Expr = &call.receiver;
    loop {
        match current {
            Expr::MethodCall(m) => {
                calls.push(m);
                current = &m.receiver;
            }
            Expr::Paren(p) => current = &p.expr,
            Expr::Group(g) => current = &g.expr,
            _ => break,
        }
    }
    calls.reverse();
    (calls, current)
}

pub(super) fn seg_of(expr: &Expr) -> Seg {
    match unwrap_expr(expr) {
        Expr::Lit(lit) => match &lit.lit {
            Lit::Str(s) => Seg::Lit(s.value()),
            _ => Seg::Unknown,
        },
        _ => Seg::Unknown,
    }
}

pub(super) fn is_service_config(ty: &syn::Type) -> bool {
    match ty {
        syn::Type::Reference(r) => is_service_config(&r.elem),
        syn::Type::Path(p) => p
            .path
            .segments
            .last()
            .is_some_and(|segment| segment.ident == "ServiceConfig"),
        _ => false,
    }
}

/// The names one lexical scope of the body binds (items, parameters, patterns) and which of
/// them hold a Rocket instance built by `rocket::build()` / `rocket::custom(..)`.
#[derive(Default)]
pub(super) struct RegScope {
    pub(super) bind: BindScope,
    pub(super) rocket: BTreeSet<String>,
}

/// How a bare name is bound at a point of the body.
pub(super) struct Binding {
    /// Index of the innermost scope that names it.
    pub(super) at: Option<usize>,
    /// A scope above it may bind the name (a glob import, a pattern macro).
    pub(super) opaque_above: bool,
    pub(super) rocket: bool,
}

pub(super) struct RegVisitor<'a, 'r> {
    pub(super) cx: &'a Cx<'a>,
    pub(super) cfg_params: BTreeSet<String>,
    pub(super) regs: &'r mut Regs,
    /// Lexical scopes of the body, innermost last (`route_walk.rs`).
    pub(super) scopes: Vec<RegScope>,
    /// Statements, expressions and arms around the code being read that carry a `#[cfg]`, and
    /// `if cfg!(..)` branches.
    pub(super) gate_depth: usize,
    /// The chain being read starts at `rocket::build()` / `rocket::custom(..)` or at a local
    /// bound to one.
    pub(super) rocket_chain: bool,
}

pub(super) fn is_rocket_ctor(names: &[String]) -> bool {
    ["build", "custom"]
        .iter()
        .any(|ctor| ends_with(names, &["rocket", ctor]) || ends_with(names, &["Rocket", ctor]))
}

impl<'a, 'r> RegVisitor<'a, 'r> {
    pub(super) fn binding(&self, name: &str) -> Binding {
        let mut opaque_above = false;
        for (index, scope) in self.scopes.iter().enumerate().rev() {
            if scope.bind.names.contains(name) {
                return Binding {
                    at: Some(index),
                    opaque_above,
                    rocket: scope.rocket.contains(name),
                };
            }
            opaque_above |= scope.bind.opaque;
        }
        Binding {
            at: None,
            opaque_above,
            rocket: false,
        }
    }

    /// Whether an expression is a Rocket instance built here: `rocket::build()`, a chain that
    /// starts there, or a local bound to one.
    pub(super) fn is_rocket_root(&self, expr: &Expr) -> bool {
        let start = match unwrap_expr(expr) {
            Expr::MethodCall(call) => flatten(call).1,
            other => other,
        };
        match unwrap_expr(start) {
            Expr::Call(call) => matches!(
                unwrap_expr(&call.func),
                Expr::Path(func) if is_rocket_ctor(&call_names(func))
            ),
            Expr::Path(p) if p.path.segments.len() == 1 && p.qself.is_none() => {
                let binding = self.binding(&raw_name(&p.path.segments[0].ident));
                binding.rocket && !binding.opaque_above
            }
            _ => false,
        }
    }

    pub(super) fn container(&self, segs: Vec<Seg>, root: Root) -> Container {
        Container {
            segs,
            root,
            uncertain: self.cx.gated || self.gate_depth > 0,
            shaky: "",
        }
    }

    /// `web::scope(..)`, or a bare `scope(..)` that the module imports from `actix_web::web`.
    pub(super) fn is_scope_fn(&self, names: &[String]) -> bool {
        if ends_with(names, &["web", "scope"]) {
            return true;
        }
        let [name] = names else {
            return false;
        };
        let binding = self.binding(name);
        name == "scope"
            && binding.at.is_none()
            && !binding.opaque_above
            && self.regs.bare_scope.contains(self.cx.modid)
    }

    fn path_ref(&self, path: &syn::Path) -> PathRef {
        let shadowed = path.leading_colon.is_none() && path.segments.len() == 1 && {
            let binding = self.binding(&raw_name(&path.segments[0].ident));
            binding.at.is_some() || binding.opaque_above
        };
        PathRef {
            at: (self.cx.rel_path.to_string(), span_lines(path).0),
            leading_colon: path.leading_colon.is_some(),
            segs: path_names(path),
            modid: self.cx.modid.clone(),
            shadowed,
        }
    }

    /// The container a chain starts from, or `None` when the start is not a framework router.
    pub(super) fn unknown_container(&self) -> Container {
        self.container(Vec::new(), Root::Unknown)
    }

    /// The container of a `routes![..]` that no `mount` takes.
    pub(super) fn unmounted_container(&self) -> Container {
        self.container(vec![Seg::Unknown], Root::Rocket)
    }

    pub(super) fn start_container(&mut self, start: &Expr) -> Option<Container> {
        match unwrap_expr(start) {
            Expr::Call(call) => {
                let Expr::Path(func) = unwrap_expr(&call.func) else {
                    return None;
                };
                let names = call_names(func);
                if ends_with(&names, &["App", "new"]) || ends_with(&names, &["App", "default"]) {
                    self.regs.seen = true;
                    return Some(self.container(Vec::new(), Root::App));
                }
                if self.is_scope_fn(&names) && call.args.len() == 1 {
                    self.regs.seen = true;
                    return Some(self.container(vec![seg_of(&call.args[0])], Root::Unknown));
                }
                None
            }
            Expr::Path(p) if p.path.segments.len() == 1 && p.qself.is_none() => {
                let name = raw_name(&p.path.segments[0].ident);
                let binding = self.binding(&name);
                // The parameter list is the outermost scope: a `let`, a closure parameter or
                // an arm that rebinds the name hides the parameter.
                if self.cfg_params.contains(&name) && binding.at == Some(0) {
                    let root = match &self.cx.fn_key {
                        Some(key) => Root::Config(key.clone()),
                        None => Root::Unknown,
                    };
                    let mut container = self.container(Vec::new(), root);
                    if binding.opaque_above {
                        container.shaky = REBOUND;
                    }
                    return Some(container);
                }
                None
            }
            _ => None,
        }
    }

    pub(super) fn handler(&mut self, path: &syn::Path, container: &Container) {
        self.regs.handlers.push(HandlerReg {
            target: self.path_ref(path),
            container: container.clone(),
        });
    }

    /// The calls of one chain, applied to the container the chain starts from.
    pub(super) fn eval_calls(&mut self, calls: &[&ExprMethodCall], container: &Container) {
        for call in calls {
            let method = raw_name(&call.method);
            match (method.as_str(), call.args.len()) {
                ("service", 1) => self.service_arg(&call.args[0], container),
                ("configure", 1) => match unwrap_expr(&call.args[0]) {
                    Expr::Path(p) if p.qself.is_none() => self.regs.configs.push(ConfigUse {
                        target: self.path_ref(&p.path),
                        container: container.clone(),
                    }),
                    other => {
                        self.regs.opaque = true;
                        self.visit_expr(other);
                    }
                },
                ("mount", 2) => self.mount(&call.args[0], &call.args[1]),
                _ => {
                    for arg in &call.args {
                        self.visit_expr(arg);
                    }
                }
            }
        }
    }

    /// `.service(ARG)`: a handler path, `services![..]`, or a nested `web::scope(..)` chain.
    fn service_arg(&mut self, arg: &Expr, container: &Container) {
        match unwrap_expr(arg) {
            Expr::Path(p) if p.qself.is_none() => self.handler(&p.path, container),
            Expr::Macro(m)
                if m.mac
                    .path
                    .segments
                    .last()
                    .is_some_and(|segment| segment.ident == "services") =>
            {
                match m
                    .mac
                    .parse_body_with(Punctuated::<syn::Path, Token![,]>::parse_terminated)
                {
                    Ok(paths) => {
                        for path in &paths {
                            self.handler(path, container);
                        }
                    }
                    Err(_) => self.regs.opaque = true,
                }
            }
            Expr::Tuple(tuple) => {
                // `.service((a, b))`: `HttpServiceFactory` is implemented for tuples.
                for elem in &tuple.elems {
                    self.service_arg(elem, container);
                }
            }
            Expr::MethodCall(call) => {
                let (calls, start) = flatten(call);
                self.nested(&calls, start, container);
            }
            Expr::Call(call) => {
                let names = match unwrap_expr(&call.func) {
                    Expr::Path(p) => call_names(p),
                    _ => Vec::new(),
                };
                if self.is_scope_fn(&names) && call.args.len() == 1 {
                    self.nested(&[], unwrap_expr(arg), container);
                } else if ends_with(&names, &["web", "resource"]) {
                    // `web::resource(..)` registers handlers built without attributes.
                    self.visit_expr(arg);
                } else {
                    self.regs.opaque = true;
                    self.visit_expr(arg);
                }
            }
            other => {
                self.regs.opaque = true;
                self.visit_expr(other);
            }
        }
    }

    /// A chain given to `.service(..)`: a `web::scope(..)` chain nests its prefix under the
    /// container it is added to.
    fn nested<'ast>(
        &mut self,
        calls: &[&'ast ExprMethodCall],
        start: &'ast Expr,
        parent: &Container,
    ) {
        if let Expr::Call(call) = unwrap_expr(start) {
            if let Expr::Path(func) = unwrap_expr(&call.func) {
                let names = call_names(func);
                if self.is_scope_fn(&names) && call.args.len() == 1 {
                    let mut segs = parent.segs.clone();
                    segs.push(seg_of(&call.args[0]));
                    let inner = Container {
                        segs,
                        root: parent.root.clone(),
                        uncertain: parent.uncertain,
                        shaky: parent.shaky,
                    };
                    self.eval_calls(calls, &inner);
                    return;
                }
                if ends_with(&names, &["web", "resource"]) {
                    for call in calls {
                        for arg in &call.args {
                            self.visit_expr(arg);
                        }
                    }
                    return;
                }
            }
        }
        self.regs.opaque = true;
        for call in calls {
            for arg in &call.args {
                self.visit_expr(arg);
            }
        }
        self.visit_expr(start);
    }

    /// Rocket `.mount(base, routes![..])`.
    fn mount<'ast>(&mut self, base: &'ast Expr, routes: &'ast Expr) {
        let mut container = self.container(vec![seg_of(base)], Root::Rocket);
        if !self.rocket_chain {
            container.shaky = UNROOTED;
        }
        match unwrap_expr(routes) {
            Expr::Macro(m)
                if m.mac
                    .path
                    .segments
                    .last()
                    .is_some_and(|segment| segment.ident == "routes") =>
            {
                self.regs.seen = true;
                match m
                    .mac
                    .parse_body_with(Punctuated::<syn::Path, Token![,]>::parse_terminated)
                {
                    Ok(paths) => {
                        for path in &paths {
                            self.handler(path, &container);
                        }
                    }
                    Err(_) => self.regs.opaque = true,
                }
            }
            other => {
                self.regs.opaque = true;
                self.visit_expr(other);
            }
        }
    }
}

pub(super) fn scan_items(
    regs: &mut Regs,
    items: &[Item],
    (modid, module, rel_path): (&ModId, &str, &str),
    gated: bool,
    depth: usize,
) {
    for item in items {
        match item {
            Item::Fn(item_fn) => {
                let name = raw_name(&item_fn.sig.ident);
                let key = NodeKey::with_path("Function", join_q(module, &name), rel_path);
                if !matches!(item_fn.vis, syn::Visibility::Inherited) {
                    regs.exported.insert(key.clone());
                }
                let cx = Cx {
                    modid,
                    rel_path,
                    fn_key: Some(key),
                    gated: gated || is_gated(&item_fn.attrs),
                };
                scan_fn(regs, &cx, &item_fn.sig, &item_fn.block);
            }
            Item::Impl(item_impl) => {
                for impl_item in &item_impl.items {
                    if let syn::ImplItem::Fn(method) = impl_item {
                        let cx = Cx {
                            modid,
                            rel_path,
                            fn_key: None,
                            gated: gated || is_gated(&item_impl.attrs) || is_gated(&method.attrs),
                        };
                        scan_fn(regs, &cx, &method.sig, &method.block);
                    }
                }
            }
            Item::Trait(item_trait) => {
                for trait_item in &item_trait.items {
                    if let syn::TraitItem::Fn(method) = trait_item {
                        if let Some(block) = &method.default {
                            let cx = Cx {
                                modid,
                                rel_path,
                                fn_key: None,
                                gated: gated
                                    || is_gated(&item_trait.attrs)
                                    || is_gated(&method.attrs),
                            };
                            scan_fn(regs, &cx, &method.sig, block);
                        }
                    }
                }
            }
            Item::Mod(item_mod) => {
                if let Some((_, inner)) = &item_mod.content {
                    if depth < MAX_INLINE_DEPTH {
                        let name = raw_name(&item_mod.ident);
                        let child = modid.child(&name);
                        let inner_module = join_q(module, &name);
                        scan_items(
                            regs,
                            inner,
                            (&child, &inner_module, rel_path),
                            gated || is_gated(&item_mod.attrs),
                            depth + 1,
                        );
                    }
                }
            }
            _ => {}
        }
    }
}
