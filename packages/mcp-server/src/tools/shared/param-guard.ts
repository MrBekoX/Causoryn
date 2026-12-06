import { CausorynToolError } from "../../errors.js";

/**
 * One group of parameters that a tool shape does not read, together with the
 * shape(s) that do read them. Used to turn a silently dropped input into an
 * explicit INVALID_ARGUMENT (cross-mode parameter guard).
 */
export interface UnusedParameterRule {
  readonly params: readonly string[];
  /** Human-readable description of where the parameters are read. */
  readonly appliesTo: string;
}

/**
 * Rejects every parameter of `rules` that the caller supplied (a parameter is
 * present when its value is not `undefined`). The first offending parameter in
 * rule order is reported so the message stays deterministic.
 */
export function rejectUnusedParameters(
  toolName: string,
  shape: string,
  args: Readonly<Record<string, unknown>>,
  rules: readonly UnusedParameterRule[],
): void {
  for (const rule of rules) {
    for (const param of rule.params) {
      if (args[param] !== undefined) {
        throw new CausorynToolError(
          "INVALID_ARGUMENT",
          `parameter "${param}" is not used by ${toolName} ${shape}; it applies to ${rule.appliesTo}. Remove it or change the call shape.`,
        );
      }
    }
  }
}
