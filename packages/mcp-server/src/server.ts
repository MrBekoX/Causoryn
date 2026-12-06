import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { isHistoryAnalysisTool, toolCallBudgetMs } from "./call-budgets.js";
import { CallLimiter, DEFAULT_CALL_LIMITS } from "./call-limiter.js";
import { CallCancelledError, runWithCallScope, throwIfCallCancelled } from "./call-scope.js";
import type { CausorynContext } from "./context.js";
import { buildEnvelope, errorEnvelope, type Envelope } from "./envelope.js";
import { CausorynToolError } from "./errors.js";
import { buildServerInstructions } from "./server-instructions.js";
import { buildCoreDiscoveryRegistrations } from "./server-registrations-core.js";
import { buildInsightsRegistrations } from "./server-registrations-insights.js";
import { buildWikiNotesRegistrations } from "./server-registrations-wiki-notes.js";
import { buildWorkflowExtensionRegistrations } from "./server-registrations-workflow.js";
import {
  activeIndexingJobOf,
  DEFAULT_INDEX_RETRY_AFTER_MS,
  type BeforeToolCallContext,
  type CreateCausorynServerOptions,
  type OutputSchemaProfile,
  type ToolRegistration,
} from "./server-types.js";
import {
  CORE_TOOL_NAMES,
  DEPRECATED_TOOL_REPLACEMENTS,
  HISTORY_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_NAMES,
  TOOL_PROFILES,
  WIKI_TOOL_NAMES,
  type ToolProfile,
} from "./version.js";

export type {
  BeforeToolCallContext,
  CreateCausorynServerOptions,
  OutputSchemaProfile,
} from "./server-types.js";

const DEFAULT_SERVER_INDEX_WAIT_MS = 15_000;

const NON_BLOCKING_BOOT_TOOLS: ReadonlySet<string> = new Set([
  "causoryn_status",
  "causoryn_get_capabilities",
  "causoryn_index_status",
  "causoryn_refresh_index",
]);

const TOOL_PROFILE_SET: ReadonlySet<string> = new Set<string>(TOOL_PROFILES);

function envelopeResult(envelope: Envelope): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
  };
}

function normalizeProfiles(
  raw: ToolProfile | string | readonly ToolProfile[] | undefined,
): readonly ToolProfile[] {
  if (raw === undefined) {
    return ["core"];
  }
  const tokens = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return ["core"];
  }
  const out: ToolProfile[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (!TOOL_PROFILE_SET.has(token)) {
      throw new Error(
        `Invalid toolProfile "${token}"; valid profiles: ${TOOL_PROFILES.join(", ")}`,
      );
    }
    if (!seen.has(token)) {
      seen.add(token);
      out.push(token as ToolProfile);
    }
  }
  return out;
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

function resolveProfileToolNames(profiles: readonly ToolProfile[]): readonly string[] {
  if (profiles.includes("full")) {
    // Full profile registers all 29 legacy tools plus the 3 consolidated aliases (32 total),
    // plus the 2 insights tools (34 with insights).
    const fullSet = new Set<string>(TOOL_NAMES);
    const out: string[] = [...TOOL_NAMES];
    for (const name of [...CORE_TOOL_NAMES, ...INSIGHTS_TOOL_NAMES]) {
      if (!fullSet.has(name)) {
        fullSet.add(name);
        out.push(name);
      }
    }
    return out;
  }
  const out: string[] = [...CORE_TOOL_NAMES];
  const seen = new Set<string>(out);
  const extensions: ReadonlyArray<readonly [ToolProfile, readonly string[]]> = [
    ["wiki", WIKI_TOOL_NAMES],
    ["history", HISTORY_TOOL_NAMES],
    ["insights", INSIGHTS_TOOL_NAMES],
  ];
  for (const [profile, names] of extensions) {
    if (!profiles.includes(profile)) continue;
    for (const name of names) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
  }
  return out;
}

function buildAllRegistrations(
  context: CausorynContext,
  options: {
    readonly isFullProfile: boolean;
    readonly activeToolNames: readonly string[];
  },
): ReadonlyMap<string, ToolRegistration> {
  const registrations: ToolRegistration[] = [
    ...buildCoreDiscoveryRegistrations(context, { activeToolNames: options.activeToolNames }),
    ...buildWorkflowExtensionRegistrations(context, { isFullProfile: options.isFullProfile }),
    ...buildWikiNotesRegistrations(context),
    ...buildInsightsRegistrations(context),
  ];
  const byName = new Map<string, ToolRegistration>();
  for (const reg of registrations) {
    byName.set(reg.name, reg);
  }
  return byName;
}

/**
 * Binds CausorynContext to an MCP McpServer using the selected tool profile
 * (defaults to `core` with 11 lean consolidated tools and `outputSchemaProfile: "omit"`).
 */
export function createCausorynMcpServer(
  context: CausorynContext,
  options: CreateCausorynServerOptions = {},
): McpServer {
  const outputSchemaProfile: OutputSchemaProfile = options.outputSchemaProfile ?? "omit";
  const profiles = normalizeProfiles(options.toolProfile ?? context.config.toolProfile ?? "core");
  const isFullProfile = profiles.includes("full");
  const activeToolNames = resolveProfileToolNames(profiles);
  const allRegistrations = buildAllRegistrations(context, {
    isFullProfile,
    activeToolNames,
  });

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions: buildServerInstructions(activeToolNames, {
        liveWatch: options.liveWatch === true,
      }),
    },
  );
  const callLimits = options.callLimits ?? DEFAULT_CALL_LIMITS;
  const indexWaitMs = options.indexWaitTimeoutMs ?? DEFAULT_SERVER_INDEX_WAIT_MS;
  const limiter = new CallLimiter(callLimits, { logger: context.logger });

  for (const name of activeToolNames) {
    const registration = allRegistrations.get(name);
    if (registration === undefined) continue;
    const deprecatedReplacement = DEPRECATED_TOOL_REPLACEMENTS[registration.name];
    const effectiveDescription =
      isFullProfile && deprecatedReplacement !== undefined
        ? `${registration.description} (Deprecated: use ${deprecatedReplacement})`
        : registration.description;

    /* @mcp-codemod-error Could not verify `inputSchema` is a schema object. Raw shapes are deprecated in v2 — pass a Standard Schema object (e.g. z.object({ … })); no change is needed if it already is one. */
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
        const runCall = async (callSignal: AbortSignal): Promise<CallToolResult> => {
          const hookContext: BeforeToolCallContext = {
            toolName: registration.name,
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
            await options.beforeToolCall(registration.name, hookContext);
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
  return server;
}
