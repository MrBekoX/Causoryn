import { McpCliUsageError } from "./usage-error.js";

/**
 * Startup setting of the opt-in live file watcher (gate 5): `--watch` /
 * `--no-watch` > `CAUSORYN_WATCH` > off. The watcher itself lives in
 * `context/live-watch.ts`.
 */

export const WATCH_ENV = "CAUSORYN_WATCH";

export function resolveLiveWatch(
  fromFlags: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[WATCH_ENV]?.trim().toLowerCase();
  let fromEnv: boolean | undefined;
  if (raw !== undefined && raw.length > 0) {
    if (["1", "true", "yes", "on"].includes(raw)) fromEnv = true;
    else if (["0", "false", "no", "off"].includes(raw)) fromEnv = false;
    else throw new McpCliUsageError(`${WATCH_ENV} must be 1/true or 0/false: ${raw}`);
  }
  return fromFlags ?? fromEnv ?? false;
}
