import { CALL_LIMIT_MAXIMA, DEFAULT_CALL_LIMITS, type CallLimits } from "../call-limiter.js";
import { McpCliUsageError } from "./usage-error.js";

/**
 * Startup settings for the server-wide call limiter (gate 12): flag >
 * environment variable > default. Every supplied value is validated, also the
 * ones a flag overrides, so a typo never hides until the flag is removed.
 */

export type CallLimitKey = keyof CallLimits;

/** CLI flag -> limit it sets. */
export const CALL_LIMIT_FLAGS: Readonly<Record<string, CallLimitKey>> = {
  "--max-concurrent-calls": "maxConcurrent",
  "--max-queued-calls": "maxQueued",
  "--queue-wait-ms": "queueWaitMs",
  "--call-budget-ms": "callBudgetMs",
};

const CALL_LIMIT_ENV: Readonly<Record<CallLimitKey, string>> = {
  maxConcurrent: "CAUSORYN_MAX_CONCURRENT_CALLS",
  maxQueued: "CAUSORYN_MAX_QUEUED_CALLS",
  queueWaitMs: "CAUSORYN_QUEUE_WAIT_MS",
  callBudgetMs: "CAUSORYN_CALL_BUDGET_MS",
};

/** An empty queue (0) is a valid choice; every other limit needs at least 1. */
const CALL_LIMIT_MINIMA: CallLimits = {
  maxConcurrent: 1,
  maxQueued: 0,
  queueWaitMs: 1,
  callBudgetMs: 1,
};

/** Parses one limit value; `source` names the flag or variable in the message. */
export function parseCallLimitValue(source: string, key: CallLimitKey, raw: string): number {
  const text = raw.trim();
  const min = CALL_LIMIT_MINIMA[key];
  const max = CALL_LIMIT_MAXIMA[key];
  const value = /^\d{1,9}$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new McpCliUsageError(`${source} must be a whole number from ${String(min)} to ${String(max)}: ${raw}`);
  }
  return value;
}

export function resolveCallLimits(
  fromFlags: Partial<CallLimits> | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CallLimits {
  const out: Record<CallLimitKey, number> = { ...DEFAULT_CALL_LIMITS };
  for (const key of Object.keys(CALL_LIMIT_ENV) as CallLimitKey[]) {
    const name = CALL_LIMIT_ENV[key];
    const raw = env[name]?.trim();
    const fromEnv = raw === undefined || raw.length === 0 ? undefined : parseCallLimitValue(name, key, raw);
    out[key] = fromFlags?.[key] ?? fromEnv ?? DEFAULT_CALL_LIMITS[key];
  }
  return out;
}
