/**
 * Dependency-free fail-closed TOML structural scanner and section splitter for
 * Codex `config.toml` patching (`packages/causoryn`).
 */
import { CausorynCliError } from "./types.js";

export interface TomlSection {
  /** Table header name (e.g. `mcp_servers.causoryn`), or `null` for the document preamble. */
  readonly header: string | null;
  /** Leading comment lines immediately preceding this table header. */
  readonly leadingComments: readonly string[];
  /** Header line plus body lines. */
  readonly lines: readonly string[];
  /** 1-based line of `lines[0]` in the parsed document (absent for rendered sections). */
  readonly startLine?: number;
}

export interface ParsedTomlDocument {
  readonly eol: "\n" | "\r\n";
  readonly sections: readonly TomlSection[];
}

export interface ScanState {
  inMultilineBasic: boolean;
  inMultilineLiteral: boolean;
  bracketDepth: number;
  braceDepth: number;
}

/**
 * One piece of a section body: a `key = value` assignment with all of its raw
 * lines (a value can span lines), or a single blank / comment line (`key` and `value` null).
 */
export interface SectionUnit {
  readonly lines: readonly string[];
  readonly key: string | null;
  readonly value: string | null;
  /** 1-based document line of the unit's first line. */
  readonly line: number;
}

/** Scans a single TOML line, checking quote/bracket balance and stripping trailing comments. */
export function scanTomlLine(
  line: string,
  lineNumber: number,
  state: ScanState,
): { readonly effectiveCode: string } {
  let i = 0;
  let inBasic = false;
  let inLiteral = false;
  let codeEnd = line.length;

  while (i < line.length) {
    if (state.inMultilineBasic) {
      if (line.startsWith('"""', i)) {
        state.inMultilineBasic = false;
        i += 3;
        continue;
      }
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (state.inMultilineLiteral) {
      if (line.startsWith("'''", i)) {
        state.inMultilineLiteral = false;
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    if (inBasic) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        inBasic = false;
      }
      i += 1;
      continue;
    }

    if (inLiteral) {
      if (line[i] === "'") {
        inLiteral = false;
      }
      i += 1;
      continue;
    }

    if (line.startsWith('"""', i)) {
      state.inMultilineBasic = true;
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.inMultilineLiteral = true;
      i += 3;
      continue;
    }
    const ch = line[i] ?? "";
    if (ch === '"') {
      inBasic = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      i += 1;
      continue;
    }
    if (ch === "#") {
      codeEnd = i;
      break;
    }
    if (ch === "[") {
      state.bracketDepth += 1;
    } else if (ch === "]") {
      state.bracketDepth -= 1;
      if (state.bracketDepth < 0) {
        throw new CausorynCliError(
          "cli/malformed-toml",
          `Malformed TOML (line ${String(lineNumber)}): unmatched ']' character`,
        );
      }
    } else if (ch === "{") {
      state.braceDepth += 1;
    } else if (ch === "}") {
      state.braceDepth -= 1;
      if (state.braceDepth < 0) {
        throw new CausorynCliError(
          "cli/malformed-toml",
          `Malformed TOML (line ${String(lineNumber)}): unmatched '}' character`,
        );
      }
    }
    i += 1;
  }

  if (inBasic || inLiteral) {
    throw new CausorynCliError(
      "cli/malformed-toml",
      `Malformed TOML (line ${String(lineNumber)}): unterminated string quote`,
    );
  }

  return { effectiveCode: line.slice(0, codeEnd).trim() };
}

function parseTableHeaderCode(effectiveCode: string, lineNumber: number): string | null {
  if (!effectiveCode.startsWith("[")) {
    return null;
  }
  if (effectiveCode.startsWith("[[")) {
    if (!effectiveCode.endsWith("]]")) {
      throw new CausorynCliError(
        "cli/malformed-toml",
        `Malformed TOML (line ${String(lineNumber)}): unterminated array-of-tables header`,
      );
    }
    const inner = effectiveCode.slice(2, -2).trim();
    if (inner.length === 0 || inner.includes("[") || inner.includes("]")) {
      throw new CausorynCliError(
        "cli/malformed-toml",
        `Malformed TOML (line ${String(lineNumber)}): invalid array-of-tables header`,
      );
    }
    return `[${inner}]`;
  }

  if (!effectiveCode.endsWith("]")) {
    throw new CausorynCliError(
      "cli/malformed-toml",
      `Malformed TOML (line ${String(lineNumber)}): unterminated table header`,
    );
  }
  const inner = effectiveCode.slice(1, -1).trim();
  if (inner.length === 0 || inner.includes("[") || inner.includes("]")) {
    throw new CausorynCliError(
      "cli/malformed-toml",
      `Malformed TOML (line ${String(lineNumber)}): invalid table header`,
    );
  }
  return inner;
}

export function findTopLevelEquals(code: string): number {
  let inBasic = false;
  let inLiteral = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i] ?? "";
    if (inBasic) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      continue;
    }
    if (ch === "=") return i;
  }
  return -1;
}

/** Splits `text` on top-level `separator` characters (outside strings, arrays and inline tables). */
export function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inBasic = false;
  let inLiteral = false;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (inBasic) {
      current += ch;
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        current += text[i] ?? "";
      } else if (ch === '"') {
        inBasic = false;
      }
      continue;
    }
    if (inLiteral) {
      current += ch;
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
    } else if (ch === "'") {
      inLiteral = true;
    } else if (ch === "[" || ch === "{") {
      depth += 1;
    } else if (ch === "]" || ch === "}") {
      depth -= 1;
    } else if (ch === separator && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

export function parseTomlDocument(rawToml: string): ParsedTomlDocument {
  const withoutBom = rawToml.startsWith("\uFEFF") ? rawToml.slice(1) : rawToml;
  const eol: "\n" | "\r\n" = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const rawLines = withoutBom.length === 0 ? [] : withoutBom.split(/\r?\n/);

  const state: ScanState = {
    inMultilineBasic: false,
    inMultilineLiteral: false,
    bracketDepth: 0,
    braceDepth: 0,
  };

  interface RawSectionBuilder {
    header: string | null;
    lines: string[];
    startLine: number;
  }

  const builders: RawSectionBuilder[] = [{ header: null, lines: [], startLine: 1 }];
  const seenStandardTables = new Set<string>();

  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const line = rawLines[idx] ?? "";
    const lineNumber = idx + 1;
    const wasContinuation =
      state.inMultilineBasic ||
      state.inMultilineLiteral ||
      state.bracketDepth > 0 ||
      state.braceDepth > 0;

    const { effectiveCode } = scanTomlLine(line, lineNumber, state);
    const currentBuilder = builders[builders.length - 1];
    if (currentBuilder === undefined) {
      throw new CausorynCliError("cli/malformed-toml", "Internal TOML parser error");
    }

    if (wasContinuation || effectiveCode.length === 0) {
      currentBuilder.lines.push(line);
      continue;
    }

    if (effectiveCode.startsWith("[")) {
      if (state.bracketDepth !== 0 || state.braceDepth !== 0) {
        throw new CausorynCliError(
          "cli/malformed-toml",
          `Malformed TOML (line ${String(lineNumber)}): unbalanced table header`,
        );
      }
      const header = parseTableHeaderCode(effectiveCode, lineNumber);
      if (header !== null && !header.startsWith("[")) {
        if (seenStandardTables.has(header)) {
          throw new CausorynCliError(
            "cli/malformed-toml",
            `Malformed TOML (line ${String(lineNumber)}): duplicate table header [${header}]`,
          );
        }
        seenStandardTables.add(header);
      }
      builders.push({ header, lines: [line], startLine: lineNumber });
      continue;
    }

    const eqIdx = findTopLevelEquals(effectiveCode);
    if (eqIdx <= 0) {
      throw new CausorynCliError(
        "cli/malformed-toml",
        `Malformed TOML (line ${String(lineNumber)}): expected a key = value assignment`,
      );
    }
    const keyPart = effectiveCode.slice(0, eqIdx).trim();
    const valuePart = effectiveCode.slice(eqIdx + 1).trim();
    if (
      keyPart.length === 0 ||
      (valuePart.length === 0 && !state.inMultilineBasic && !state.inMultilineLiteral)
    ) {
      throw new CausorynCliError(
        "cli/malformed-toml",
        `Malformed TOML (line ${String(lineNumber)}): missing key or value`,
      );
    }

    currentBuilder.lines.push(line);
  }

  if (
    state.inMultilineBasic ||
    state.inMultilineLiteral ||
    state.bracketDepth !== 0 ||
    state.braceDepth !== 0
  ) {
    throw new CausorynCliError(
      "cli/malformed-toml",
      "Malformed TOML: unterminated multi-line value, array, or inline table at end of file",
    );
  }

  const sections: TomlSection[] = [];
  let pendingLeadingComments: string[] = [];

  for (let bIdx = 0; bIdx < builders.length; bIdx += 1) {
    const builder = builders[bIdx];
    if (builder === undefined) continue;
    const myLeading = pendingLeadingComments;
    pendingLeadingComments = [];

    const hasNextTable = bIdx + 1 < builders.length;
    const bodyLines = [...builder.lines];

    if (hasNextTable && bodyLines.length > 0) {
      const minKeep = builder.header === null ? 0 : 1;
      const detached: string[] = [];
      while (bodyLines.length > minKeep) {
        const tail = bodyLines[bodyLines.length - 1] ?? "";
        if (tail.trim().startsWith("#")) {
          detached.unshift(tail);
          bodyLines.pop();
        } else {
          break;
        }
      }
      if (detached.length > 0) {
        const prev = bodyLines[bodyLines.length - 1];
        if (prev === undefined || prev.trim().length === 0) {
          pendingLeadingComments = detached;
        } else {
          bodyLines.push(...detached);
        }
      }
    }

    sections.push({
      header: builder.header,
      leadingComments: myLeading,
      lines: bodyLines,
      startLine: builder.startLine,
    });
  }

  return { eol, sections };
}

/** Splits a section body (header line skipped) into assignments and blank / comment lines. */
export function splitSectionUnits(section: TomlSection): SectionUnit[] {
  const state: ScanState = {
    inMultilineBasic: false,
    inMultilineLiteral: false,
    bracketDepth: 0,
    braceDepth: 0,
  };
  const units: SectionUnit[] = [];
  let pending: { lines: string[]; code: string; line: number } | null = null;
  const firstLine = section.startLine ?? 1;

  for (let i = 1; i < section.lines.length; i += 1) {
    const line = section.lines[i] ?? "";
    const lineNumber = firstLine + i;
    const { effectiveCode } = scanTomlLine(line, lineNumber, state);
    const open =
      state.inMultilineBasic ||
      state.inMultilineLiteral ||
      state.bracketDepth > 0 ||
      state.braceDepth > 0;
    if (pending === null) {
      if (effectiveCode.length === 0 && !open) {
        units.push({ lines: [line], key: null, value: null, line: lineNumber });
        continue;
      }
      pending = { lines: [line], code: effectiveCode, line: lineNumber };
    } else {
      pending.lines.push(line);
      if (effectiveCode.length > 0) {
        pending.code = `${pending.code} ${effectiveCode}`;
      }
    }
    if (open) continue;

    const eqIdx = findTopLevelEquals(pending.code);
    units.push({
      lines: pending.lines,
      key: eqIdx > 0 ? pending.code.slice(0, eqIdx).trim() : null,
      value: eqIdx > 0 ? pending.code.slice(eqIdx + 1).trim() : null,
      line: pending.line,
    });
    pending = null;
  }
  if (pending !== null) {
    units.push({ lines: pending.lines, key: null, value: null, line: pending.line });
  }
  return units;
}

/** Calls `onAssignment` for every top-level `key = value` of a section body. */
export function forEachSectionAssignment(
  section: TomlSection,
  onAssignment: (key: string, value: string, line: number) => void,
): void {
  for (const unit of splitSectionUnits(section)) {
    if (unit.key !== null && unit.value !== null) {
      onAssignment(unit.key, unit.value, unit.line);
    }
  }
}
