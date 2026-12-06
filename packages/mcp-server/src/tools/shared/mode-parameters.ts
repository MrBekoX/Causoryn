import { CausorynToolError } from "../../errors.js";
import { rejectUnusedParameters, type UnusedParameterRule } from "./param-guard.js";

/**
 * Cross-mode parameter guard for tools whose modes read different parameters (A7).
 * `owners` lists, per parameter, the modes that read it; a parameter sent in any other
 * mode is rejected with INVALID_ARGUMENT naming where it applies. `required` lists the
 * parameters each mode demands.
 */
export interface ModeParameterTable<Mode extends string> {
  /** Parameter name to the modes that read it, in the order the rejections are reported. */
  readonly owners: Readonly<Record<string, readonly Mode[]>>;
  readonly required: Readonly<Record<Mode, readonly string[]>>;
}

export function guardModeParameters<Mode extends string>(
  toolName: string,
  mode: Mode,
  args: Readonly<Record<string, unknown>>,
  table: ModeParameterTable<Mode>,
): void {
  const rules: UnusedParameterRule[] = [];
  for (const [param, modes] of Object.entries(table.owners)) {
    if (modes.includes(mode)) continue;
    rules.push({ params: [param], appliesTo: `mode ${modes.join(" or ")}` });
  }
  rejectUnusedParameters(toolName, `mode ${mode}`, args, rules);
  for (const param of table.required[mode]) {
    if (args[param] === undefined) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `parameter "${param}" is required by ${toolName} mode ${mode}`,
      );
    }
  }
}
