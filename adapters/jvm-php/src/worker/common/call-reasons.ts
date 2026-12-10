/**
 * The fixed reasons and small helpers of the call ladder (`resolve-calls.ts`): the text an `unresolved` or `heuristic` call carries, and the names of the candidates it lists.
 */
import { MAX_AMBIGUITY_CANDIDATES } from "../limits.js";
import type { CallSite } from "../types.js";
import type { Target } from "./call-caps.js";
import { compareEntries } from "./lookup-order.js";
import { entryKey, type Selection, type SymbolEntry } from "./symbols.js";
import { BUDGET_REASON } from "./work-budget.js";

export const TYPED_REASON =
  "the receiver type comes from a declaration; the runtime type may differ and there is no type inference";
export const NOT_FOUND = "no declaration with that name and argument count was found";
export const STATIC_SCOPE_REASON =
  "the name of a class that is no object reaches only the members of its companion object and its static members, and none of them has this name and argument count";
export const LONG_NAME_REASON = "the name of the callee is longer than the analyzer keeps, so it was cut and no declaration is looked up under it";

export function unresolved(site: CallSite, detail: string): Target {
  return { kind: "external", name: site.text, resolution: "unresolved", detail };
}

export const CONSTRUCTOR_ACCESS_REASON = "the constructor is private or protected and the call is made from a class scope that may not reach it, so PHP throws an Error";
export const ANONYMOUS_THIS = "this or super inside an anonymous class body or an object expression is the anonymous object, which is not a declared type";
export const IMPLICIT_NODE =
  "the call reaches a member that the language gives the type without a declaration (such as the values of an enum or the accessor of a record); it is not a graph node";
export const MISMATCH_REASON =
  "the type declares constructors but none accepts this number of arguments; the call may reach a generated or inherited constructor";

/** The names of the declarations found, then those of the other visible declarations in canonical order, at most `MAX_AMBIGUITY_CANDIDATES`. */
export function candidateNames(found: Selection, others: readonly Selection[]): string[] {
  const names = found.first.map((entry) => entry.symbol.qualifiedName);
  const seen = new Set(found.first.map(entryKey));
  const rest: SymbolEntry[] = [];
  for (const selection of others) {
    for (const entry of selection.first) {
      if (!seen.has(entryKey(entry))) {
        seen.add(entryKey(entry));
        rest.push(entry);
      }
    }
  }
  for (const entry of rest.sort(compareEntries)) names.push(entry.symbol.qualifiedName);
  return names.slice(0, MAX_AMBIGUITY_CANDIDATES);
}

/** The answer of a call that is not looked up because the work budget of the request is spent: unknown, never verified. */
export function overBudget(site: CallSite): Target {
  return { kind: "external", name: site.text, resolution: "heuristic", detail: BUDGET_REASON, ambiguityReason: BUDGET_REASON };
}
