/**
 * Imports that supply a name the worker cannot see. An import binds a simple name to a declaration that
 * lives outside the request (a library, a module that was not sent) just as well as to one it can read,
 * and two imports of one rung do not shadow each other (Java: two single static imports, or two on-demand
 * ones, bring in every member of the name, JLS 7.5.3, 7.5.4; Kotlin: imports of one name are overloads,
 * and the explicit imports come before the star imports). So an in-request result of a rung is proven
 * only when no other import of that rung may supply the name from outside the request.
 */
import type { ImportDecl } from "../types.js";
import type { SymbolIndex } from "./symbols.js";
import { importedKind } from "./top-level-table.js";

/** Namespaces of the Java platform: they hold classes only, so a star import of one never supplies a function. */
const CLASS_ONLY_NAMESPACES: readonly string[] = ["java.", "javax."];

/** True when the explicit import `decl` of a function names a declaration that the request does not hold. */
export function unseenFunctionImport(index: SymbolIndex, decl: ImportDecl): boolean {
  const target = decl.target;
  const cut = target.lastIndexOf(index.settings.separator);
  const namespace = cut < 0 ? "" : target.slice(0, cut);
  const name = cut < 0 ? target : target.slice(cut + 1);
  const foldsNames = index.settings.foldNames === true;
  // Where functions have a table of their own (PHP), a class of the same name is not the function the import names.
  const declared = foldsNames ? index.lookupFunctions(target) : index.lookup(target);
  return declared.length === 0 && index.filesDeclaringTopLevel(namespace, name, importedKind(decl, foldsNames)).length === 0;
}

/** What the star imports of one file say about the request: how many name a package or a type that the request does not hold. */
interface StarSummary {
  /** The star imports that may supply functions from outside the request (see `unseenStarImport`). */
  readonly unseen: number;
  /** The star imports of a target that neither a package nor a type of the request has, whatever it holds (the platform packages included). */
  readonly outside: number;
}

const summaries = new WeakMap<readonly ImportDecl[], StarSummary>();

/**
 * The summary of the star imports of a file, built once per list. Time: the list is read once, and the read is paid from the work budget; memory: one record per list.
 * A question that asks "does any other star import supply the name from outside" is then a subtraction, never a scan of the list for each call or each type read.
 */
function summaryOf(index: SymbolIndex, wildcards: readonly ImportDecl[]): StarSummary {
  const known = summaries.get(wildcards);
  if (known !== undefined) return known;
  index.budget.charge(wildcards.length + 1);
  let unseen = 0;
  let outside = 0;
  for (const decl of wildcards) {
    if (!index.hasNamespace(decl.target) && index.lookupTypes(decl.target).length === 0) {
      outside += 1;
      if (!CLASS_ONLY_NAMESPACES.some((prefix) => decl.target.startsWith(prefix))) unseen += 1;
    }
  }
  const made = { unseen, outside };
  summaries.set(wildcards, made);
  return made;
}

/** True when a star import of `wildcards` other than `except` may supply a function from outside the request (the question of `unseenStarImport`, answered from the summary). */
export function otherUnseenStar(index: SymbolIndex, wildcards: readonly ImportDecl[], except?: ImportDecl): boolean {
  const { unseen } = summaryOf(index, wildcards);
  return unseen - (except !== undefined && unseenStarImport(index, except) ? 1 : 0) > 0;
}

/** True when a star import of `wildcards` names a target outside the request, whether or not it can hold functions. */
export function someOutsideStar(index: SymbolIndex, wildcards: readonly ImportDecl[]): boolean {
  return summaryOf(index, wildcards).outside > 0;
}

/** True when the star import `decl` names a package or a type that the request does not hold, and that may hold functions. */
export function unseenStarImport(index: SymbolIndex, decl: ImportDecl): boolean {
  if (CLASS_ONLY_NAMESPACES.some((prefix) => decl.target.startsWith(prefix))) return false;
  return !index.hasNamespace(decl.target) && index.lookupTypes(decl.target).length === 0;
}
