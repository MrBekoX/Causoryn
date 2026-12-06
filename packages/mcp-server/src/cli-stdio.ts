import type { McpServerFactory } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { runCheckCommand } from "./check/check-main.js";
import { createCausorynContext, type CausorynContext, type ContextOverrides } from "./context.js";
import { logLine } from "./log-escape.js";
import { reportNpxLaunchShell } from "./npx-shell-tripwire.js";
import { bindStdioLifecycle, reportStdioError } from "./runtime/process-lifecycle.js";
import { createRootsWorkspaceBinder, type RootsWorkspaceBinder } from "./runtime/roots-binder.js";
import { createCausorynServerFactory, createServerRuntime } from "./runtime/server-runtime.js";
import {
  buildWorkspaceAutoConfig,
  createDynamicCausorynContext,
  inspectProjectRootSafety,
  parseMcpCliArgs,
  prepareWorkspaceDatabase,
  resolveMcpServerSettings,
  type McpServerSettings,
  type ParsedMcpCliArgs,
} from "./runtime-cli.js";
import type { BeforeToolCallContext, BeforeToolCallOutcome } from "./server.js";
import { describeStartupError, refuseStartup } from "./startup-refusal.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

/**
 * Zero-config CLI / Plugin MCP stdio entrypoint (`causoryn mcp ...`).
 *
 * stdout discipline: this process writes ONLY MCP JSON-RPC frames to stdout;
 * all logs are written to stderr via `console.error`.
 *
 * A fatal startup error (CLI arguments, CAUSORYN_CONFIG, settings, workspace
 * preparation) goes through `refuseStartup`: the stderr line as before, then
 * JSON-RPC error -32000 answers until the host's `initialize` is answered, and
 * exit code 2 (see startup-refusal.ts).
 *
 * Started through npx on POSIX, it first checks which `sh` npm ran before it
 * (npx-shell-tripwire.ts): a shell other than the system one is reported on
 * stderr and in causoryn_status `warnings`.
 */

const NON_BLOCKING_BOOT_TOOLS: ReadonlySet<string> = new Set([
  "causoryn_status",
  "causoryn_get_capabilities",
  "causoryn_index_status",
  "causoryn_refresh_index",
]);

function hasNonEmptyAllowRoots(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const allowRoots = (value as Record<string, unknown>)["allowRoots"];
  return Array.isArray(allowRoots) && allowRoots.length > 0;
}

async function main(): Promise<void> {
  // Before anything else: npm already ran its shell, this only reports it.
  const launchWarnings = reportNpxLaunchShell();
  const launchOverrides = launchWarnings.length === 0 ? {} : { launchWarnings };

  let cliArgs: ParsedMcpCliArgs;
  try {
    cliArgs = parseMcpCliArgs(process.argv.slice(2));
  } catch (error) {
    return refuseStartup(
      `[causoryn] CLI argument error: ${error instanceof Error ? error.message : String(error)}`,
      `CLI argument error: ${describeStartupError(error)}`,
    );
  }

  const rawConfig = process.env.CAUSORYN_CONFIG;
  let parsed: unknown = {};
  if (rawConfig !== undefined && rawConfig.length > 0) {
    try {
      parsed = JSON.parse(rawConfig) as unknown;
    } catch (error) {
      // The parser's message quotes the value; only the stderr log carries it.
      return refuseStartup(
        `[causoryn] CAUSORYN_CONFIG is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        "CAUSORYN_CONFIG is not valid JSON",
      );
    }
  } else if (!cliArgs.hasCliActivation) {
    console.error(
      "[causoryn] CAUSORYN_CONFIG unset; using safe default allowRoots: [] (workspace tools return WORKSPACE_NOT_AUTHORIZED)",
    );
  }

  // Same resolver as the bare stdio.ts entry (flags > environment > CAUSORYN_CONFIG).
  let settings: McpServerSettings;
  try {
    settings = resolveMcpServerSettings(cliArgs, process.env, parsed);
  } catch (error) {
    return refuseStartup(
      `[causoryn] configuration error: ${error instanceof Error ? error.message : String(error)}`,
      `configuration error: ${describeStartupError(error)}`,
    );
  }
  const { outputSchemaProfile, toolProfile, indexWaitTimeoutMs, callLimits, liveWatch } = settings;
  // Every context this process creates (also after a roots rebind) carries the launch
  // warnings and the opt-in live watcher.
  const contextOverrides: ContextOverrides = {
    ...launchOverrides,
    ...(liveWatch ? { liveWatch: true } : {}),
  };

  let activeContext: CausorynContext;
  let needsDynamicBinder = false;

  try {
    if (!cliArgs.hasCliActivation) {
      activeContext = createCausorynContext(parsed, contextOverrides);
    } else {
      const explicitRoots = cliArgs.roots.length > 0 || hasNonEmptyAllowRoots(parsed);
      if (explicitRoots) {
        if (cliArgs.bindCodexSandboxCwd === true) {
          console.error(
            "[causoryn] --bind-codex-sandbox-cwd ignored: the workspace is authorized by --root / CAUSORYN_CONFIG.allowRoots",
          );
        }
        const config = buildWorkspaceAutoConfig({
          roots: cliArgs.roots,
          autoDataDir: cliArgs.autoDataDir,
          ...(cliArgs.dataDir !== undefined ? { dataDir: cliArgs.dataDir } : {}),
          ...(cliArgs.client !== undefined ? { client: cliArgs.client } : {}),
          rawBaseConfig: parsed,
        });
        // Legacy graph-<client>.sqlite -> graph.sqlite before any connection opens.
        await prepareWorkspaceDatabase(config);
        activeContext = createDynamicCausorynContext(
          createCausorynContext(config, {
            deferAutoIndex: true,
            ...(cliArgs.client === undefined ? {} : { hostLabel: cliArgs.client }),
            ...contextOverrides,
          }),
        );
      } else if (cliArgs.allowCwd || cliArgs.bindCodexSandboxCwd === true) {
        // Without --allow-cwd the cwd is never inspected: only the Codex sandbox state may bind.
        const cwdSafety = cliArgs.allowCwd
          ? inspectProjectRootSafety(process.cwd(), {
              ...(cliArgs.dataDir !== undefined ? { dataDir: cliArgs.dataDir } : {}),
            })
          : undefined;
        if (cwdSafety?.safe === true) {
          const config = buildWorkspaceAutoConfig({
            roots: [cwdSafety.canonicalRoot],
            autoDataDir: cliArgs.autoDataDir,
            ...(cliArgs.dataDir !== undefined ? { dataDir: cliArgs.dataDir } : {}),
            ...(cliArgs.client !== undefined ? { client: cliArgs.client } : {}),
            rawBaseConfig: parsed,
          });
          await prepareWorkspaceDatabase(config);
          activeContext = createDynamicCausorynContext(
            createCausorynContext(config, {
              deferAutoIndex: true,
              ...(cliArgs.client === undefined ? {} : { hostLabel: cliArgs.client }),
              ...contextOverrides,
            }),
          );
          activeContext.logger(
            logLine`[causoryn] authorized workspace via --allow-cwd: ${cwdSafety.canonicalRoot} (workspaceId=${activeContext.config.workspaceId})`,
          );
        } else {
          const fallbackConfig = buildWorkspaceAutoConfig({
            roots: [],
            autoDataDir: false,
            rawBaseConfig: parsed,
          });
          activeContext = createDynamicCausorynContext(
            createCausorynContext(fallbackConfig, { deferAutoIndex: true, ...contextOverrides }),
          );
        }
        needsDynamicBinder = true;
      } else {
        console.error(
          "[causoryn] no workspace root specified (no --root or --allow-cwd); using safe default allowRoots: []",
        );
        const config = buildWorkspaceAutoConfig({
          roots: [],
          autoDataDir: false,
          rawBaseConfig: parsed,
        });
        activeContext = createCausorynContext(config, contextOverrides);
      }
    }
  } catch (error) {
    return refuseStartup(
      `[causoryn] startup failed: ${error instanceof Error ? error.message : String(error)}`,
      `startup failed: ${describeStartupError(error)}`,
    );
  }

  // One binder for the process, built before the first connection: a 2025-era instance
  // attaches its handshake to it, and a 2026-07-28 call reaches it through the hook.
  let rootsBinder: RootsWorkspaceBinder | undefined;
  if (needsDynamicBinder && "rebind" in activeContext) {
    try {
      rootsBinder = createRootsWorkspaceBinder(
        activeContext as ReturnType<typeof createDynamicCausorynContext>,
        {
          allowCwd: cliArgs.allowCwd,
          ...(cliArgs.bindCodexSandboxCwd === true ? { bindCodexSandboxCwd: true } : {}),
          ...(cliArgs.allowCwd && activeContext.config.allowRoots.length === 0
            ? { cwd: process.cwd() }
            : {}),
          autoDataDir: cliArgs.autoDataDir,
          ...(cliArgs.dataDir !== undefined ? { dataDir: cliArgs.dataDir } : {}),
          ...(cliArgs.client !== undefined ? { client: cliArgs.client } : {}),
          rawBaseConfig: parsed,
          // Each roots or sandbox rebind builds a new context: it keeps the launch warnings.
          contextOverrides,
        },
      );
    } catch (error) {
      return refuseStartup(
        `[causoryn] startup failed: ${error instanceof Error ? error.message : String(error)}`,
        `startup failed: ${describeStartupError(error)}`,
      );
    }
  }
  const beforeToolCallHook = rootsBinder?.beforeToolCall;

  const runtime = createServerRuntime(activeContext, {
    outputSchemaProfile,
    toolProfile,
    indexWaitTimeoutMs,
    callLimits,
    liveWatch,
    // Defer the initial background indexing briefly so MCP initialize + tools/list stay instant.
    startDeferredIndexOnConnect: cliArgs.hasCliActivation,
    ...(cliArgs.hasCliActivation
      ? {
          beforeToolCall: async (
            toolName: string,
            hookContext?: BeforeToolCallContext,
          ): Promise<BeforeToolCallOutcome> => {
            if (beforeToolCallHook !== undefined) {
              return beforeToolCallHook(toolName, hookContext);
            }
            if (toolName === "causoryn_status" || toolName === "causoryn_index_status") {
              activeContext.startDeferredIndex?.();
            } else if (!NON_BLOCKING_BOOT_TOOLS.has(toolName)) {
              await activeContext.waitForInitialIndex?.({
                timeoutMs: indexWaitTimeoutMs,
                ...(hookContext?.signal === undefined ? {} : { signal: hookContext.signal }),
                ...(hookContext?.progressToken === undefined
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
            return undefined;
          },
        }
      : {}),
  }, { rootsBinder });

  const factory: McpServerFactory = createCausorynServerFactory(runtime);

  // The factory serves both protocol eras; the 2025 handshake stays enabled.
  const handle = serveStdio(factory, { legacy: "serve", onerror: reportStdioError });
  // The context lives as long as the process, not as long as one server instance.
  bindStdioLifecycle(handle, () => {
    activeContext.close();
  });
  activeContext.logger(`causoryn mcp server ready (${SERVER_NAME}@${SERVER_VERSION})`);
}

/**
 * `causoryn check ...`: the CI mode. It shares this bundle with `causoryn mcp` but never
 * starts an MCP server; stdout carries only the report and the exit code is 0, 1 or 2.
 */
function startCheck(): void {
  // A stdout that cannot be written (a closed pipe, a full disk) is reported by the write
  // callback and, a tick later, as an 'error' event. The permanent listener keeps that event
  // from ending the process with a stack trace; the failure still reaches the caller, which
  // turns it into exit code 2 and one error line. A stderr that is gone has no one to tell.
  let stdoutFailure: Error | undefined;
  process.stdout.on("error", (error: Error) => {
    stdoutFailure ??= error;
  });
  process.stderr.on("error", () => undefined);
  runCheckCommand(process.argv.slice(3), {
    cwd: process.cwd(),
    env: process.env,
    stdout: (text) =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(text, (error?: Error | null) => {
          const failure = error ?? stdoutFailure;
          if (failure === undefined || failure === null) resolve();
          else reject(failure);
        });
      }),
    stderr: (text) => {
      process.stderr.write(text);
    },
    version: SERVER_VERSION,
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`[causoryn] error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 2;
    },
  );
}

if (process.argv[2] === "check") {
  startCheck();
} else {
  main().catch((error: unknown) => {
    void refuseStartup(
      `[causoryn] startup failed: ${error instanceof Error ? error.message : String(error)}`,
      `startup failed: ${describeStartupError(error)}`,
    );
  });
}
