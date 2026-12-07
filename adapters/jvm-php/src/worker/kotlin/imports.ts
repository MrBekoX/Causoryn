/**
 * Package header and import statements, and the import evidence the test and route detection use.
 * `import a.b.C`, `import a.b.C as D` and `import a.b.*` become `type` and `wildcard` imports; a
 * top-level function or an object member is imported with the same syntax and resolved by name.
 */
import type { ImportDecl, TreeNodeLike } from "../types.js";
import { dottedText, hasToken, kidOfType, startLine, unquote } from "./shapes.js";

/** The package named by a `package_header`, an empty string when it names none, or `undefined` when the name is there and cannot be read. */
export function readPackage(node: TreeNodeLike): string | undefined {
  const name = kidOfType(node, ["qualified_identifier"]);
  return name === undefined ? "" : dottedText(name);
}

/** The import a statement declares, or `undefined` when its name cannot be read (the caller marks the file). */
export function readImport(node: TreeNodeLike): ImportDecl | undefined {
  const name = kidOfType(node, ["qualified_identifier"]);
  const target = name === undefined ? undefined : dottedText(name);
  if (target === undefined) return undefined;
  const line = startLine(node);
  if (hasToken(node, "*")) return { form: "wildcard", target, line };
  const alias = kidOfType(node, ["identifier"]);
  return alias === undefined ? { form: "type", target, line } : { form: "type", target, alias: unquote(alias.text), line };
}

/** The last segment of a dotted name. */
export function lastSegment(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1);
}

/** The explicit import that gives `local` its meaning, if any. */
export function explicitImport(imports: readonly ImportDecl[], local: string): ImportDecl | undefined {
  return imports.find((decl) => decl.form === "type" && (decl.alias ?? lastSegment(decl.target)) === local);
}

/**
 * True when the imports prove that `simple` names a type of one of `packages`: an explicit import of
 * `<package>.<simple>` or a wildcard import of the package.
 */
export function importedFrom(imports: readonly ImportDecl[], simple: string, packages: readonly string[]): boolean {
  const explicit = explicitImport(imports, simple);
  if (explicit !== undefined) return packages.some((pkg) => explicit.target === `${pkg}.${simple}`);
  return imports.some((decl) => decl.form === "wildcard" && packages.includes(decl.target));
}

/** True for a fully qualified name written in source (`io.kotest.core.spec.style.FunSpec`). */
export function isQualified(written: string): boolean {
  return written.includes(".");
}
