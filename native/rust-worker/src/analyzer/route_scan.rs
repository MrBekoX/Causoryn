//! Registration scan of the route table: which handlers are passed to `.service(..)`,
//! `mount(..)`/`routes![..]` and `configure(..)`, under which literal prefixes (see `routes.rs`).

use std::collections::BTreeSet;

use syn::punctuated::Punctuated;
use syn::visit::Visit;
use syn::{Expr, ExprMethodCall, Item, Lit, Token};

use super::cfgs::is_gated;
use super::modtree::{ModId, MAX_INLINE_DEPTH};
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
}

pub(super) struct PathRef {
    /// Where the path is written: file and line.
    pub(super) at: (String, usize),
    pub(super) leading_colon: bool,
    pub(super) segs: Vec<String>,
    pub(super) modid: ModId,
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

pub(super) struct RegVisitor<'a, 'r> {
    pub(super) cx: &'a Cx<'a>,
    pub(super) cfg_params: BTreeSet<String>,
    pub(super) regs: &'r mut Regs,
}

impl<'a, 'r> RegVisitor<'a, 'r> {
    fn container(&self, segs: Vec<Seg>, root: Root) -> Container {
        Container {
            segs,
            root,
            uncertain: self.cx.gated,
        }
    }

    fn path_ref(&self, path: &syn::Path) -> PathRef {
        PathRef {
            at: (self.cx.rel_path.to_string(), span_lines(path).0),
            leading_colon: path.leading_colon.is_some(),
            segs: path_names(path),
            modid: self.cx.modid.clone(),
        }
    }

    /// The container a chain starts from, or `None` when the start is not a framework router.
    fn start_container(&mut self, start: &Expr) -> Option<Container> {
        match unwrap_expr(start) {
            Expr::Call(call) => {
                let Expr::Path(func) = unwrap_expr(&call.func) else {
                    return None;
                };
                let names = path_names(&func.path);
                if ends_with(&names, &["App", "new"]) || ends_with(&names, &["App", "default"]) {
                    self.regs.seen = true;
                    return Some(self.container(Vec::new(), Root::App));
                }
                if ends_with(&names, &["web", "scope"]) && call.args.len() == 1 {
                    self.regs.seen = true;
                    return Some(self.container(vec![seg_of(&call.args[0])], Root::Unknown));
                }
                None
            }
            Expr::Path(p) if p.path.segments.len() == 1 && p.qself.is_none() => {
                let name = raw_name(&p.path.segments[0].ident);
                if self.cfg_params.contains(&name) {
                    let root = match &self.cx.fn_key {
                        Some(key) => Root::Config(key.clone()),
                        None => Root::Unknown,
                    };
                    return Some(self.container(Vec::new(), root));
                }
                None
            }
            _ => None,
        }
    }

    fn handler(&mut self, path: &syn::Path, container: &Container) {
        self.regs.handlers.push(HandlerReg {
            target: self.path_ref(path),
            container: container.clone(),
        });
    }

    /// The calls of one chain, applied to the container the chain starts from.
    fn eval_calls(&mut self, calls: &[&ExprMethodCall], container: &Container) {
        for call in calls {
            let method = raw_name(&call.method);
            match (method.as_str(), call.args.len()) {
                ("service", 1) => self.service_arg(&call.args[0], container),
                ("configure", 1) => match unwrap_expr(&call.args[0]) {
                    Expr::Path(p) => self.regs.configs.push(ConfigUse {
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
            Expr::Path(p) => self.handler(&p.path, container),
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
            Expr::MethodCall(call) => {
                let (calls, start) = flatten(call);
                self.nested(&calls, start, container);
            }
            Expr::Call(call) => {
                let names = match unwrap_expr(&call.func) {
                    Expr::Path(p) => path_names(&p.path),
                    _ => Vec::new(),
                };
                if ends_with(&names, &["web", "scope"]) && call.args.len() == 1 {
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
                let names = path_names(&func.path);
                if ends_with(&names, &["web", "scope"]) && call.args.len() == 1 {
                    let mut segs = parent.segs.clone();
                    segs.push(seg_of(&call.args[0]));
                    let inner = Container {
                        segs,
                        root: parent.root.clone(),
                        uncertain: parent.uncertain,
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
        let container = self.container(vec![seg_of(base)], Root::Rocket);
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

impl<'a, 'r, 'ast> Visit<'ast> for RegVisitor<'a, 'r> {
    fn visit_item(&mut self, _item: &'ast Item) {}

    fn visit_expr_call(&mut self, call: &'ast syn::ExprCall) {
        if let Expr::Path(func) = unwrap_expr(&call.func) {
            let names = path_names(&func.path);
            if ends_with(&names, &["HttpServer", "new"])
                || ends_with(&names, &["rocket", "build"])
                || ends_with(&names, &["rocket", "ignite"])
            {
                self.regs.seen = true;
            }
        }
        syn::visit::visit_expr_call(self, call);
    }

    fn visit_expr_method_call(&mut self, call: &'ast ExprMethodCall) {
        let (calls, start) = flatten(call);
        let has_mount = calls
            .iter()
            .any(|c| c.args.len() == 2 && c.method == "mount");
        let container = self.start_container(start);
        if container.is_none() && !has_mount {
            syn::visit::visit_expr_method_call(self, call);
            return;
        }
        let container = container.unwrap_or_else(|| self.container(Vec::new(), Root::Unknown));
        self.eval_calls(&calls, &container);
        self.visit_expr(start);
    }

    fn visit_macro(&mut self, mac: &'ast syn::Macro) {
        // A `routes![..]` that is not the argument of a `mount(..)`: mounted somewhere unreadable.
        if mac
            .path
            .segments
            .last()
            .is_some_and(|segment| segment.ident == "routes")
        {
            self.regs.seen = true;
            let container = self.container(vec![Seg::Unknown], Root::Rocket);
            if let Ok(paths) =
                mac.parse_body_with(Punctuated::<syn::Path, Token![,]>::parse_terminated)
            {
                for path in &paths {
                    self.handler(path, &container);
                }
            }
        }
    }
}

pub(super) fn scan_fn(regs: &mut Regs, cx: &Cx, sig: &syn::Signature, block: &syn::Block) {
    let mut cfg_params = BTreeSet::new();
    for input in &sig.inputs {
        if let syn::FnArg::Typed(typed) = input {
            if let syn::Pat::Ident(ident) = &*typed.pat {
                if is_service_config(&typed.ty) {
                    cfg_params.insert(raw_name(&ident.ident));
                    regs.seen = true;
                }
            }
        }
    }
    let mut visitor = RegVisitor {
        cx,
        cfg_params,
        regs,
    };
    visitor.visit_block(block);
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
