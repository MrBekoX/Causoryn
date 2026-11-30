import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import type { IgnoreDiscoveryLimit } from "./workspace-ignore-discovery.js";

/**
 * The file in a workspace data directory (`<data>/workspaces/<slug>-<hash>/`)
 * that tells `causoryn doctor` the last ignore discovery of that workspace ran
 * out of a work budget. packages/causoryn/src/doctor.ts reads it (the CLI
 * package has no dependency on this one, so the name and format are repeated
 * there and checked together by tests/ignore-discovery-doctor.test.ts).
 */
export const IGNORE_DISCOVERY_NOTICE_FILE = "ignore-discovery-notice.json";
const IGNORE_DISCOVERY_NOTICE_FORMAT = "causoryn-ignore-discovery-notice";

const CREATE_NEW_NOFOLLOW =
  fsConstants.O_WRONLY |
  fsConstants.O_CREAT |
  fsConstants.O_EXCL |
  (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

/**
 * Records (or, for a complete run, removes) the doctor notice of a workspace
 * data directory that buildWorkspaceAutoConfig has validated (owner-only, not a
 * link, outside the workspace roots). The notice is written to a new file and
 * renamed into place; a directory in its place is left alone. Throws on a
 * filesystem error; the caller logs it and goes on.
 */
export function recordIgnoreDiscoveryNoticeFile(
  workspaceDataDir: string,
  root: string,
  limit: IgnoreDiscoveryLimit | undefined,
): void {
  const target = path.join(workspaceDataDir, IGNORE_DISCOVERY_NOTICE_FILE);
  if (limit === undefined) {
    let isDirectory: boolean;
    try {
      isDirectory = lstatSync(target).isDirectory();
    } catch {
      return; // no notice
    }
    if (!isDirectory) unlinkSync(target);
    return;
  }
  const body = `${JSON.stringify({ format: IGNORE_DISCOVERY_NOTICE_FORMAT, version: 1, limitReached: limit, root })}\n`;
  const temporary = `${target}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temporary, CREATE_NEW_NOFOLLOW, 0o600);
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // Nothing more to clean up.
    }
    throw error;
  }
}

/**
 * The outcome of the ignore discovery that built a configuration, when one of
 * its total work budgets ran out (F46 / F49): buildWorkspaceAutoConfig records
 * it against the configuration object it returns, and createCausorynContext
 * reads it back into the context's startup warnings, which causoryn_status and
 * every index job report. Kept beside the configuration instead of in it, so
 * the configuration schema and the status output schema stay as they are; a
 * configuration built again (a roots/list rebind) carries its own outcome or
 * none.
 */
const warningsByConfig = new WeakMap<object, readonly string[]>();

/** The warning for a discovery run that ran out of `limit` (no local path in it). */
export function ignoreDiscoveryWarning(limit: IgnoreDiscoveryLimit): string {
  return limit === "negation-work"
    ? "ignore discovery reached its negation-work budget: later ignore entries were kept without the negation check, so files that a \"!\" rule re-includes may be left out of the index (the workspace has unusually large ignore files)"
    : `ignore discovery stopped at its ${limit} budget: later nested .gitignore files were not read, so files they ignore may be indexed (the workspace has unusually large ignore files or unusually wide directories); add those patterns to extraIgnore to apply them`;
}

/** Records the discovery outcome of `config` (no warning: nothing is recorded). */
export function rememberIgnoreDiscoveryOutcome(config: object, limit: IgnoreDiscoveryLimit | undefined): void {
  if (limit === undefined) {
    warningsByConfig.delete(config);
    return;
  }
  warningsByConfig.set(config, Object.freeze([ignoreDiscoveryWarning(limit)]));
}

/** The discovery warnings recorded for `config` (empty for any other value). */
export function ignoreDiscoveryWarningsOf(config: unknown): readonly string[] {
  if (config === null || typeof config !== "object") return [];
  return warningsByConfig.get(config) ?? [];
}
