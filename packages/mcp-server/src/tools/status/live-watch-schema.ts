import { z } from "zod";

import type { CausorynContext, LiveWatchStatus } from "../../context/types.js";

/**
 * Output shape of the live file watcher state in `causoryn_status` (present
 * only when the server runs with `--watch` / `CAUSORYN_WATCH`).
 */
export const LiveWatchStatusSchema = z.strictObject({
  enabled: z.literal(true),
  state: z.enum(["waiting", "watching", "degraded", "stopped", "unavailable"]),
  lastEventAt: z.string().nullable(),
  pendingChanges: z.number().int().nonnegative(),
  stale: z.boolean(),
}) satisfies z.ZodType<LiveWatchStatus>;

/** `{ liveWatch }` when the context runs the live watcher, `{}` otherwise. */
export function liveWatchField(context: CausorynContext): { readonly liveWatch?: LiveWatchStatus } {
  const status = context.liveWatchStatus?.();
  return status === undefined ? {} : { liveWatch: status };
}
