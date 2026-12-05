import { clipText, type ContractCompatibilityClassification, type ContractCompatibilityFinding } from "./compat-types.js";
import type { ContractDiagnostic } from "./types.js";

/**
 * SQL change events reported by `sql-discovery.ts` as diagnostics (DROP COLUMN,
 * RENAME COLUMN, RENAME TO) turned into compatibility findings.
 *
 * A rename removes the old name for every existing reader and writer, so it is
 * a `breaking_candidate` that names old -> new; it stays `unknown` only when
 * the new name cannot be read from the statement (no fabricated verdict).
 * The patterns are anchored on fixed keywords with single-pass classes; the
 * messages are produced by `sql-discovery.ts` (bounded by the spec size quota).
 */

const SQL_DIAGNOSTIC_RULES: ReadonlyMap<string, string> = new Map([
  ["contracts/sql-drop-column", "column-dropped"],
  ["contracts/sql-rename-column", "column-renamed"],
  ["contracts/sql-rename-table", "table-renamed"],
]);

/** sql-discovery.ts message shape: "ALTER TABLE <table> <action> ...". */
const SQL_TABLE_NAME_PATTERN = /^ALTER\s+TABLE\s+([A-Za-z_][\w$]*)/iu;
const SQL_DROP_COLUMN_PATTERN = /DROP\s+(?:COLUMN\s+)?([A-Za-z_][\w$]*)/iu;
const SQL_RENAME_COLUMN_PATTERN = /RENAME\s+(?:COLUMN\s+)?([A-Za-z_][\w$]*)\s+TO\s+([A-Za-z_][\w$]*)/iu;
const SQL_RENAME_TABLE_PATTERN = /RENAME\s+TO\s+([A-Za-z_][\w$]*)/iu;
/**
 * Only the head of a message is matched: sql-discovery messages are short
 * ("ALTER TABLE t RENAME COLUMN a TO b"), but a host can hand in its own
 * DiscoveryOutput, so the work done per diagnostic has a fixed ceiling.
 */
const MAX_MATCH_CHARS = 1024;

export interface SqlDiagnosticEvent {
  readonly finding: ContractCompatibilityFinding;
  /** Table named by the statement (host evaluation key), when it could be read. */
  readonly table: string | undefined;
}

function renameFinding(
  ruleId: string,
  diagnostic: ContractDiagnostic,
  subject: string,
  from: string | undefined,
  to: string | undefined,
): { classification: ContractCompatibilityClassification; summary: string } {
  if (from === undefined || to === undefined) {
    return {
      classification: "unknown",
      summary:
        `${clipText(diagnostic.message, 200)} — the rename target cannot be determined from the statement; ` +
        "unknown (no fabricated verdict)",
    };
  }
  return {
    classification: "breaking_candidate",
    summary:
      `${subject} "${from}" was renamed to "${to}" — the old name no longer exists for existing ` +
      `readers and writers (rule: ${ruleId}, rename → breaking_candidate)`,
  };
}

/** undefined when the diagnostic is not a SQL change event. */
export function sqlDiagnosticEvent(diagnostic: ContractDiagnostic): SqlDiagnosticEvent | undefined {
  const ruleId = SQL_DIAGNOSTIC_RULES.get(diagnostic.code);
  if (ruleId === undefined) return undefined;
  const head = diagnostic.message.length > MAX_MATCH_CHARS ? diagnostic.message.slice(0, MAX_MATCH_CHARS) : diagnostic.message;
  const table = SQL_TABLE_NAME_PATTERN.exec(head)?.[1];
  const evidence = [{ relativePath: diagnostic.relativePath, startLine: diagnostic.line, endLine: diagnostic.line }];

  if (ruleId === "column-dropped") {
    const property = SQL_DROP_COLUMN_PATTERN.exec(head)?.[1];
    return {
      table,
      finding: {
        ruleId,
        classification: "breaking_candidate",
        summary: `${diagnostic.message} — dropping a DB column is a candidate impact for consumers`,
        ...(property === undefined ? {} : { property }),
        evidence,
      },
    };
  }

  if (ruleId === "column-renamed") {
    const match = SQL_RENAME_COLUMN_PATTERN.exec(head);
    const from = match?.[1];
    const outcome = renameFinding(
      ruleId,
      diagnostic,
      table === undefined ? "column" : `column of table "${table}"`,
      from,
      match?.[2],
    );
    return { table, finding: { ruleId, ...outcome, ...(from === undefined ? {} : { property: from }), evidence } };
  }

  const to = SQL_RENAME_TABLE_PATTERN.exec(head)?.[1];
  const outcome = renameFinding(ruleId, diagnostic, "table", table, to);
  return { table, finding: { ruleId, ...outcome, evidence } };
}
