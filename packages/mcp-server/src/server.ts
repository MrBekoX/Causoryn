import {
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { isHistoryAnalysisTool, toolCallBudgetMs } from "./call-budgets.js";
import { CallCancelledError, runWithCallScope, throwIfCallCancelled } from "./call-scope.js";
import type { CausorynContext } from "./context.js";
import { buildEnvelope, errorEnvelope, type Envelope } from "./envelope.js";
import { CausorynToolError } from "./errors.js";
import type { ConnectionInfo, CausorynServerRuntime } from "./runtime/server-runtime.js";
import {
  activeIndexingJobOf,
  DEFAULT_INDEX_RETRY_AFTER_MS,
  type BeforeToolCallContext,
  type ConnectionEra,
  type ListedRoot,
} from "./server-types.js";
import { DEPRECATED_TOOL_REPLACEMENTS } from "./version.js";

export type {
  BeforeToolCallContext,
  BeforeToolCallOutcome,
  ConnectionEra,
  CreateCausorynServerOptions,
  ListedRoot,
  OutputSchemaProfile,
} from "./server-types.js";

const NON_BLOCKING_BOOT_TOOLS: ReadonlySet<string> = new Set([
  "causoryn_status",
  "causoryn_get_capabilities",
  "causoryn_index_status",
  "causoryn_refresh_index",
]);

/** The key a roots request carries in `inputRequests` and a retried call in `inputResponses`. */
const ROOTS_INPUT_KEY = "roots";

function envelopeResult(envelope: Envelope): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

interface ToolCallPinning {
  runPinned<T>(work: () => Promise<T> | T): Promise<T>;
}

function toolCallPinningOf(context: CausorynContext): ToolCallPinning | undefined {
  const candidate: CausorynContext & Partial<ToolCallPinning> = context;
  return typeof candidate.runPinned === "function"
    ? (candidate as ToolCallPinning)
    : undefined;
}

function withAppendedWarning(envelope: Envelope, warning: string): Envelope {
  return buildEnvelope({
    requestId: envelope.requestId,
    workspaceId: envelope.workspaceId,
    snapshotId: envelope.snapshotId,
    status: envelope.status,
    coverage: envelope.coverage,
    warnings: [...envelope.warnings, warning],
    data: envelope.data,
    nextCursor: envelope.nextCursor,
    error: envelope.error,
  });
}

/**
 * Whether the client declared the roots capability. A 2026-07-28 client repeats
 * its capabilities in every request's envelope; a 2025 client declared them once
 * in the initialize handshake, which the connected server instance remembers.
 */
function clientDeclaresRoots(server: McpServer, ctx: ServerContext, era: ConnectionEra): boolean {
  if (era === "legacy") {
    return Boolean(server.server.getClientCapabilities()?.roots);
  }
  const envelope: Readonly<Record<string, unknown>> | undefined = ctx.mcpReq.envelope;
  const declared = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (typeof declared !== "object" || declared === null) return false;
  return Boolean((declared as { readonly roots?: unknown }).roots);
}

/**
 * The roots a retried call carries, in the shape the hook receives. The entries
 * are untrusted client data: only well-formed ones are passed on, and the hook's
 * owner still validates each of them before it authorizes anything.
 */
function rootsAnswerOf(ctx: ServerContext): BeforeToolCallContext["rootsAnswer"] {
  const view = inputResponse(ctx.mcpReq.inputResponses, ROOTS_INPUT_KEY);
  if (view.kind !== "roots") return undefined;
  const roots: ListedRoot[] = [];
  for (const entry of view.roots) {
    if (typeof entry !== "object" || entry === null || typeof entry.uri !== "string") continue;
    roots.push(typeof entry.name === "string" ? { uri: entry.uri, name: entry.name } : { uri: entry.uri });
  }
  return { roots };
}

/**
 * Registers the profile's tools on one server instance. Every instance gets its
 * own handlers, but all of them close over the same runtime: the call limiter,
 * the before-call hook and the context are shared by every connection.
 */
export function registerCausorynTools(
  server: McpServer,
  runtime: CausorynServerRuntime,
  connection: ConnectionInfo,
): void {
  const { context, options, limiter, setup } = runtime;
  const { outputSchemaProfile, indexWaitMs, callLimits } = setup;

  for (const name of setup.activeToolNames) {
    const registration = setup.registrations.get(name);
    if (registration === undefined) continue;
    const deprecatedReplacement = DEPRECATED_TOOL_REPLACEMENTS[registration.name];
    const effectiveDescription =
      setup.isFullProfile && deprecatedReplacement !== undefined
        ? `${registration.description} (Deprecated: use ${deprecatedReplacement})`
        : registration.description;

    server.registerTool(
      registration.name,
      {
        title: registration.title,
        description: effectiveDescription,
        inputSchema: registration.inputSchema,
        ...(outputSchemaProfile === "full" ? { outputSchema: registration.outputSchema } : {}),
        annotations: registration.annotations,
      },
      async (args, ctx) => {
        const requestId = String(ctx.mcpReq.id);
        const progressToken = ctx.mcpReq._meta?.progressToken;
        let handlerStarted = false;

        // The whole call (queue wait, index wait, handler) runs under the server-wide
        // limiter; `callSignal` aborts on client cancel, connection close or budget expiry.
        const runCall = async (callSignal: AbortSignal): Promise<CallToolResult | InputRequiredResult> => {
          const rootsAnswer = rootsAnswerOf(ctx);
          const hookContext: BeforeToolCallContext = {
            toolName: registration.name,
            era: connection.era,
            clientDeclaresRoots: clientDeclaresRoots(server, ctx, connection.era),
            ...(rootsAnswer === undefined ? {} : { rootsAnswer }),
            ...(progressToken === undefined ? {} : { progressToken }),
            ...(ctx.mcpReq._meta === undefined ? {} : { meta: ctx.mcpReq._meta }),
            signal: callSignal,
            sendProgress: async (update) => {
              if (progressToken === undefined) return;
              try {
                await ctx.mcpReq.notify({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress: update.progress,
                    ...(update.total === undefined ? {} : { total: update.total }),
                    ...(update.message === undefined ? {} : { message: update.message }),
                  },
                });
              } catch {
                // Best-effort notification: never crash tool invocation on transport close.
              }
            },
          };
          if (options.beforeToolCall !== undefined) {
            const outcome = await options.beforeToolCall(registration.name, hookContext);
            // The hook may ask for the client's roots once. A hook that asks again after
            // it was answered is ignored, so a client cannot be kept in a retry loop.
            if (outcome !== undefined && outcome.kind === "need_roots" && rootsAnswer === undefined) {
              throwIfCallCancelled(callSignal);
              return inputRequired({
                inputRequests: { [ROOTS_INPUT_KEY]: inputRequired.listRoots() },
              });
            }
          } else if (
            !NON_BLOCKING_BOOT_TOOLS.has(registration.name) &&
            context.waitForInitialIndex !== undefined
          ) {
            await context.waitForInitialIndex({
              timeoutMs: indexWaitMs,
              signal: callSignal,
              ...(progressToken === undefined
                ? {}
                : {
                    onProgress: (update) =>
                      hookContext.sendProgress({
                        progress: update.progress,
                        total: update.total,
                        message: update.message,
                      }),
                  }),
            });
          }
          // A call cancelled while it waited never reaches its handler.
          throwIfCallCancelled(callSignal);

          const runHandler = async (): Promise<Envelope> => {
            handlerStarted = true;
            let envelope = await registration.handler(requestId, args);

            if (envelope.status !== "error") {
              if (deprecatedReplacement !== undefined) {
                envelope = withAppendedWarning(
                  envelope,
                  `[Deprecated in favor of ${deprecatedReplacement}] Legacy tool ${registration.name} will be removed in a future release.`,
                );
              }
              if (
                !registration.name.startsWith("causoryn_wiki_") &&
                envelope.snapshotId !== null &&
                activeIndexingJobOf(context) !== null &&
                !envelope.warnings.some((w) => /stale/i.test(w))
              ) {
                envelope = withAppendedWarning(
                  envelope,
                  "stale=true: background re-indexing is currently running; serving latest published snapshot",
                );
              }
            }

            if (outputSchemaProfile === "omit") {
              registration.outputSchema.parse(envelope);
            }
            return envelope;
          };
          const pinning = toolCallPinningOf(context);
          const envelope =
            pinning === undefined ? await runHandler() : await pinning.runPinned(runHandler);
          return envelopeResult(envelope);
        };

        try {
          const budgetMs = toolCallBudgetMs(registration.name, callLimits, process.env, indexWaitMs);
          return await limiter.run(
            ctx.mcpReq.signal,
            (callSignal) => runWithCallScope(callSignal, () => runCall(callSignal)),
            {
              bypassQueue: NON_BLOCKING_BOOT_TOOLS.has(registration.name),
              ...(budgetMs === undefined ? {} : { budgetMs }),
            },
          );
        } catch (error) {
          if (error instanceof CallCancelledError) {
            // The client cancelled (or the connection closed): the SDK drops the
            // response of a cancelled request, so there is no envelope to build.
            context.logger(`tool ${registration.name} cancelled`);
            throw error;
          }
          if (error instanceof CausorynToolError) {
            const historyOutcome = handlerStarted && isHistoryAnalysisTool(registration.name);
            if (
              error.code === "INDEX_NOT_READY" &&
              !registration.name.startsWith("causoryn_wiki_") &&
              !historyOutcome
            ) {
              const activeJob = activeIndexingJobOf(context);
              if (activeJob !== null) {
                const indexingEnvelope = buildEnvelope({
                  requestId,
                  workspaceId: context.config.workspaceId,
                  snapshotId: null,
                  status: "partial",
                  coverage: null,
                  warnings: [
                    `Workspace indexing is still in progress (jobId=${activeJob.jobId}, phase=${activeJob.phase}, progress=${String(activeJob.progressPercent)}%). Retry after ${String(DEFAULT_INDEX_RETRY_AFTER_MS)}ms or check causoryn_status.`,
                  ],
                  data: {
                    indexing: true,
                    status: "indexing",
                    jobId: activeJob.jobId,
                    progress: {
                      phase: activeJob.phase,
                      completed: activeJob.progressPercent,
                      total: 100,
                    },
                    retryAfterMs: DEFAULT_INDEX_RETRY_AFTER_MS,
                  },
                });
                return envelopeResult(indexingEnvelope);
              }
            }
            context.logger(
              `tool ${registration.name} envelope error: ${error.code}: ${error.message}`,
            );
            return envelopeResult(
              errorEnvelope(requestId, context.config.workspaceId, null, error),
            );
          }
          const detail = error instanceof Error ? error.message : String(error);
          context.logger(`tool ${registration.name} unexpected error: ${detail}`);
          return envelopeResult(
            errorEnvelope(
              requestId,
              context.config.workspaceId,
              null,
              new CausorynToolError(
                "INTERNAL_ERROR",
                `Unexpected internal error; inspect server stderr logs (requestId: ${requestId})`,
              ),
            ),
          );
        }
      },
    );
  }
}
