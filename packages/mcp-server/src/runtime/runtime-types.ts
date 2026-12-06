import type { CallLimiter, CallLimits } from "../call-limiter.js";
import type { CausorynContext } from "../context.js";
import type {
  ConnectionEra,
  CreateCausorynServerOptions,
  OutputSchemaProfile,
  ToolRegistration,
} from "../server-types.js";
import type { RootsWorkspaceBinder } from "./roots-legacy-transport.js";

/** What a connection tells the factory about itself. */
export interface ConnectionInfo {
  readonly era: ConnectionEra;
}

/** The tool surface resolved once from the options; shared by every server instance. */
export interface ResolvedToolSetup {
  readonly activeToolNames: readonly string[];
  readonly isFullProfile: boolean;
  readonly registrations: ReadonlyMap<string, ToolRegistration>;
  readonly outputSchemaProfile: OutputSchemaProfile;
  readonly indexWaitMs: number;
  readonly callLimits: CallLimits;
  readonly instructions: string;
}

/**
 * Everything that must outlive one connection or one request: the context, the
 * server-wide call limiter and the resolved tool surface. A server instance is a
 * thin shell around it, because a connection may be served by several instances
 * (a discovery probe, then the real connection). Only the stdio entries serve
 * the runtime (the test harness also builds one instance per request); there is
 * no HTTP serving.
 */
export interface CausorynServerRuntime {
  readonly context: CausorynContext;
  readonly options: CreateCausorynServerOptions;
  /** The server-wide call limiter: one per runtime, never one per instance. */
  readonly limiter: CallLimiter;
  readonly setup: ResolvedToolSetup;
  /**
   * The process-level workspace binder, when the workspace follows the client's
   * roots or the Codex sandbox state. Its `beforeToolCall` is the options' hook;
   * every instance of either era shares it, and a 2025-era instance also
   * attaches its own handshake to it.
   */
  readonly rootsBinder: RootsWorkspaceBinder | undefined;
  /** Idempotent: starts the deferred first index when the options ask for it. */
  onConnectionReady(): void;
}
