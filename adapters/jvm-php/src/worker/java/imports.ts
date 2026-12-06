/**
 * The package declaration and the import declarations of a file. Static imports name a type and a
 * member (or `*`); an import with an asterisk names a package or a type whose nested types are
 * imported. Imports inside comments or strings never reach here: the walk does not enter them.
 */
import type { ImportDecl, TreeCursorLike } from "../types.js";
import { eachChild, scopedName } from "./syntax.js";

/** The package name of the `package_declaration` under `cursor`, or `undefined` when unreadable. */
export function readPackage(cursor: TreeCursorLike): string | undefined {
  let name: string | undefined;
  eachChild(cursor, (child) => {
    if (child.nodeType !== "scoped_identifier" && child.nodeType !== "identifier") return true;
    name = scopedName(child.currentNode);
    return false;
  });
  return name;
}

/** The import of the `import_declaration` under `cursor`, or `undefined` when its name is unreadable. */
export function readImport(cursor: TreeCursorLike): ImportDecl | undefined {
  let isStatic = false;
  let wildcard = false;
  let name: string | undefined;
  eachChild(cursor, (child) => {
    switch (child.nodeType) {
      case "static":
        isStatic = true;
        break;
      case "asterisk":
        wildcard = true;
        break;
      case "scoped_identifier":
      case "identifier":
        name = scopedName(child.currentNode);
        break;
      default:
        break;
    }
  });
  if (name === undefined) return undefined;
  const line = cursor.startPosition.row + 1;
  if (isStatic) {
    if (wildcard) return { form: "static", target: name, member: "*", line };
    const cut = name.lastIndexOf(".");
    if (cut < 0) return undefined;
    return { form: "static", target: name.slice(0, cut), member: name.slice(cut + 1), line };
  }
  return { form: wildcard ? "wildcard" : "type", target: name, line };
}
