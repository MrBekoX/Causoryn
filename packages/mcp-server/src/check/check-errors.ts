import { redactAbsolutePaths, sanitizeText } from "./sanitize.js";

/**
 * A runtime failure of `causoryn check` that is the user's to fix (unknown ref, unreadable
 * workspace, missing rules in strict mode, ...). It ends the run with exit code 2 and one
 * `[causoryn] error:` line on stderr; it never reaches a report.
 */
export class CheckRuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CheckRuntimeError";
  }
}

/** One printable line for any thrown value (stderr only; reports use fixed templates). */
export function describeError(error: unknown, workspaceRoot?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  return sanitizeText(redactAbsolutePaths(raw, workspaceRoot), 500);
}
