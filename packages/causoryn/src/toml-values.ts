/**
 * TOML value formatting and fail-closed value/key parsers (redacted errors per
 * CWE-209: errors name the field and line, never the raw value).
 */
import { findTopLevelEquals, splitTopLevel } from "./toml-lexer.js";
import { CausorynCliError } from "./types.js";

export const CAUSORYN_TABLE = "mcp_servers.causoryn";
export const CAUSORYN_ENV_TABLE = "mcp_servers.causoryn.env";

/**
 * Where a TOML value sits: the key path and its line. Value errors name these
 * and never quote the value (CWE-209).
 */
export interface TomlValueSite {
  readonly field: string;
  readonly line: number | null;
}

/** Site for parses whose errors are caught and never reported. */
export const UNREPORTED_SITE: TomlValueSite = { field: "value", line: null };

export function tomlValueError(site: TomlValueSite, problem: string): CausorynCliError {
  const where = site.line !== null ? ` (line ${String(site.line)})` : "";
  return new CausorynCliError("cli/malformed-toml", `Malformed TOML${where}: ${site.field} ${problem}`);
}

export function formatTomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] ?? "";
    const code = value.charCodeAt(i);
    if (ch === "\\") {
      out += "\\\\";
    } else if (ch === '"') {
      out += '\\"';
    } else if (ch === "\b") {
      out += "\\b";
    } else if (ch === "\f") {
      out += "\\f";
    } else if (ch === "\n") {
      out += "\\n";
    } else if (ch === "\r") {
      out += "\\r";
    } else if (ch === "\t") {
      out += "\\t";
    } else if (code < 0x20 || code === 0x7f) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
  }
  out += '"';
  return out;
}

export function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : formatTomlBasicString(key);
}

export function unescapeTomlString(raw: string, site: TomlValueSite): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"') || trimmed.length < 2) {
    throw tomlValueError(site, "is not a valid TOML string");
  }
  const body = trimmed.slice(1, -1);
  let result = "";
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? "";
    if (ch !== "\\") {
      result += ch;
      continue;
    }
    i += 1;
    if (i >= body.length) {
      throw tomlValueError(site, "has an unterminated escape sequence");
    }
    const esc = body[i] ?? "";
    switch (esc) {
      case "\\":
        result += "\\";
        break;
      case '"':
        result += '"';
        break;
      case "n":
        result += "\n";
        break;
      case "r":
        result += "\r";
        break;
      case "t":
        result += "\t";
        break;
      case "b":
        result += "\b";
        break;
      case "f":
        result += "\f";
        break;
      case "u": {
        const hex = body.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw tomlValueError(site, "has an invalid \\u escape sequence");
        }
        result += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        result += esc;
        break;
    }
  }
  return result;
}

export function parseTomlStringArray(rawValue: string, site: TomlValueSite): string[] {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw tomlValueError(site, "must be an array of TOML strings");
  }
  const item = (piece: string): string => {
    try {
      return unescapeTomlString(piece, site);
    } catch {
      throw tomlValueError(site, "must be an array of TOML strings");
    }
  };
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return [];

  const items: string[] = [];
  let current = "";
  let inBasic = false;
  let inLiteral = false;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (inBasic) {
      current += ch;
      if (ch === "\\" && i + 1 < inner.length) {
        i += 1;
        current += inner[i] ?? "";
        continue;
      }
      if (ch === '"') inBasic = false;
      continue;
    }
    if (inLiteral) {
      current += ch;
      if (ch === "'") inLiteral = false;
      continue;
    }
    if (ch === '"') {
      inBasic = true;
      current += ch;
      continue;
    }
    if (ch === "'") {
      inLiteral = true;
      current += ch;
      continue;
    }
    if (ch === ",") {
      const piece = current.trim();
      if (piece.length > 0) {
        items.push(item(piece));
      }
      current = "";
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) {
    items.push(item(tail));
  }
  return items;
}

/** Splits a (possibly dotted) TOML key into its unquoted parts. */
export function splitTomlKeyPath(rawKey: string): string[] | null {
  const parts: string[] = [];
  for (const piece of splitTopLevel(rawKey, ".")) {
    const trimmed = piece.trim();
    if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
      try {
        parts.push(unescapeTomlString(trimmed, UNREPORTED_SITE));
      } catch {
        return null;
      }
    } else if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
      parts.push(trimmed);
    } else {
      return null;
    }
  }
  return parts.length > 0 ? parts : null;
}

const TOML_DECIMAL_NUMBER = /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?$/;
const TOML_PREFIXED_INTEGER = /^0(?:x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*|o[0-7](?:_?[0-7])*|b[01](?:_?[01])*)$/;

/** Reads a finite TOML integer or float (`30`, `1_000`, `45.5`, `0x1E`); null otherwise. */
export function parseTomlNumber(rawValue: string): number | null {
  const trimmed = rawValue.trim();
  if (!TOML_DECIMAL_NUMBER.test(trimmed) && !TOML_PREFIXED_INTEGER.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed.replace(/_/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

/** Parses a single (bare or quoted) TOML key of `table`; dotted keys are rejected. */
export function parseTomlSimpleKey(rawKey: string, table: string, line: number | null): string {
  const trimmed = rawKey.trim();
  const site: TomlValueSite = { field: `a key of ${table}`, line };
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    return unescapeTomlString(trimmed, site);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw tomlValueError(site, "is not supported (use a bare key such as API_KEY or a quoted key)");
  }
  return trimmed;
}

export function envField(key: string): string {
  return `${CAUSORYN_ENV_TABLE}.${formatTomlKey(key)}`;
}

export function parseTomlEnvValue(rawValue: string, site: TomlValueSite): string {
  const trimmed = rawValue.trim();
  if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) {
    throw tomlValueError(site, "is not a TOML string (env values must be TOML strings)");
  }
  return unescapeTomlString(trimmed, site);
}

/** Defines an own env entry (a plain assignment of `__proto__` would be swallowed). */
export function setEnvEntry(env: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(env, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Parses an inline `{ KEY = "value", ... }` env table that starts on document line `line`. */
export function parseTomlInlineEnvTable(rawValue: string, into: Record<string, string>, line: number): void {
  const trimmed = rawValue.trim();
  const tableSite: TomlValueSite = { field: `${CAUSORYN_TABLE}.env`, line };
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    throw tomlValueError(tableSite, 'must be an inline table of TOML strings (env = { KEY = "value" })');
  }
  let entryNumber = 0;
  for (const piece of splitTopLevel(trimmed.slice(1, -1), ",")) {
    if (piece.trim().length === 0) continue;
    entryNumber += 1;
    const eqIdx = findTopLevelEquals(piece);
    if (eqIdx <= 0) {
      throw tomlValueError(tableSite, `entry ${String(entryNumber)} is not a KEY = "value" pair`);
    }
    const key = parseTomlSimpleKey(piece.slice(0, eqIdx), `${CAUSORYN_TABLE}.env`, line);
    setEnvEntry(into, key, parseTomlEnvValue(piece.slice(eqIdx + 1), { field: envField(key), line }));
  }
}
