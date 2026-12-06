/**
 * Minimal, bounded TOML reader for the manifest subset the dependency insight needs
 * (`pyproject.toml`, `Cargo.toml`): tables, dotted keys, arrays of tables, strings (basic,
 * literal, multi-line), numbers, booleans, arrays and inline tables. It never throws:
 * unparsable statements become warnings and are skipped. Dates and exotic forms are kept as
 * their raw text. No dependency, no regex with nested quantifiers (linear scanning only).
 */

export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

export interface TomlParseResult {
  readonly table: TomlTable;
  readonly warnings: readonly string[];
}

const MAX_STATEMENTS = 20_000;
const MAX_DEPTH = 16;

class Cursor {
  index = 0;
  constructor(readonly text: string) {}
  peek(): string {
    return this.text.charAt(this.index);
  }
  startsWith(prefix: string): boolean {
    return this.text.startsWith(prefix, this.index);
  }
  skipSpace(multiline: boolean): void {
    for (;;) {
      const char = this.peek();
      if (char === " " || char === "\t" || (multiline && (char === "\n" || char === "\r"))) {
        this.index += 1;
      } else if (multiline && char === "#") {
        while (this.index < this.text.length && this.peek() !== "\n") this.index += 1;
      } else {
        return;
      }
    }
  }
  done(): boolean {
    return this.index >= this.text.length;
  }
}

function readString(cursor: Cursor): string | undefined {
  const quote = cursor.peek();
  const triple = cursor.startsWith(quote.repeat(3));
  const delimiter = triple ? quote.repeat(3) : quote;
  cursor.index += delimiter.length;
  if (triple && (cursor.peek() === "\n" || cursor.startsWith("\r\n"))) {
    cursor.index += cursor.peek() === "\r" ? 2 : 1;
  }
  let out = "";
  while (!cursor.done()) {
    if (cursor.startsWith(delimiter)) {
      cursor.index += delimiter.length;
      return out;
    }
    const char = cursor.peek();
    if (!triple && char === "\n") return undefined;
    if (quote === '"' && char === "\\") {
      const next = cursor.text.charAt(cursor.index + 1);
      const mapped: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
      out += mapped[next] ?? next;
      cursor.index += 2;
      continue;
    }
    out += char;
    cursor.index += 1;
  }
  return undefined;
}

function readBare(cursor: Cursor): string {
  const start = cursor.index;
  while (!cursor.done()) {
    const char = cursor.peek();
    if (char === "," || char === "]" || char === "}" || char === "\n" || char === "\r" || char === "#") break;
    cursor.index += 1;
  }
  return cursor.text.slice(start, cursor.index).trim();
}

function parseKeyPath(cursor: Cursor): string[] | undefined {
  const parts: string[] = [];
  for (;;) {
    cursor.skipSpace(false);
    const char = cursor.peek();
    if (char === '"' || char === "'") {
      const value = readString(cursor);
      if (value === undefined) return undefined;
      parts.push(value);
    } else {
      const start = cursor.index;
      while (/[A-Za-z0-9_-]/.test(cursor.peek())) cursor.index += 1;
      if (cursor.index === start) return undefined;
      parts.push(cursor.text.slice(start, cursor.index));
    }
    cursor.skipSpace(false);
    if (cursor.peek() === ".") {
      cursor.index += 1;
      continue;
    }
    return parts;
  }
}

function parseValue(cursor: Cursor, depth: number): TomlValue | undefined {
  if (depth > MAX_DEPTH) return undefined;
  cursor.skipSpace(false);
  const char = cursor.peek();
  if (char === '"' || char === "'") return readString(cursor);
  if (char === "[") {
    cursor.index += 1;
    const items: TomlValue[] = [];
    for (;;) {
      cursor.skipSpace(true);
      if (cursor.peek() === "]") {
        cursor.index += 1;
        return items;
      }
      const item = parseValue(cursor, depth + 1);
      if (item === undefined) return undefined;
      items.push(item);
      cursor.skipSpace(true);
      if (cursor.peek() === ",") cursor.index += 1;
      else if (cursor.peek() !== "]") return undefined;
    }
  }
  if (char === "{") {
    cursor.index += 1;
    const table: TomlTable = Object.create(null) as TomlTable;
    for (;;) {
      cursor.skipSpace(true);
      if (cursor.peek() === "}") {
        cursor.index += 1;
        return table;
      }
      const keyPath = parseKeyPath(cursor);
      cursor.skipSpace(false);
      if (keyPath === undefined || cursor.peek() !== "=") return undefined;
      cursor.index += 1;
      const value = parseValue(cursor, depth + 1);
      if (value === undefined) return undefined;
      assign(table, keyPath, value);
      cursor.skipSpace(true);
      if (cursor.peek() === ",") cursor.index += 1;
      else if (cursor.peek() !== "}") return undefined;
    }
  }
  const raw = readBare(cursor);
  if (raw.length === 0) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^[+-]?\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?$/.test(raw)) return Number(raw.replace(/_/g, ""));
  return raw;
}

function childTable(parent: TomlTable, key: string): TomlTable {
  const existing = parent[key];
  if (Array.isArray(existing)) {
    const last = existing[existing.length - 1];
    if (typeof last === "object" && last !== null && !Array.isArray(last)) return last;
  } else if (typeof existing === "object" && existing !== null) {
    return existing;
  }
  const created: TomlTable = Object.create(null) as TomlTable;
  parent[key] = created;
  return created;
}

function assign(root: TomlTable, path: readonly string[], value: TomlValue): void {
  let table = root;
  for (const key of path.slice(0, -1)) table = childTable(table, key);
  const last = path[path.length - 1];
  if (last !== undefined) table[last] = value;
}

/** Splits the text into logical statements: a statement ends at a newline with balanced brackets. */
function* statements(text: string): Generator<string> {
  let depth = 0;
  let current = "";
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (char === '"' || char === "'") {
      const triple = text.startsWith(char.repeat(3), index);
      const delimiter = triple ? char.repeat(3) : char;
      let end = index + delimiter.length;
      while (end < text.length && !text.startsWith(delimiter, end)) {
        if (!triple && text.charAt(end) === "\n") break;
        end += char === '"' && text.charAt(end) === "\\" ? 2 : 1;
      }
      const stop = Math.min(text.length, end + (text.startsWith(delimiter, end) ? delimiter.length : 0));
      current += text.slice(index, stop);
      index = stop;
      continue;
    }
    if (char === "#") {
      while (index < text.length && text.charAt(index) !== "\n") index += 1;
      continue;
    }
    if (char === "[" || char === "{") depth += 1;
    if (char === "]" || char === "}") depth = Math.max(0, depth - 1);
    if (char === "\n" && depth === 0) {
      if (current.trim().length > 0) yield current;
      current = "";
    } else {
      current += char;
    }
    index += 1;
  }
  if (current.trim().length > 0) yield current;
}

/** Warnings kept per file; the rest are only counted. Warnings never echo manifest text (untrusted). */
const MAX_WARNINGS = 20;

export function parseToml(text: string): TomlParseResult {
  const root: TomlTable = Object.create(null) as TomlTable;
  const kept: string[] = [];
  let suppressed = 0;
  const warn = (message: string): void => {
    if (kept.length < MAX_WARNINGS) kept.push(message);
    else suppressed += 1;
  };
  let current = root;
  let count = 0;
  for (const statement of statements(text)) {
    count += 1;
    if (count > MAX_STATEMENTS) {
      warn("toml: statement limit reached; the rest of the file was ignored");
      break;
    }
    const cursor = new Cursor(statement.trim());
    if (cursor.startsWith("[[") || cursor.peek() === "[") {
      const isArray = cursor.startsWith("[[");
      cursor.index += isArray ? 2 : 1;
      const path = parseKeyPath(cursor);
      cursor.skipSpace(false);
      const closing = isArray ? "]]" : "]";
      if (path === undefined || !cursor.startsWith(closing)) {
        warn(`toml: unparsable table header (statement ${String(count)})`);
        continue;
      }
      let table = root;
      for (const key of path.slice(0, -1)) table = childTable(table, key);
      const last = path[path.length - 1] as string;
      if (isArray) {
        const list = Array.isArray(table[last]) ? (table[last] as TomlValue[]) : [];
        const entry: TomlTable = Object.create(null) as TomlTable;
        list.push(entry);
        table[last] = list;
        current = entry;
      } else {
        current = childTable(table, last);
      }
      continue;
    }
    const keyPath = parseKeyPath(cursor);
    cursor.skipSpace(false);
    if (keyPath === undefined || cursor.peek() !== "=") {
      warn(`toml: unparsable statement (statement ${String(count)})`);
      continue;
    }
    cursor.index += 1;
    const value = parseValue(cursor, 0);
    if (value === undefined) {
      warn(`toml: unparsable value (statement ${String(count)})`);
      continue;
    }
    assign(current, keyPath, value);
  }
  if (suppressed > 0) kept.push(`toml: ${String(suppressed)} more warning(s) suppressed`);
  return { table: root, warnings: kept };
}

export function asTable(value: TomlValue | undefined): TomlTable | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

export function asStringArray(value: TomlValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}
