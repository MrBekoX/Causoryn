/**
 * IMPORTS edges, from the file of an import to the file that declares what it imports. A name
 * outside the request is an `UnknownExternal` node (heuristic); a name that a package of the
 * request should contain but does not is unresolved and warned about; a wildcard import links only
 * to files whose declarations the importing file refers to by simple name.
 */
import type { ResponseBuilder } from "../facts.js";
import { boundedName, referenceKey } from "../names.js";
import type { ImportDecl, OutlineFile } from "../types.js";
import { edgeFact, externalRef } from "./edge-fact.js";
import { importedKind } from "./top-level-table.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

function fileRef(file: OutlineFile): { readonly kind: "File"; readonly qualifiedName: string; readonly relativePath: string } {
  return { kind: "File", qualifiedName: file.path, relativePath: file.path };
}

/** Most names that a namespace import lists as the candidates of one file. */
const MAX_LISTED_NAMES = 16;

/** Most files that one PHP namespace import links (the namespace and the ones below it). */
const MAX_NAMESPACE_IMPORT_FILES = 256;

function parentOf(index: SymbolIndex, target: string): string {
  const cut = target.lastIndexOf(index.settings.separator);
  return cut < 0 ? "" : target.slice(0, cut);
}

/**
 * The declaration an import names. In a language whose names ignore ASCII case (PHP) the lookup follows the kind of the import: `use` names a class, interface or trait,
 * `use function` a function, both found with the case folded (manual, Namespaces, Name resolution rules); `use const` keeps the case of the constant.
 */
function declaredBy(index: SymbolIndex, decl: ImportDecl): SymbolEntry | undefined {
  if (index.settings.foldNames !== true || decl.importKind === "const") return index.lookup(decl.target)[0];
  return (decl.importKind === "function" ? index.lookupFunctions(decl.target) : index.lookupTypes(decl.target))[0];
}

/** Emits the IMPORTS edges of every file of the request. */
export function emitImportEdges(index: SymbolIndex, builder: ResponseBuilder): void {
  for (const file of index.files) {
    if (builder.isTruncated || builder.isStopped) return;
    // An import statement written twice says nothing new; each distinct one is evaluated once.
    const seen = new Set<string>();
    // The names the file refers to, built once and only when a wildcard import needs them.
    let referenced: ReadonlySet<string> | undefined;
    const referencedNames = (): ReadonlySet<string> => (referenced ??= new Set(file.referencedNames));
    for (const decl of file.imports) {
      // A file may hold a very large number of imports: the deadline is asked for each of them.
      if (builder.isTruncated || builder.isStopped) return;
      const key = [decl.form, decl.target, decl.member ?? "", decl.alias ?? "", decl.dynamic === true ? 1 : 0].join("\u0000");
      if (decl.dynamic !== true && seen.has(key)) continue;
      seen.add(key);
      emitImport(index, builder, file, decl, referencedNames);
    }
  }
}

function emitImport(index: SymbolIndex, builder: ResponseBuilder, file: OutlineFile, decl: ImportDecl, referencedNames: () => ReadonlySet<string>): void {
  const from = fileRef(file);
  const position = { file, startLine: decl.line, endLine: decl.line };
  const link = (target: OutlineFile, resolution: "verified" | "heuristic", detail: string, candidates?: string[]): void => {
    if (target.path === file.path) return;
    builder.addEdge(
      edgeFact("IMPORTS", from, fileRef(target), resolution, position, detail, {
        ...(candidates === undefined
          ? {}
          : { ambiguity: { candidates, reason: "a wildcard or namespace import does not say which file a simple name comes from" } }),
      }),
    );
  };
  const external = (name: string, resolution: "heuristic" | "unresolved", detail: string): void => {
    builder.addEdge(
      edgeFact("IMPORTS", from, externalRef(name), resolution, position, detail, {
        ...(resolution === "heuristic"
          ? { ambiguity: { candidates: [boundedName(name)], reason: "the import is not declared in the request" } }
          : {}),
      }),
    );
  };

  /**
   * The files of the namespace that declare a name that the importing file refers to: one heuristic edge each (an on-demand import does not say which file a simple name
   * comes from). A language that keeps no referenced names (PHP) links every file that declares a top-level name of the namespace, naming the first ones.
   */
  const linkFiles = (candidates: readonly OutlineFile[], anyName: boolean): number => {
    const referenced = referencedNames();
    let linked = 0;
    for (const candidate of candidates) {
      if (builder.isStopped) return linked;
      const names = candidate.symbols
        .filter((symbol) => symbol.parent === undefined && (anyName || referenced.has(symbol.name) || referenced.has(referenceKey(symbol.name))))
        .map((symbol) => symbol.name)
        .slice(0, MAX_LISTED_NAMES);
      if (names.length === 0) continue;
      link(candidate, "heuristic", "the file declares a name the importing file refers to", [...new Set(names)].sort());
      linked += 1;
    }
    return linked;
  };
  const linkNamespace = (namespace: string): void => {
    linkFiles(index.filesOfNamespace(namespace), false);
  };
  /**
   * PHP: the files of a namespace and of the namespaces below it, found with the case of the names folded. `use Lib;` followed by `Lib\Sub\K` names a class of a namespace
   * below `Lib`, so a namespace that only has sub-namespaces is a namespace of the request too. The rule is the on-demand one: one heuristic edge to each file that declares a name
   * (a namespace does not say which file a name comes from), at most `MAX_NAMESPACE_IMPORT_FILES`, and a warning when more files lie in the tree. A tree in which no file
   * declares a name gets the external edge, so the import is never silent.
   */
  const linkNamespaceTree = (target: string): void => {
    const tree = index.filesUnderNamespace(target, MAX_NAMESPACE_IMPORT_FILES);
    if (linkFiles(tree.files, true) === 0) external(target, "heuristic", "the namespace is part of the request but no file of it declares a name");
    if (tree.truncated) builder.addFactWarning(`${file.path}: import ${boundedName(target)} names a namespace of more than ${MAX_NAMESPACE_IMPORT_FILES} files; the later ones got no IMPORTS edge`);
  };

  switch (decl.form) {
    case "file": {
      if (decl.dynamic === true) {
        builder.addFactWarning(`${file.path}: line ${decl.line}: the include path is not a string literal; no IMPORTS edge was emitted`);
        return;
      }
      const target = index.outlineOf(decl.target);
      if (target !== undefined) {
        if (decl.bareRelative === true) {
          if (target.path !== file.path) {
            builder.addEdge(
              edgeFact("IMPORTS", from, fileRef(target), "heuristic", position, "the bare relative include path depends on include_path, script directory, or working directory", {
                ambiguity: {
                  candidates: [target.path],
                  reason: "a bare relative PHP include path is resolved at runtime via include_path, the calling script directory, and the current working directory",
                },
              }),
            );
          }
        } else {
          link(target, "verified", "the included file is part of the request");
        }
      } else external(decl.target, "heuristic", "the included file is not part of the request");
      return;
    }
    case "type": {
      const declared = declaredBy(index, decl);
      if (declared !== undefined) {
        link(declared.file, "verified", "the imported name is declared in the request");
        return;
      }
      const owner = parentOf(index, decl.target);
      // A top-level function (also an extension function), property, constant or type alias of a package
      // of the request has no node under its plain name; the file that declares it is what is imported. Where classes,
      // functions and constants are imported separately (PHP), only a declaration of the kind of the import counts.
      const declaring = owner === "" ? [] : index.filesDeclaringTopLevel(owner, index.lastSegment(decl.target), importedKind(decl, index.settings.foldNames === true));
      if (declaring.length > 0) {
        for (const target of declaring) link(target, "verified", "the imported name is declared in the request");
        return;
      }
      // PHP: `use A\B;` imports a namespace as well as a class, and `B\C` then names a class of that namespace (manual, Namespaces, Aliasing/Importing). A namespace of the
      // request is imported the way an on-demand import is: the files that declare a name the importing file refers to are linked, heuristically, and nothing is not found.
      if (index.settings.foldNames === true && decl.importKind === undefined && index.hasNamespace(decl.target)) {
        linkNamespaceTree(decl.target);
        return;
      }
      if (owner !== "" && index.hasNamespace(owner)) {
        builder.addFactWarning(`${file.path}: import ${boundedName(decl.target)} was not found in the package ${boundedName(owner)} of the request`);
        external(decl.target, "unresolved", "the package is part of the request but does not declare the name");
        return;
      }
      external(decl.target, "heuristic", "the imported name is not declared in the request");
      return;
    }
    case "static": {
      const type = index.lookupTypes(decl.target)[0];
      if (type !== undefined) {
        link(type.file, "verified", "the type of the static import is declared in the request");
        return;
      }
      const owner = parentOf(index, decl.target);
      const name = `${decl.target}.${decl.member ?? "*"}`;
      if (owner !== "" && index.hasNamespace(owner)) {
        builder.addFactWarning(`${file.path}: static import ${boundedName(name)} was not found in the package ${boundedName(owner)} of the request`);
        external(name, "unresolved", "the package is part of the request but does not declare the type");
        return;
      }
      external(name, "heuristic", "the type of the static import is not declared in the request");
      return;
    }
    case "wildcard": {
      const inset = index.filesOfNamespace(decl.target);
      if (inset.length === 0 && !index.hasNamespace(decl.target)) {
        // JLS 7.5.2: `import p.Outer.*;` imports the accessible member types of an enclosing type `p.Outer`.
        const types = index.lookupTypes(decl.target);
        if (types.length > 0) {
          const files = [...new Set(types.map((entry) => entry.file))];
          const resolution = files.length === 1 ? "verified" : "heuristic";
          for (const target of files) {
            link(target, resolution, "the type of the wildcard import is declared in the request", resolution === "heuristic" ? [decl.target] : undefined);
          }
          return;
        }
        external(`${decl.target}${index.settings.separator}*`, "heuristic", "the imported package is not part of the request");
        return;
      }
      linkNamespace(decl.target);
      return;
    }
  }
}
