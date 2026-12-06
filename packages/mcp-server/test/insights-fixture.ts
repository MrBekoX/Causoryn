/**
 * Throwaway workspace for the insights tool tests: a tiny TypeScript project in a
 * real git repository with a deterministic history (fixed identities and dates, no
 * user or system git configuration). Lives under `os.tmpdir()`.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import {
  createCausorynContext,
  createCausorynMcpServer,
  type CausorynContext,
  type CreateCausorynServerOptions,
} from "../src/index.js";

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const IDENTITY = { name: "Fixture Author", email: "fixture.author@causoryn.invalid" };

export interface InsightsWorkspace {
  readonly root: string;
  write(relativePath: string, content: string): void;
  git(args: readonly string[], env?: Record<string, string>): string;
  commit(message: string, isoDate: string): string;
  dispose(): void;
}

export function createInsightsWorkspace(options: { readonly git: boolean } = { git: true }): InsightsWorkspace {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-insights-mcp-")));
  const baseEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
  };
  const git = (args: readonly string[], env: Record<string, string> = {}): string =>
    execFileSync("git", ["-C", root, ...args], {
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      env: { ...baseEnv, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
  if (options.git) {
    git(["init", "-q", "-b", "main"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["config", "user.name", IDENTITY.name]);
    git(["config", "user.email", IDENTITY.email]);
  }
  return {
    root,
    write(relativePath, content) {
      const target = path.join(root, ...relativePath.split("/"));
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    },
    git,
    commit(message, isoDate) {
      git(["add", "-A"]);
      git(["commit", "-q", "--allow-empty", "-m", message], {
        GIT_AUTHOR_NAME: IDENTITY.name,
        GIT_AUTHOR_EMAIL: IDENTITY.email,
        GIT_AUTHOR_DATE: isoDate,
        GIT_COMMITTER_NAME: IDENTITY.name,
        GIT_COMMITTER_EMAIL: IDENTITY.email,
        GIT_COMMITTER_DATE: isoDate,
      });
      return git(["rev-parse", "HEAD"]).trim();
    },
    dispose() {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** The shared TypeScript project: one unused declared dependency, one dead function, one orphan file. */
export function writeProject(workspace: InsightsWorkspace, revision: number): void {
  workspace.write(
    "package.json",
    JSON.stringify(
      {
        name: "fixture-insights",
        version: "1.0.0",
        main: "src/index.ts",
        dependencies: { lodash: "^4.17.21", "left-pad": "^1.3.0" },
      },
      null,
      2,
    ),
  );
  workspace.write(
    "src/index.ts",
    [
      'import _ from "lodash";',
      'import { helper } from "./util";',
      "",
      `// revision ${String(revision)}`,
      "export function main(): number {",
      "  return helper(1) + _.size([1]);",
      "}",
      "",
    ].join("\n"),
  );
  workspace.write(
    "src/util.ts",
    [
      `// revision ${String(revision)}`,
      "export function helper(n: number): number {",
      "  return n + 1;",
      "}",
      "",
      "export function unusedHelper(n: number): number {",
      "  return n * 2;",
      "}",
      "",
    ].join("\n"),
  );
  workspace.write("src/orphan.ts", 'export function orphanFn(): string {\n  return "orphan";\n}\n');
  workspace.write("CODEOWNERS", "* @team-all\nsrc/util.ts @team-util\n");
}

/** Four commits; src/index.ts and src/util.ts change together every time. */
export function commitHistory(workspace: InsightsWorkspace): string {
  const dates = [
    "2024-03-01T10:00:00+00:00",
    "2024-03-02T10:00:00+00:00",
    "2024-03-03T10:00:00+00:00",
    "2024-03-04T10:00:00+00:00",
  ];
  let tip = "";
  dates.forEach((date, index) => {
    writeProject(workspace, index + 1);
    tip = workspace.commit(`revision ${String(index + 1)}`, date);
  });
  return tip;
}

export interface ToolEnvelope {
  readonly status: string;
  readonly snapshotId: string | null;
  readonly warnings: readonly string[];
  readonly coverage: unknown;
  readonly data: Record<string, unknown> | null;
  readonly error: { readonly code: string; readonly message: string; readonly userAction: string } | null;
}

export interface Connected {
  readonly client: Client;
  readonly context: CausorynContext;
  readonly call: (tool: string, args: Record<string, unknown>) => Promise<ToolEnvelope>;
  readonly raw: (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;
  readonly close: () => Promise<void>;
}

/** Connects an in-memory MCP client to a server over `root` (indexed at start) with the given profile. */
export async function connectWorkspace(
  root: string,
  serverOptions: CreateCausorynServerOptions = { toolProfile: "insights", outputSchemaProfile: "full" },
): Promise<Connected> {
  const logs: string[] = [];
  const context = createCausorynContext(
    { workspaceId: "default", allowRoots: [root], autoIndex: true },
    { logger: (message) => logs.push(message) },
  );
  const server = createCausorynMcpServer(context, serverOptions);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const raw = async (tool: string, args: Record<string, unknown>): Promise<CallToolResult> =>
    (await client.callTool({ name: tool, arguments: args })) as CallToolResult;
  return {
    client,
    context,
    raw,
    call: async (tool, args) => (await raw(tool, args)).structuredContent as unknown as ToolEnvelope,
    close: async () => {
      await client.close();
      await server.close();
      context.close();
    },
  };
}
