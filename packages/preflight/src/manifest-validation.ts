import { PreflightError } from "./errors.js";

/** A required text field: not a string, empty or blank is `preflight/invalid-input`. */
export function requireNonBlankString(field: string, value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PreflightError(
      "preflight/invalid-input",
      `${field} must not be empty or blank: ${String(value)}`,
    );
  }
  return value;
}
