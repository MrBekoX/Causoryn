import type { AdapterDiagnostic } from "@causoryn/domain/ports";

import { ContractDiscoveryError } from "./errors.js";
import { compareStrings } from "./order.js";
import type { ContractDiagnostic } from "./types.js";

/**
 * Diagnostics of the index-time contract layer (WP7b).
 *
 * Spec files are untrusted input. Whatever the parsers say about them (a YAML/JSON syntax error
 * with a line excerpt, a `$ref` string, a table name) can echo spec content, including path-like
 * strings. The structured diagnostics that enter the snapshot, the job record and the MCP tool
 * output therefore carry the diagnostic CODE and a fixed English message only; the raw parser
 * text goes to the `logRaw` sink (stderr at the call site) and nowhere else.
 */

export const INDEX_TRUNCATED_CODE = "contracts/index-truncated";

const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  "contracts/spec-yaml-invalid":
    "The spec file could not be parsed as YAML; no contracts were indexed from it.",
  "contracts/spec-json-invalid":
    "The spec file could not be parsed as JSON; no contracts were indexed from it.",
  "contracts/spec-invalid":
    "The spec file could not be parsed because its content is not a valid spec; no contracts were indexed from it.",
  "contracts/limit-exceeded":
    "The spec file could not be parsed within the safety limits (size, node or alias budget); no contracts were indexed from it.",
  "contracts/depth-exceeded":
    "The spec file could not be parsed within the nesting depth limit; no contracts were indexed from it.",
  "contracts/unsupported-spec":
    "The spec file could not be parsed because its format is not supported; no contracts were indexed from it.",
};

const GENERIC_FAILURE_MESSAGE =
  "The spec file could not be parsed; no contracts were indexed from it.";

const NOTE_MESSAGE =
  "Part of this spec file was not indexed (see the diagnostic code for the reason); the contracts that could be read were still indexed.";

/** Notes the layer raises itself (not discovery notes): code to fixed text. */
const LAYER_NOTE_MESSAGES = {
  "contracts/spec-no-contracts":
    "The spec file was read but no contract could be extracted from it (an unsupported dialect or an empty document); nothing was indexed from it.",
  "contracts/name-too-long":
    "A contract in this spec file was skipped because its name is longer than the identity limit.",
  "contracts/name-collision":
    "A contract in this spec file was skipped because its name equals another contract's name once control characters are replaced.",
} as const;

export type LayerNoteCode = keyof typeof LAYER_NOTE_MESSAGES;

/** A note of the layer itself: code and fixed text, located by file and line only. */
export function layerNote(relativePath: string, code: LayerNoteCode, line: number): AdapterDiagnostic {
  return { relativePath, code, message: LAYER_NOTE_MESSAGES[code], line: Math.max(1, line) };
}

/** Failure diagnostic of one spec file: code and fixed text only; the raw error goes to `logRaw`. */
export function failureDiagnostic(
  relativePath: string,
  error: unknown,
  logRaw: ((message: string) => void) | undefined,
): AdapterDiagnostic {
  const code = error instanceof ContractDiscoveryError ? error.code : "contracts/spec-invalid";
  const raw = error instanceof Error ? error.message : String(error);
  emitRaw(logRaw, `${relativePath}: ${code}: ${raw}`);
  return {
    relativePath,
    code,
    message: FAILURE_MESSAGES[code] ?? GENERIC_FAILURE_MESSAGE,
    line: 1,
  };
}

/**
 * A non-fatal discovery note (partial coverage): same code and line, fixed text. The raw note text
 * is dropped (the path, code and line locate the construct); only failures are logged raw.
 */
export function noteDiagnostic(diagnostic: ContractDiagnostic): AdapterDiagnostic {
  return {
    relativePath: diagnostic.relativePath,
    code: diagnostic.code,
    message: NOTE_MESSAGE,
    line: Math.max(1, diagnostic.line),
  };
}

function emitRaw(logRaw: ((message: string) => void) | undefined, message: string): void {
  if (logRaw === undefined) return;
  try {
    logRaw(message);
  } catch {
    // A failing log sink must never break indexing.
  }
}

export function compareAdapterDiagnostics(a: AdapterDiagnostic, b: AdapterDiagnostic): number {
  return (
    compareStrings(a.relativePath, b.relativePath) ||
    a.line - b.line ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.message, b.message)
  );
}

/** One entry of the truncation report: what was capped and how much was dropped. */
export interface TruncationPart {
  readonly what:
    | "spec files"
    | "spec bytes"
    | "spec work"
    | "contracts"
    | "anchors"
    | "edge candidate pairs"
    | "edges"
    | "routes over the length limit";
  /** Items dropped; unset when the scan merely stopped at the cap and the rest was not counted. */
  readonly dropped?: number;
  readonly cap: number;
}

/**
 * The single truncation diagnostic (the K-036 pattern: one entry after the last phase, project
 * wide, so `relativePath` is empty). Callers append it after the sorted per-file diagnostics.
 */
export function truncationDiagnostic(parts: readonly TruncationPart[]): AdapterDiagnostic {
  const listed = parts
    .map((part) =>
      part.dropped === undefined
        ? `${part.what} (cap ${String(part.cap)} reached)`
        : `${part.what} (${String(part.dropped)} dropped, cap ${String(part.cap)})`,
    )
    .join(", ");
  return {
    relativePath: "",
    code: INDEX_TRUNCATED_CODE,
    message: `Contract indexing hit its limits and kept the highest-priority items first (spec files in path order, verified edges before heuristic ones): ${listed}.`,
    line: 1,
  };
}
