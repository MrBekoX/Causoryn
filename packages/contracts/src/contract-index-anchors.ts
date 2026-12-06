import {
  HANDLER_NODE_KINDS,
  symbolKey,
  type ContractIndexSourceFile,
  type ContractIndexSymbol,
} from "@causoryn/domain/ports";

import { scanServiceAnchors } from "./anchor-scan.js";
import { maskComments } from "./contract-index-comments.js";
import { compareStrings } from "./order.js";
import type { ServiceAnchor } from "./types.js";

/**
 * Producer / consumer anchors for the index-time contract layer (WP7b).
 *
 * The request-time scanner (`scanServiceAnchors`) is a line scanner; at index time it runs over
 * every source file of the workspace, so the layer adds the precision guards that a whole
 * repository needs:
 *
 * - Test files are skipped: a test that publishes to a topic is not the service that does.
 * - Whole-line comments are masked first (`maskComments`): a TODO or a JSDoc line that mentions
 *   `publish("topic")` is documentation, not a publisher.
 * - A Python `from <module> import ...` line is an import, not a table access; it is dropped.
 * - A table anchor whose line carries no SQL statement keyword (`SELECT`, `INSERT`, `UPDATE`,
 *   `DELETE`, `MERGE`) is "weak": prose and comments mention `from orders` too. A weak anchor
 *   can still link to a contract, but only as `heuristic`, never `verified`.
 *
 * Each anchor is attached to the innermost enclosing `Function` / `Method` / `Handler` of the
 * graph (smallest declaration span that contains the line), else to the `File` node. An anchor
 * with no node to attach to is dropped: an edge needs a real endpoint.
 */

export interface AttachedAnchors {
  /** Anchors that can produce `verified` edges (symbol = {@link symbolKey} of the attach point). */
  readonly strong: readonly ServiceAnchor[];
  /** Table anchors without a SQL statement keyword (at most `heuristic`). */
  readonly weak: readonly ServiceAnchor[];
  readonly anchorCount: number;
  /** true when the anchor cap stopped the scan (later files or lines were not scanned). */
  readonly truncated: boolean;
}

const TEST_DIRECTORIES: ReadonlySet<string> = new Set([
  "test",
  "tests",
  "__tests__",
  "__mocks__",
  "spec",
  "specs",
  "e2e",
  "fixtures",
  "testdata",
]);

/** Matched against the lower-cased base name. */
const TEST_FILE_PATTERNS: readonly RegExp[] = [
  /\.(?:test|spec)\.[a-z0-9]+$/u,
  /_test\.(?:go|py|rs)$/u,
  /^test_[^/]*\.py$/u,
];

/**
 * JVM/.NET/PHPUnit naming (`OrderTest.cs`, `OrderTests.java`, `Tests.kt`, `OrderTest.php`): matched
 * against the ORIGINAL case so the capital `T` is the word boundary; `Latest.cs`, `Contest.java`,
 * `Protest.kt` and `Latest.php` merely end in "test" and are production files. Only the extension
 * is compared case-insensitively (the index analyzes `.PHP` files too).
 */
const CAMEL_CASE_TEST_FILE = /Tests?\.(?:cs|java|kt|php)$/u;
const FILE_EXTENSION = /\.[^.]*$/u;

const PYTHON_IMPORT_LINE = /^[ \t]*from[ \t]+[\w.]+[ \t]+import\b/iu;
const SQL_STATEMENT_KEYWORD = /\b(?:select|insert|update|delete|merge)\b/iu;

/** True for source files that belong to a test suite (directory or file-name conventions). */
export function isTestSourcePath(relativePath: string): boolean {
  const original = relativePath.replaceAll("\\", "/").split("/");
  const segments = original.map((segment) => segment.toLowerCase());
  const base = segments[segments.length - 1] ?? "";
  if (segments.slice(0, -1).some((segment) => TEST_DIRECTORIES.has(segment))) return true;
  return (
    TEST_FILE_PATTERNS.some((pattern) => pattern.test(base)) ||
    CAMEL_CASE_TEST_FILE.test(
      (original[original.length - 1] ?? "").replace(FILE_EXTENSION, (extension) => extension.toLowerCase()),
    )
  );
}

export interface SymbolsOfFile {
  readonly file?: ContractIndexSymbol;
  readonly declarations: readonly ContractIndexSymbol[];
}

export function groupSymbolsByFile(symbols: readonly ContractIndexSymbol[]): Map<string, SymbolsOfFile> {
  const files = new Map<string, { file?: ContractIndexSymbol; declarations: ContractIndexSymbol[] }>();
  for (const symbol of symbols) {
    const path = symbol.ref.relativePath;
    if (path === undefined) continue;
    let entry = files.get(path);
    if (entry === undefined) {
      entry = { declarations: [] };
      files.set(path, entry);
    }
    if (symbol.ref.kind === "File") {
      // Several File symbols for one path are not expected; the smaller key wins, whatever the input order.
      if (entry.file === undefined || compareStrings(symbolKey(symbol.ref), symbolKey(entry.file.ref)) < 0) {
        entry.file = symbol;
      }
    } else if (HANDLER_NODE_KINDS.has(symbol.ref.kind)) {
      entry.declarations.push(symbol);
    }
  }
  return files;
}

interface RankedDeclaration {
  readonly symbol: ContractIndexSymbol;
  readonly key: string;
  readonly span: number;
}

/** Smaller span first, then the smaller {@link symbolKey}: the declaration that is "more inner". */
function compareRanked(a: RankedDeclaration, b: RankedDeclaration): number {
  return a.span - b.span || compareStrings(a.key, b.key);
}

/** Binary min-heap of declarations by {@link compareRanked}; the top is the innermost one. */
class InnermostHeap {
  private readonly items: RankedDeclaration[] = [];

  top(): RankedDeclaration | undefined {
    return this.items[0];
  }

  push(item: RankedDeclaration): void {
    const items = this.items;
    let child = items.length;
    items.push(item);
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (compareRanked(item, items[parent] as RankedDeclaration) >= 0) break;
      items[child] = items[parent] as RankedDeclaration;
      child = parent;
    }
    items[child] = item;
  }

  pop(): void {
    const items = this.items;
    const last = items.pop();
    if (last === undefined || items.length === 0) return;
    let parent = 0;
    for (;;) {
      let child = 2 * parent + 1;
      if (child >= items.length) break;
      if (child + 1 < items.length && compareRanked(items[child + 1] as RankedDeclaration, items[child] as RankedDeclaration) < 0) {
        child += 1;
      }
      if (compareRanked(items[child] as RankedDeclaration, last) >= 0) break;
      items[parent] = items[child] as RankedDeclaration;
      parent = child;
    }
    items[parent] = last;
  }
}

/**
 * The attach point of each of `lines` (distinct line numbers): the innermost `Function` / `Method`
 * / `Handler` containing the line (smallest span, then the smaller symbol key), else the file's
 * `File` symbol. A sweep over the declarations sorted by start line and the lines in ascending
 * order, O((declarations + lines) log declarations) instead of one scan of every declaration per
 * line (review R2-C2); a declaration that ended before the current line is dropped lazily when it
 * reaches the top of the heap. The result equals the exhaustive scan.
 */
export function attachPoints(entry: SymbolsOfFile, lines: readonly number[]): Map<number, ContractIndexSymbol | undefined> {
  const declarations: RankedDeclaration[] = [];
  for (const symbol of entry.declarations) {
    if (symbol.startLine > symbol.endLine) continue; // contains no line
    declarations.push({ symbol, key: symbolKey(symbol.ref), span: symbol.endLine - symbol.startLine });
  }
  declarations.sort((a, b) => a.symbol.startLine - b.symbol.startLine);
  const ascending = [...lines].sort((a, b) => a - b);
  const heap = new InnermostHeap();
  const attach = new Map<number, ContractIndexSymbol | undefined>();
  let next = 0;
  for (const line of ascending) {
    while (next < declarations.length && (declarations[next] as RankedDeclaration).symbol.startLine <= line) {
      heap.push(declarations[next] as RankedDeclaration);
      next += 1;
    }
    let top = heap.top();
    while (top !== undefined && top.symbol.endLine < line) {
      heap.pop();
      top = heap.top();
    }
    attach.set(line, top?.symbol ?? entry.file);
  }
  return attach;
}

export function collectAttachedAnchors(
  sourceFiles: readonly ContractIndexSourceFile[],
  symbols: readonly ContractIndexSymbol[],
  maxAnchors: number,
): AttachedAnchors {
  const symbolsByFile = groupSymbolsByFile(symbols);
  const strong: ServiceAnchor[] = [];
  const weak: ServiceAnchor[] = [];
  let truncated = false;

  const files = [...sourceFiles].sort((a, b) => compareStrings(a.relativePath, b.relativePath));
  for (const file of files) {
    if (isTestSourcePath(file.relativePath)) continue;
    const entry = symbolsByFile.get(file.relativePath);
    if (entry === undefined) continue;
    if (strong.length + weak.length >= maxAnchors) {
      truncated = true;
      break;
    }
    const lines = file.text.split(/\r?\n/u);
    const masked = maskComments(file.relativePath, file.text);
    const scanned = scanServiceAnchors(file.relativePath, masked, file.relativePath);
    if (scanned.length === 0) continue;
    const attachByLine = attachPoints(entry, [...new Set(scanned.map((anchor) => anchor.evidence.startLine))]);
    for (const anchor of scanned) {
      if (strong.length + weak.length >= maxAnchors) {
        truncated = true;
        break;
      }
      const line = anchor.evidence.startLine;
      const lineText = lines[line - 1] ?? "";
      if (anchor.anchorKind === "table" && PYTHON_IMPORT_LINE.test(lineText)) continue;
      const attach = attachByLine.get(line);
      if (attach === undefined) continue;
      const attached: ServiceAnchor = { ...anchor, symbol: symbolKey(attach.ref) };
      if (anchor.anchorKind === "table" && !SQL_STATEMENT_KEYWORD.test(lineText)) {
        weak.push(attached);
      } else {
        strong.push(attached);
      }
    }
  }
  return { strong, weak, anchorCount: strong.length + weak.length, truncated };
}
