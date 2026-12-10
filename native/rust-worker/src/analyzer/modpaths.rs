//! Path helpers of the module tree walk: Cargo's crate-root discovery, `#[path]` attributes,
//! lexical normalisation and the directory a module file's children live in.

use syn::{Attribute, Expr, ExprLit, Lit, Meta};

pub(super) fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub(super) fn join_path(dir: &str, rel: &str) -> String {
    if dir.is_empty() {
        rel.to_string()
    } else {
        format!("{dir}/{rel}")
    }
}

/// Cargo auto-discovery: `src/lib.rs`, `src/main.rs`, `src/bin/*.rs`, `tests|examples|benches/*.rs`
/// (a root at the top of the workspace counts like one in `src/`).
pub(super) fn is_crate_root(path: &str) -> bool {
    let segs: Vec<&str> = path.split('/').collect();
    let n = segs.len();
    let name = segs[n - 1];
    if (name == "lib.rs" || name == "main.rs") && (n == 1 || segs[n - 2] == "src") {
        return true;
    }
    if n >= 3 && segs[n - 3] == "src" && segs[n - 2] == "bin" {
        return true;
    }
    n >= 2
        && !segs[..n - 1].contains(&"src")
        && matches!(segs[n - 2], "tests" | "examples" | "benches")
}

/// A `lib.rs` / `main.rs` elsewhere (`src/bin/x/main.rs`, a package without `src/`) is a root
/// only when no real root reaches it through `mod`.
pub(super) fn is_fallback_root(path: &str) -> bool {
    path.ends_with("/lib.rs") || path.ends_with("/main.rs") || path == "lib.rs" || path == "main.rs"
}

/// Lexical normalisation; `None` for absolute, drive, backslash, empty or escaping paths.
pub(super) fn normalize(path: &str) -> Option<String> {
    if path.is_empty() || path.contains('\\') || path.contains('\0') || path.starts_with('/') {
        return None;
    }
    if path.len() >= 2 && path.as_bytes()[1] == b':' {
        return None;
    }
    let mut out: Vec<&str> = Vec::new();
    for seg in path.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop()?;
            }
            other => out.push(other),
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out.join("/"))
    }
}

pub(super) fn path_attr(attrs: &[Attribute]) -> Option<String> {
    for attr in attrs {
        if !attr.path().is_ident("path") {
            continue;
        }
        if let Meta::NameValue(nv) = &attr.meta {
            if let Expr::Lit(ExprLit {
                lit: Lit::Str(s), ..
            }) = &nv.value
            {
                return Some(s.value());
            }
        }
    }
    None
}

pub(super) fn stem_of(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.strip_suffix(".rs").unwrap_or(name)
}

/// Where the children of a module file live (Reference: mod-rs vs non-mod-rs files).
pub(super) fn children_dir(file: &str, mod_rs: bool) -> String {
    if mod_rs {
        dir_of(file).to_string()
    } else {
        join_path(dir_of(file), stem_of(file))
    }
}
