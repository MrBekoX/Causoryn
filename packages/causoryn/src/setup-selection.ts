import { CausorynCliError } from "./types.js";

/** Host-selection inputs of `causoryn setup` (CLI flags or programmatic options). */
export interface SetupSelectionInput {
  readonly clients?: readonly string[] | undefined;
  readonly all?: boolean | undefined;
  readonly allDetected?: boolean | undefined;
}

function conflict(first: string, second: string): CausorynCliError {
  return new CausorynCliError(
    "cli/invalid-arguments",
    `${first} cannot be combined with ${second}: they select hosts in contradictory ways`,
  );
}

/**
 * Host selection has exactly three mutually exclusive modes: named hosts
 * (`--client`), every supported host (`--all`) and the detected hosts (the
 * default, optionally spelled `--all-detected`). Mixing modes would silently
 * let one flag win, so every pair is rejected before anything is touched.
 */
export function assertConsistentSetupSelection(input: SetupSelectionInput): void {
  const named = input.clients !== undefined && input.clients.length > 0;
  const all = input.all === true;
  const allDetected = input.allDetected === true;
  if (all && allDetected) throw conflict("--all", "--all-detected");
  if (named && all) throw conflict("--client", "--all");
  if (named && allDetected) throw conflict("--client", "--all-detected");
}

/** `--skill` is the explicit form of the default, `--no-skill` skips the skills. */
export function assertConsistentSkillFlags(skill: boolean, noSkill: boolean): void {
  if (skill && noSkill) throw conflict("--skill", "--no-skill");
}
