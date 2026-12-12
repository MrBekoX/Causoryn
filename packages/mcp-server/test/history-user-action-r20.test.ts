import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";

import { setHistoryAnalysisWorkerEntryForTesting } from "../src/history-commit-analysis.js";
import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../src/index.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  setHistoryAnalysisWorkerEntryForTesting(undefined);
  delete process.env["CAUSORYN_HISTORY_MAX_ANALYSIS_MS"];
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

describe("R-20(2): compare_architecture analysis-deadline-exceeded userAction mentions CAUSORYN_HISTORY_MAX_ANALYSIS_MS", () => {
  it("returns targeted userAction instead of generic maxNodes/maxSymbols guidance", async () => {
    const root = makeTempDir("causoryn-r20-deadline-");
    const git = (...args: string[]): void => {
      execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, stdio: "pipe" });
    };
    git("init", "-b", "main");
    git("config", "user.email", "test@causoryn.local");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    git("add", "-A");
    git("commit", "-m", "v1");
    git("tag", "v1");
    writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
    git("add", "-A");
    git("commit", "-m", "v2");
    git("tag", "v2");

    const workerDir = makeTempDir("causoryn-r20-worker-");
    const workerPath = path.join(workerDir, "busy.mjs");
    writeFileSync(workerPath, "for (;;) {}\n", "utf8");
    setHistoryAnalysisWorkerEntryForTesting(workerPath);
    process.env["CAUSORYN_HISTORY_MAX_ANALYSIS_MS"] = "800";

    const context = createCausorynContext(
      { workspaceId: "r20-deadline", allowRoots: [root], autoIndex: false },
      { logger: () => {} },
    );
    const server = createCausorynMcpServer(context, { toolProfile: "history" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "r20-test", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    cleanups.push(() => {
      void client.close();
      void server.close();
      context.close();
    });

    const result = (await client.callTool({
      name: "causoryn_compare_architecture",
      arguments: { baseRef: "v1", targetRef: "v2" },
    })) as CallToolResult;
    const envelope = EnvelopeSchema.parse(result.structuredContent);
    expect(envelope.status).toBe("error");
    expect(envelope.error?.code).toBe("LIMIT_EXCEEDED");
    expect(envelope.error?.message).toContain("analysis-deadline-exceeded");
    expect(envelope.error?.userAction).toContain("CAUSORYN_HISTORY_MAX_ANALYSIS_MS");
    expect(envelope.error?.userAction).not.toContain("maxNodes");
  }, 120_000);
});
