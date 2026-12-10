//! Name bindings of `use` items: the alias and glob indexes of the module tree, and which
//! aliases a lookup may trust. A name bound by several `use` entries (cfg alternatives such as
//! `#[cfg(unix)] use a::Socket; #[cfg(not(unix))] use b::Socket;`), or by an entry that exists
//! under a gate its module does not carry, is bound to different items in different build
//! configurations: nothing resolved through it is exact.

use super::modtree::{ModId, ModuleTree};
use super::uses::UseEntry;

impl ModuleTree {
    /// Indexes `use` entries so alias lookups do not scan every entry of a module.
    pub(super) fn index_uses(&mut self) {
        for (module, entries) in &self.uses {
            let aliases = self.alias_index.entry(module.clone()).or_default();
            let globs = self.glob_index.entry(module.clone()).or_default();
            for (index, entry) in entries.iter().enumerate() {
                if entry.glob {
                    globs.push(index);
                } else if let Some(alias) = &entry.alias {
                    debug_assert!(alias != "_", "an `as _` import binds no name");
                    if entry.path.is_empty() {
                        continue;
                    }
                    if aliases.contains_key(alias) {
                        self.rebound
                            .entry(module.clone())
                            .or_default()
                            .insert(alias.clone());
                    } else {
                        aliases.insert(alias.clone(), index);
                    }
                }
            }
        }
    }

    pub(super) fn alias(&self, module: &ModId, name: &str) -> Option<&UseEntry> {
        let index = *self.alias_index.get(module)?.get(name)?;
        self.uses.get(module)?.get(index)
    }

    /// The entry that binds `name` in `module` when a lookup through it is exact: the only
    /// binding of the name, existing wherever the module exists.
    pub(super) fn alias_binding(&self, module: &ModId, name: &str) -> AliasBinding<'_> {
        let Some(entry) = self.alias(module, name) else {
            return AliasBinding::None;
        };
        let rebound = self
            .rebound
            .get(module)
            .is_some_and(|names| names.contains(name));
        if rebound || !entry.gates.is_subset(self.gates_of(module)) {
            AliasBinding::Inexact
        } else {
            AliasBinding::Exact(entry)
        }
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

pub(super) enum AliasBinding<'a> {
    /// No `use` entry binds the name.
    None,
    /// Bound by several entries or by a gated one: the item depends on the configuration.
    Inexact,
    Exact(&'a UseEntry),
}
