/**
 * Declarations whose header the parser could not read. A tree with an `ERROR` or `MISSING` node holds a declaration that was misread, not missing: `void m(String @A ... xs)`
 * (a type annotation before `...`, JLS 8.4.1 and 9.7.4) gives a `formal_parameter` of type `String` and an `ERROR`, so the reader sees one parameter that is not variable arity.
 * A call that is outside the damaged region still binds that declaration, so its signature decides what the call binds.
 *
 * A declaration is damaged when its header (all its children but the body) has an error, or when it stands inside an `ERROR` node. Its simple name is then a damaged name (a call of
 * that name is capped wherever it is written, see `OutlineFile.damagedNames`) and the type that holds it is open (`membersCut`). A declaration whose name is not read leaves the file unreadable.
 */
import { scanKids, scanLedger } from "../extras.js";
import type { TreeNodeLike } from "../types.js";

/** Most children of a declaration that are examined for an error. */
const MAX_HEADER_CHILDREN = 512;

/** True when a child of `node` that is not a body (a node whose type is in `bodies`) has an error, or when the children could not all be examined. */
export function headerDamaged(node: TreeNodeLike, bodies: ReadonlySet<string>): boolean {
  if (!node.hasError) return false;
  const scan = scanKids(node, MAX_HEADER_CHILDREN);
  return !scan.complete || scan.kids.some((child) => !bodies.has(child.type) && child.hasError);
}

/** Records an unnamed damaged declaration: the file is unreadable (any name may be its name). */
export function unnamedDamage(): void {
  scanLedger.unreadScans += 1;
}
