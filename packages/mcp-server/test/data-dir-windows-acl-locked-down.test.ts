import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The server on a locked-down Windows machine (F41 / F48): when Windows
 * PowerShell runs in ConstrainedLanguage mode (AppLocker / WDAC script
 * enforcement) or cannot run at all, the server still checks its data
 * directory (windows-acl.ts, inspectWindowsAclsTiered), starts, and says
 * which method it used and its limitation in the startup warnings that
 * causoryn_status reports and on stderr.
 *
 * AppLocker and WDAC cannot be set up in a test: every Windows PowerShell run
 * of the server is switched to ConstrainedLanguage first (what script
 * enforcement does to `-Command`), or fails to start. The check without
 * PowerShell anchors on the account's profile directory, which the test
 * points at a sandbox folder (os.userInfo is mocked; USERPROFILE is never
 * used). Windows only.
 */

const machine = vi.hoisted(() => ({ powershell: "full" as "full" | "constrained" | "blocked", profile: undefined as string | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = ((command: string, args: readonly string[], ...rest: unknown[]) => {
    if (String(command).toLowerCase().endsWith("powershell.exe")) {
      if (machine.powershell === "blocked") {
        const error = Object.assign(new Error(`spawnSync ${command} EACCES`), { code: "EACCES" });
        return { pid: 0, output: [null, "", ""], stdout: "", stderr: "", status: null, signal: null, error };
      }
      if (machine.powershell === "constrained") {
        const script = `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${String(args.at(-1))}`;
        return (actual.spawnSync as (...a: unknown[]) => unknown)(command, [...args.slice(0, -1), script], ...rest);
      }
    }
    return (actual.spawnSync as (...a: unknown[]) => unknown)(command, args, ...rest);
  }) as typeof actual.spawnSync;
  return { ...actual, spawnSync };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const userInfo = ((...args: Parameters<typeof actual.userInfo>) => {
    const info = actual.userInfo(...args);
    return machine.profile === undefined ? info : { ...info, homedir: machine.profile };
  }) as typeof actual.userInfo;
  return { ...actual, userInfo, default: { ...actual, userInfo } };
});

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { isOwnerOnlyDirectoryDacl, readWindowsSddl } from "../../../tests/helpers/windows-sddl.js";
import {
  buildWorkspaceAutoConfig,
  CausorynConfigError,
  createCausorynContext,
  createCausorynMcpServer,
  EnvelopeSchema,
  type CausorynContext,
} from "../src/index.js";
import { windowsAclMethodNotice } from "@causoryn/workspace/security";

const IS_WIN = process.platform === "win32";
const ICACLS = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");

const sandboxes: string[] = [];
const contexts: CausorynContext[] = [];

afterEach(() => {
  machine.powershell = "full";
  machine.profile = undefined;
  while (contexts.length > 0) contexts.pop()?.close();
  for (const dir of sandboxes.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeSandbox(): { root: string; project: string } {
  const root = mkdtempSync(path.join(tmpdir(), "causoryn-locked-down-"));
  sandboxes.push(root);
  const project = path.join(root, "projects", "acl-app");
  mkdirSync(path.join(project, "src"), { recursive: true });
  writeFileSync(path.join(project, "src", "app.ts"), "export const a = 1;\n");
  return { root, project };
}

function start(project: string, base: string, home: string): { context: CausorynContext; logs: string[]; dbPath: string } {
  const logs: string[] = [];
  const config = buildWorkspaceAutoConfig({ roots: [project], autoDataDir: true, dataDir: base, homeDir: home, env: {}, logger: () => {} });
  const context = createCausorynContext(config, { deferAutoIndex: true, logger: (message) => logs.push(message) });
  contexts.push(context);
  return { context, logs, dbPath: config.storage.dataDbPath as string };
}

async function statusWarnings(context: CausorynContext): Promise<readonly string[]> {
  const server = createCausorynMcpServer(context, { toolProfile: "core", outputSchemaProfile: "full" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
    const parsed = EnvelopeSchema.safeParse(result.structuredContent);
    expect(parsed.success).toBe(true);
    return (parsed as { success: true; data: { warnings: string[] } }).data.warnings;
  } finally {
    await client.close();
    await server.close();
  }
}

/** A folder whose ACL gives Users inherited Read & Execute, so Causoryn's own directories need narrowing. */
function sharedFolder(root: string): string {
  const shared = path.join(root, "shared");
  mkdirSync(shared);
  expect(spawnSync(ICACLS, [shared, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { shell: false, windowsHide: true }).status).toBe(0);
  return shared;
}

const ownedDirs = (dbPath: string): string[] => {
  const workspace = path.dirname(dbPath);
  return [path.dirname(workspace), workspace, path.join(workspace, "exports")];
};

describe.runIf(IS_WIN)("the data directory check on a locked-down Windows machine", { timeout: 120_000 }, () => {
  it("starts in ConstrainedLanguage mode: creates and narrows the data directory, and says how it checked it", async () => {
    const { root, project } = makeSandbox();
    machine.powershell = "constrained";
    const base = path.join(sharedFolder(root), "data");
    const { context, logs, dbPath } = start(project, base, path.join(root, "home"));
    expect(existsSync(dbPath)).toBe(true);
    // The test's own SDDL reader needs the full PowerShell.
    machine.powershell = "full";
    for (const dir of [base, ...ownedDirs(dbPath)]) {
      const sddl = readWindowsSddl(dir);
      expect(isOwnerOnlyDirectoryDacl(sddl), `${dir}: ${sddl.sddl}`).toBe(true);
    }
    const notice = windowsAclMethodNotice("constrained-powershell") as string;
    expect(context.startupWarnings).toContain(notice);
    expect(logs).toContain(`[causoryn] ${notice}`);
    expect(await statusWarnings(context)).toContain(notice);
  });

  it("starts without PowerShell for a data directory inside the profile, and refuses one outside it", async () => {
    const { root, project } = makeSandbox();
    machine.powershell = "blocked";
    const profile = path.join(root, "profile");
    mkdirSync(profile);
    machine.profile = profile;
    const base = path.join(profile, ".causoryn");
    const { context, logs, dbPath } = start(project, base, profile);
    expect(existsSync(dbPath)).toBe(true);
    // The test's own SDDL reader needs the full PowerShell.
    machine.powershell = "full";
    for (const dir of [base, ...ownedDirs(dbPath)]) expect(isOwnerOnlyDirectoryDacl(readWindowsSddl(dir)), dir).toBe(true);
    machine.powershell = "blocked";
    const notice = windowsAclMethodNotice("icacls") as string;
    expect(context.startupWarnings).toContain(notice);
    expect(logs).toContain(`[causoryn] ${notice}`);
    expect(await statusWarnings(context)).toContain(notice);
    // The scratch folder for icacls output is gone.
    expect(readdirSync(profile).filter((name) => name.startsWith(".causoryn-acl-"))).toEqual([]);

    const outside = path.join(root, "elsewhere", "data");
    let thrown: unknown;
    try {
      start(project, outside, profile);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CausorynConfigError);
    expect(String((thrown as Error).message)).toContain("does not resolve inside your user profile");
    expect(String((thrown as Error).message)).toContain("Choose a data directory inside your user profile");
    expect(existsSync(outside)).toBe(false);
  });

  it("has no such warning when the full check runs", () => {
    const { root, project } = makeSandbox();
    const { context, logs } = start(project, path.join(root, "data"), path.join(root, "home"));
    expect(context.startupWarnings).toEqual([]);
    expect(logs.some((line) => line.includes("ConstrainedLanguage") || line.includes("icacls.exe"))).toBe(false);
  });
});
