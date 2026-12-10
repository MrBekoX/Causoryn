/**
 * Heritage facts of a PHP type: `extends` of a class (INHERITS), `implements` of a class or enum,
 * `extends` of an interface and `use Trait;` inside a class body (all IMPLEMENTS, the parity table
 * treats a trait as an interface). The names stay as written; the resolver binds them.
 */
import { ANONYMOUS_OWNER, ANY_TRAIT } from "../common/trait-users.js";
import { HERITAGE_CUT, MAX_HERITAGE_PER_OWNER } from "../limits.js";
import type { TreeCursorLike } from "../types.js";
import type { PhpState } from "./state.js";
import { NAME_TYPES, eachChild, writtenName } from "./syntax.js";

export type TypeKind = "class" | "interface" | "trait" | "enum";

function addNames(state: PhpState, clause: TreeCursorLike, owner: string, edge: "INHERITS" | "IMPLEMENTS", trait = false): void {
  const line = clause.startPosition.row + 1;
  // A `use T { ... }` block holds the `insteadof` and `as` rules; they are not read, only noted.
  let adapted = false;
  if (trait) eachChild(clause, (child) => void (adapted ||= child.nodeType === "use_list"));
  eachChild(clause, (name) => {
    if (!NAME_TYPES.has(name.nodeType)) return;
    const count = state.heritageCounts.get(owner) ?? 0;
    if (count > MAX_HERITAGE_PER_OWNER) return false;
    state.heritageCounts.set(owner, count + 1);
    state.heritage.push({
      owner,
      edge,
      // The clause past the cap stands for the rest: the type that has it is open (see `Supertypes.cut`).
      target: count < MAX_HERITAGE_PER_OWNER ? writtenName(name.currentNode, state.namespace) : HERITAGE_CUT,
      ...(trait ? { trait: true as const } : {}),
      ...(adapted ? { adapted: true as const } : {}),
      line,
      at: clause.startIndex,
    });
  });
}

/** The `extends` and `implements` clauses of the declaration the cursor is on. */
export function collectClauses(state: PhpState, cursor: TreeCursorLike, owner: string, kind: TypeKind): void {
  eachChild(cursor, (clause) => {
    const type = clause.nodeType;
    if (type === "base_clause") addNames(state, clause, owner, kind === "class" ? "INHERITS" : "IMPLEMENTS");
    else if (type === "class_interface_clause") addNames(state, clause, owner, "IMPLEMENTS");
  });
}

/**
 * A `use T1, T2;` inside a class body; the cursor is on the `use_declaration`. The rules of `insteadof`
 * and `as` are not read; a clause that has such a block marks its traits as adapted, and the resolver
 * then never proves a member that the supertype graph of the class gives it.
 */
export function collectTraitUse(state: PhpState, cursor: TreeCursorLike, owner: string): void {
  addNames(state, cursor, owner, "IMPLEMENTS", true);
}

/**
 * A `use T1, T2;` inside the body of an anonymous class. The class has no declaration, but it is a class that uses the traits: its own methods override the
 * trait's (manual, Traits, Precedence), so a call through `self::` or `$this->` inside such a trait is not proven (see `TraitUsers`). The clause is kept under
 * `ANONYMOUS_OWNER`; no edge is made of it. Past the cap one clause for any trait stands for the rest.
 */
export function collectAnonymousTraitUse(state: PhpState, cursor: TreeCursorLike): void {
  const line = cursor.startPosition.row + 1;
  eachChild(cursor, (name) => {
    if (!NAME_TYPES.has(name.nodeType)) return;
    const count = state.heritageCounts.get(ANONYMOUS_OWNER) ?? 0;
    if (count > MAX_HERITAGE_PER_OWNER) return false;
    state.heritageCounts.set(ANONYMOUS_OWNER, count + 1);
    state.heritage.push({
      owner: ANONYMOUS_OWNER,
      edge: "IMPLEMENTS",
      target: count < MAX_HERITAGE_PER_OWNER ? writtenName(name.currentNode, state.namespace) : ANY_TRAIT,
      trait: true as const,
      line,
      at: cursor.startIndex,
    });
  });
}
