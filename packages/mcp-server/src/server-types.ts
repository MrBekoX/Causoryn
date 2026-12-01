import type { z } from "zod";

import type { ActiveIndexJobInfo, CausorynContext } from "./context.js";
import type { Envelope } from "./envelope.js";
import type { ToolProfile } from "./version.js";

export const DEFAULT_INDEX_RETRY_AFTER_MS = 3_000;

export interface ToolRegistration {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly openWorldHint: boolean;
  };
  readonly handler: (requestId: string, args: unknown) => Envelope | Promise<Envelope>;
}

export const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const;

export const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const;

export type OutputSchemaProfile = "full" | "omit";

export interface BeforeToolCallContext {
  readonly toolName: string;
  readonly progressToken?: string | number;
  /**
   * The tools/call request `params._meta` as the client sent it (for example
   * Codex's `codex/sandbox-state`). Untrusted client data.
   */
  readonly meta?: Readonly<Record<string, unknown>>;
  readonly sendProgress: (update: {
    readonly progress: number;
    readonly total?: number;
    readonly message?: string;
  }) => Promise<void>;
  readonly signal: AbortSignal;
}

export interface CreateCausorynServerOptions {
  readonly outputSchemaProfile?: OutputSchemaProfile;
  readonly toolProfile?: ToolProfile | string | readonly ToolProfile[];
  readonly indexWaitTimeoutMs?: number;
  readonly beforeToolCall?: (
    toolName: string,
    hookContext?: BeforeToolCallContext,
  ) => void | Promise<void>;
}

export function activeIndexingJobOf(context: CausorynContext): ActiveIndexJobInfo | null {
  if (context.getActiveIndexJob !== undefined) {
    return context.getActiveIndexJob();
  }
  const jobs = context.jobManager.jobs();
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    const job = jobs[i];
    if (job !== undefined && (job.status === "running" || job.status === "queued")) {
      return {
        jobId: job.jobId,
        status: job.status,
        progressPercent: job.progressPercent,
        phase: job.progress?.phase ?? (job.status === "queued" ? "queued" : "indexing"),
      };
    }
  }
  return null;
}
