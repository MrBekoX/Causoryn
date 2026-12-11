import type { z } from "zod";

import type { CallLimits } from "./call-limiter.js";
import type { ActiveIndexJobInfo, CausorynContext } from "./context.js";
import type { Envelope } from "./envelope.js";
import type { ToolProfile } from "./version.js";

export const DEFAULT_INDEX_RETRY_AFTER_MS = 3_000;

/** Tools that never wait for the first index (they report or start it) and that skip the call queue. */
export const NON_BLOCKING_BOOT_TOOLS: ReadonlySet<string> = new Set([
  "causoryn_status",
  "causoryn_get_capabilities",
  "causoryn_index_status",
  "causoryn_refresh_index",
]);

/**
 * Tools whose answer does not depend on the workspace at all (static server data), so a
 * 2026-07-28 call to one of them never asks the client for its roots. Every other tool needs
 * the bound workspace or reports it: `causoryn_status` states which workspace is bound, and a
 * 2025-era client always sees it bound by the end of its handshake.
 */
export const WORKSPACE_FREE_TOOLS: ReadonlySet<string> = new Set(["causoryn_get_capabilities"]);

export interface ToolRegistration {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  readonly outputSchema: z.ZodType;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  /**
   * Handlers take no signal: a call's cancellation (client cancel, connection
   * close, budget expiry) reaches deep code through the ambient call scope
   * (`call-scope.ts`), the one cancellation channel.
   */
  readonly handler: (requestId: string, args: unknown) => Envelope | Promise<Envelope>;
}

export const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Tools that write Causoryn-owned state only (job queue, data-root caches, the
 * wiki store, an allowed export directory). Every one of them is idempotent:
 * repeating a call with the same arguments leaves the same state (a coalesced
 * or `reused` index job, the same cached commit analysis, a byte-identical
 * export, an already published wiki snapshot).
 */
export const WRITE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export type OutputSchemaProfile = "full" | "omit";

/** The protocol era a connection (and the server instance serving it) speaks. */
export type ConnectionEra = "legacy" | "modern";

/** One root a client listed (a `file://` URI plus an optional display name); untrusted client data. */
export interface ListedRoot {
  readonly uri: string;
  readonly name?: string | undefined;
}

export interface BeforeToolCallContext {
  readonly toolName: string;
  /** The era of the connection that sent this call. */
  readonly era: ConnectionEra;
  /**
   * Whether the client declared the roots capability: from the per-request
   * envelope in the modern era, from the initialize handshake in the legacy era.
   */
  readonly clientDeclaresRoots: boolean;
  /**
   * The roots the client listed in answer to a `need_roots` outcome, present only on
   * the retried call. Untrusted client data: the receiver validates every entry.
   */
  readonly rootsAnswer?: { readonly roots: readonly ListedRoot[] };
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

/**
 * What `beforeToolCall` may answer: nothing (run the tool), or `need_roots`, which makes
 * the server ask the client for its roots inside this call and re-enter the hook with
 * `rootsAnswer` once the client answered.
 */
export type BeforeToolCallOutcome = void | { readonly kind: "need_roots" };

export interface CreateCausorynServerOptions {
  /** Server-wide call limits (defaults to DEFAULT_CALL_LIMITS). */
  readonly callLimits?: CallLimits;
  /** Tells the advertised instructions that the opt-in live watcher is on. */
  readonly liveWatch?: boolean;
  readonly outputSchemaProfile?: OutputSchemaProfile;
  readonly toolProfile?: ToolProfile | string | readonly ToolProfile[];
  readonly indexWaitTimeoutMs?: number;
  readonly beforeToolCall?: (
    toolName: string,
    hookContext?: BeforeToolCallContext,
  ) => BeforeToolCallOutcome | Promise<BeforeToolCallOutcome>;
  /**
   * Start the deferred first index when a connection becomes ready: after the
   * handshake in the legacy era, when the server instance is built in the modern
   * era. Off by default; the stdio CLI turns it on when it is started with
   * workspace flags.
   */
  readonly startDeferredIndexOnConnect?: boolean;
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
