/**
 * The INHERITS and IMPLEMENTS edges of the request: one per declared supertype, verified when the supertype is a type of the request
 * that nothing nearer can shadow, heuristic otherwise.
 */
import type { ResponseBuilder } from "../facts.js";
import type { OutlineFile, SourceSpan } from "../types.js";
import { MAX_HERITAGE_PER_OWNER } from "../limits.js";
import { boundedName } from "../names.js";
import { resolveHeritageTarget } from "./alias-tables.js";
import { CONDITIONAL_REASON, INCOMPLETE_REASON, TYPE_NAME_REASON, edgeFact, externalRef } from "./edge-fact.js";
import type { SymbolIndex } from "./symbols.js";
import { BUDGET_REASON } from "./work-budget.js";

/** The declarations of the classes and interfaces that a PHP file declares more than once (the branches of an `if`/`else`), by the lower-cased name: only one of them is ever made. */
function repeatedDeclarations(file: OutlineFile): Map<string, SourceSpan[]> {
  const found = new Map<string, SourceSpan[]>();
  for (const symbol of file.symbols) {
    if (symbol.kind !== "Class" && symbol.kind !== "Interface") continue;
    const name = symbol.qualifiedName.toLowerCase();
    found.set(name, [...(found.get(name) ?? []), symbol.span]);
  }
  for (const [name, spans] of found) if (spans.length < 2) found.delete(name);
  return found;
}

/**
 * PHP: true when a clause is not written in every declaration of its owner's name. The graph names the declarations alike, and only one is made (php-src 8.3 `zend_do_link_class`), so the
 * edge from the name holds in the program where that declaration was made, not in the one where another was: it is capped like an edge into a declaration that may not be made.
 */
function clauseIsPartial(file: OutlineFile, repeated: ReadonlyMap<string, readonly SourceSpan[]>, decl: OutlineFile["heritage"][number]): boolean {
  const spans = repeated.get(decl.owner.toLowerCase());
  if (spans === undefined) return false;
  const target = decl.target.toLowerCase();
  return !spans.every((span) => file.heritage.some((other) => other.owner.toLowerCase() === decl.owner.toLowerCase() && other.target.toLowerCase() === target && other.line >= span.startLine && other.line <= span.endLine));
}

/** INHERITS and IMPLEMENTS edges of every class, interface and trait of the request. */
export function emitHeritageEdges(index: SymbolIndex, builder: ResponseBuilder): void {
  for (const file of index.files) {
    if (builder.isTruncated || builder.isStopped) return;
    const counts = new Map<string, number>();
    const truncated = new Set<string>();
    const repeated = index.settings.language === "php" ? repeatedDeclarations(file) : new Map<string, SourceSpan[]>();
    for (const decl of file.heritage) {
      const owner = index.entryOf(file.path, decl.owner);
      if (owner === undefined || (owner.symbol.kind !== "Class" && owner.symbol.kind !== "Interface")) continue;
      const count = (counts.get(decl.owner) ?? 0) + 1;
      counts.set(decl.owner, count);
      if (count > MAX_HERITAGE_PER_OWNER) {
        if (!truncated.has(decl.owner)) {
          truncated.add(decl.owner);
          builder.addFactWarning(
            `${file.path}: INHERITS bases truncated: only the first ${MAX_HERITAGE_PER_OWNER} supertypes of ${boundedName(decl.owner)} were analyzed`,
          );
        }
        continue;
      }
      const from = index.refOf(owner);
      const position = { file, startLine: decl.line, endLine: decl.line };
      const resolved = resolveHeritageTarget(index, owner, decl.target, decl.at);
      // A spent work budget may have cut the lookup that bound the name (a chain of enclosing classes, a graph): what the lookup then says (an open binding, a name that
      // is outside the request) is not the reason of the doubt, the cut is.
      const cut = index.budget.spent;
      if (resolved.kind === "inset") {
        const target = resolved.entry;
        if (target === owner) continue;
        const isInterface = target.symbol.kind === "Interface";
        const kind = decl.edge === "AUTO" ? (isInterface ? "IMPLEMENTS" : "INHERITS") : decl.edge;
        const guessed = decl.heuristic === true || (decl.edge === "AUTO" && !isInterface);
        // A name bound through a wildcard import is the nearest only if no file that was not analyzed declares it nearer.
        const unproven = (index.settings.incomplete === true && resolved.byWildcard === true) || resolved.open === true;
        // PHP: a supertype that is declared where it exists only when other code runs (see `SymbolDecl.conditional`) is not the one the clause binds when another declaration of the name was made first: the
        // clause is read when the child is declared, by the name (php-src 8.3 `zend_do_link_class`), so the edge is capped. That the child and the parent are declared together is not proven.
        const conditional = index.settings.language === "php" && (target.symbol.conditional === true || clauseIsPartial(file, repeated, decl));
        const to = index.refOf(target);
        builder.addEdge(
          edgeFact(kind, from, to, guessed || unproven || conditional ? "heuristic" : "verified", position, "declared supertype found in the request", {
            ...(guessed || unproven || conditional
              ? {
                  ambiguity: {
                    candidates: [target.symbol.qualifiedName],
                    reason: !guessed
                      ? cut
                        ? BUDGET_REASON
                        : resolved.open === true
                          ? TYPE_NAME_REASON
                          : unproven
                            ? INCOMPLETE_REASON
                            : CONDITIONAL_REASON
                      : decl.heuristic === true
                        ? "the clause is only a delegation, not proof of the relation"
                        : "a bare supertype is assumed to be a class because the target is not an interface",
                  },
                }
              : {}),
          }),
        );
        continue;
      }
      const kind = decl.edge === "AUTO" ? "INHERITS" : decl.edge;
      builder.addEdge(
        edgeFact(kind, from, externalRef(resolved.name), "heuristic", position, "declared supertype outside the request", {
          ambiguity: {
            candidates: [boundedName(resolved.name)],
            reason: cut
              ? BUDGET_REASON
              : resolved.established
                ? "the supertype is imported from outside the request"
                : "the supertype is neither declared in the request nor imported (it may come from the default imports of the language)",
          },
        }),
      );
    }
  }
}
