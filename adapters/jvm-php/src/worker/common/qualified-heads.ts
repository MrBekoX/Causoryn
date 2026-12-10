/**
 * The first segment of a qualified name that a framework annotation is written with (`org` of `org.springframework.web.bind.annotation.GetMapping`).
 *
 * A qualified name is read as a package path only when its first segment is no type in scope. Java (JLS 6.5.2, 6.4.2): the first identifier of an ambiguous name is reclassified as a
 * TypeName when a type of that name is in scope, a type obscures a package of the same name, and the rest of the name is then a member of that type. Kotlin (specification, Scopes
 * and identifiers, Linked scopes): the first segment of a qualified name is looked up as a classifier, a package comes after it. A route or a test that is `verified` because a
 * qualified annotation name equals the framework's is `heuristic` when such a type is in scope where the annotation is written: declared in the file, imported by name, or a type
 * of the request that the name binds (`SymbolIndex.resolveTypeName`: a package type, a type of an import on demand of the request). A type that only a library import on demand
 * could supply is not known to the worker, as for every other name that a library may supply.
 *
 * Java: the answer is per annotated declaration, not per file. A member type is in scope in the whole body of the class that declares it (JLS 6.3), and a class inherits the member
 * types of its supertypes (JLS 8.5), so the head is also read in the body of the type that holds the annotated member and of every type that encloses it: a member type that one of
 * them declares or inherits (through any chain of supertypes of the request) is a type in scope, and so is the member type that a supertype outside the request may declare (the
 * binding is `open`; `SymbolIndex.resolveTypeNameInside`). Kotlin keeps the answer of the file: a type that a supertype only inherits is an accepted residual there.
 */
import type { OutlineFile, RouteDecl, TestDecl } from "../types.js";
import type { SymbolEntry, SymbolIndex } from "./symbols.js";

/** The reason an edge or fact carries when its qualified annotation name may start with a type. */
export const QUALIFIED_HEAD_REASON = "the first segment of the qualified annotation name is also the name of a type in scope, so the name may be a member path of that type and not the package of the framework";

/** What is known of the type names of one file: the names it declares, the names its single-type imports introduce, and the answer for each head asked so far. */
interface FileHeads {
  readonly declared: ReadonlySet<string>;
  readonly imported: ReadonlySet<string>;
  readonly answers: Map<string, boolean>;
}

/** The answers for the holders of one file, by the holder and the head, asked once each (the memo is linear in the holders of the file times the distinct heads it asks about). */
const HOLDER_ANSWERS = new WeakMap<SymbolIndex, WeakMap<OutlineFile, Map<string, boolean>>>();

/** The heads of each file of each index: a file is read once, a head is answered once (a route or a test asks for its own head, and a class can have thousands of them). */
const HEADS = new WeakMap<SymbolIndex, WeakMap<OutlineFile, FileHeads>>();

function headsOf(index: SymbolIndex, file: OutlineFile): FileHeads {
  let files = HEADS.get(index);
  if (files === undefined) HEADS.set(index, (files = new WeakMap()));
  let heads = files.get(file);
  if (heads === undefined) {
    const declared = new Set<string>();
    for (const symbol of file.symbols) if (symbol.kind === "Class" || symbol.kind === "Interface") declared.add(symbol.name);
    const imported = new Set<string>();
    for (const decl of file.imports) {
      if (decl.form !== "type") continue;
      imported.add(decl.alias ?? decl.target.slice(decl.target.lastIndexOf(".") + 1));
    }
    files.set(file, (heads = { declared, imported, answers: new Map() }));
  }
  return heads;
}

/** True when a type named `head` is in scope where an annotation of `file` is written. `holder` is the qualified name of the type that holds the annotated declaration (Java). */
export function headIsType(index: SymbolIndex, file: OutlineFile, head: string, holder?: string): boolean {
  if (fileHeadIsType(index, file, head)) return true;
  if (holder === undefined || file.language !== "java") return false;
  let files = HOLDER_ANSWERS.get(index);
  if (files === undefined) HOLDER_ANSWERS.set(index, (files = new WeakMap()));
  let answers = files.get(file);
  if (answers === undefined) files.set(file, (answers = new Map()));
  const key = `${holder}\u0000${head}`;
  const known = answers.get(key);
  if (known !== undefined) return known;
  const entry = index.entryOf(file.path, holder);
  // A holder that the index does not know is read as the file is: the answer of the file stands.
  const resolved = entry === undefined ? undefined : index.resolveTypeNameInside(entry, head);
  const answer = resolved !== undefined && (resolved.kind !== "external" || resolved.open === true);
  answers.set(key, answer);
  return answer;
}

/** The answer for the whole file: a type that the file declares or imports by name, or a type of the request that the name binds from the top of the file. */
function fileHeadIsType(index: SymbolIndex, file: OutlineFile, head: string): boolean {
  const heads = headsOf(index, file);
  const known = heads.answers.get(head);
  if (known !== undefined) return known;
  let answer = heads.declared.has(head) || heads.imported.has(head);
  if (!answer) {
    const scope: SymbolEntry = { file, symbol: { kind: "Function", qualifiedName: "", name: "", span: { startLine: 1, endLine: 1 } } };
    answer = index.resolveTypeName(scope, head).kind !== "external";
  }
  heads.answers.set(head, answer);
  return answer;
}

/** The qualified name of the type that holds the declaration `qualifiedName` of `file`, when it is a member of one. */
function holderOf(index: SymbolIndex, file: OutlineFile, qualifiedName: string | undefined): string | undefined {
  if (qualifiedName === undefined) return undefined;
  const entry = index.entryOf(file.path, qualifiedName);
  if (entry === undefined) return undefined;
  return entry.symbol.kind === "Class" || entry.symbol.kind === "Interface" ? entry.symbol.qualifiedName : entry.symbol.parent;
}

/** The route `route` of `file`, `heuristic` when a qualified annotation name that proved it starts with a type in scope. */
export function routeWithHeads(index: SymbolIndex, file: OutlineFile, route: RouteDecl): RouteDecl {
  if (route.classification !== "verified" || route.qualifiedHeads === undefined) return route;
  const holder = route.handler?.kind === "symbol" ? holderOf(index, file, route.handler.qualifiedName) : undefined;
  return route.qualifiedHeads.some((head) => headIsType(index, file, head, holder)) ? { ...route, classification: "heuristic" } : route;
}

/** The test `test` of `file`, `heuristic` when the qualified annotation name that proved it starts with a type in scope. */
export function testWithHead(index: SymbolIndex, file: OutlineFile, test: TestDecl): TestDecl {
  if (test.classification !== "verified" || test.qualifiedHead === undefined) return test;
  return headIsType(index, file, test.qualifiedHead, holderOf(index, file, test.qualifiedName)) ? { ...test, classification: "heuristic" } : test;
}
