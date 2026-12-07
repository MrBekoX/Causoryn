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

/** True when the star import `decl` names a package or a type that the request does not hold, and that may hold functions. */
export function unseenStarImport(index: SymbolIndex, decl: ImportDecl): boolean {
  if (CLASS_ONLY_NAMESPACES.some((prefix) => decl.target.startsWith(prefix))) return false;
  return !index.hasNamespace(decl.target) && index.lookupTypes(decl.target).length === 0;
}
