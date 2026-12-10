/**
 * Unknown parts of a file. A reader that stops before the end of what it should read (a scan cut by a flood of comments, a walk that skipped a subtree), or that cannot trust its
 * own tokens (a Java unicode escape that changes them), leaves a part of the file unknown. An unknown part is a state, never a value: it is neither "no declaration here" nor a
 * declaration as misread. A file with such a part is `unreadable`:
 * - every call of the file is capped with the damaged reason (the call itself may be misread);
 * - every type of the file is open (`membersCut`): a call that reaches a member through such a type is not proven, because the type may hold members that were not read;
 * - every name that the file declares is an unread name: a call of that name is capped wherever it is written (a function that no type holds is found by name, and a hidden
 *   declaration may be named like a read one).
 * A single declaration whose header is damaged or cut is a smaller case: its name is a damaged (`damagedNames`) or an unread name (`unreadNames`) and its owner is open, the rest of the file is unaffected.
 */
import type { OutlineFile } from "../types.js";

/** Most names kept for an unreadable file; past it the file keeps the names it has, and its types stay open. */
const MAX_DAMAGED_NAMES = 100_000;

/** The outline `outline` as an unreadable file (see the header of this module). */
export function markUnreadable(outline: OutlineFile): OutlineFile {
  if (outline.unreadable === true) return outline;
  const names = new Set(outline.unreadNames ?? []);
  for (const symbol of outline.symbols) {
    if (names.size >= MAX_DAMAGED_NAMES) break;
    names.add(symbol.name);
  }
  return {
    ...outline,
    unreadable: true,
    unreadNames: [...names],
    symbols: outline.symbols.map((symbol) => (symbol.kind === "Class" || symbol.kind === "Interface" ? { ...symbol, membersCut: true as const } : symbol)),
  };
}
