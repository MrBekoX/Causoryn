import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createCausorynContext, type CausorynContext } from "./context.js";
import { bindStdioLifecycle, createStdioWire, reportStdioError } from "./runtime/process-lifecycle.js";
import { createCausorynServerFactory, createServerRuntime } from "./runtime/server-runtime.js";
import {
  parseMcpCliArgs,
  resolveMcpServerSettings,
  type McpServerSettings,
} from "./runtime-cli.js";
import { SERVER_NAME, SERVER_VERSION } from "./version.js";

/**
 * Local stdio giriş noktası (TŞ v2.1 §10, ADR-003).
 *
 * stdout disiplini: bu süreç stdout'a YALNIZCA MCP protokol trafiği
 * yazar (SDK StdioServerTransport); her log console.error ile STDERR'e
 * gider (TŞ §10.1). Konfigürasyon `CAUSORYN_CONFIG` ortam değişkeninden
 * JSON olarak okunur (TŞ §20 ortam değişkeni ilkesi); verilmezse güvenli
 * default kullanılır (allowRoots: [] → tüm workspace araçları
 * WORKSPACE_NOT_AUTHORIZED döner, hiçbir kök sessizce yetkilendirilmez).
 *
 * Kullanım:
 *   CAUSORYN_CONFIG='{"allowRoots":["/abs/root"]}' node src/stdio.ts
 */

function main(): void {
  const rawConfig = process.env.CAUSORYN_CONFIG;
  let parsed: unknown = {};
  if (rawConfig !== undefined && rawConfig.length > 0) {
    try {
      parsed = JSON.parse(rawConfig) as unknown;
    } catch (error) {
      console.error(
        `[causoryn] CAUSORYN_CONFIG is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
      process.exit(2);
    }
  } else {
    console.error(
      "[causoryn] CAUSORYN_CONFIG is not set; using the safe default allowRoots: [] (workspace tools return WORKSPACE_NOT_AUTHORIZED)",
    );
  }

  // Same resolver as the `causoryn mcp` entry (cli-stdio.ts); this entry takes
  // no CLI flags, so only the environment and CAUSORYN_CONFIG apply.
  let settings: McpServerSettings;
  try {
    settings = resolveMcpServerSettings(parseMcpCliArgs([]), process.env, parsed);
  } catch (error) {
    console.error(
      `[causoryn] configuration error: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2);
  }

  let context: CausorynContext;
  try {
    context = createCausorynContext(parsed, settings.liveWatch ? { liveWatch: true } : {});
  } catch (error) {
    console.error(
      `[causoryn] startup failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(2); // never döner; context akış aşağısında tanımlıdır
  }

  const runtime = createServerRuntime(context, {
    outputSchemaProfile: settings.outputSchemaProfile,
    toolProfile: settings.toolProfile,
    indexWaitTimeoutMs: settings.indexWaitTimeoutMs,
    callLimits: settings.callLimits,
    liveWatch: settings.liveWatch,
  });
  // The factory serves both protocol eras; the 2025 handshake stays enabled.
  const wire = createStdioWire();
  const handle = serveStdio(createCausorynServerFactory(runtime), {
    legacy: "serve",
    transport: wire,
    onerror: reportStdioError,
  });
  bindStdioLifecycle(
    handle,
    () => {
      context.close();
    },
    { wire },
  );
  // Hazır logu: yalnızca stderr (stdout-safi testi bu satırı bekler).
  context.logger(`causoryn mcp server ready (${SERVER_NAME}@${SERVER_VERSION})`);
}

main();
