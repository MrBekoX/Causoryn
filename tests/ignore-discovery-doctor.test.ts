import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { formatDoctorReportText, runDoctor, type ToolchainProbeFn } from "../packages/causoryn/src/index.js";
import { inspectIgnoreDiscoveryNotices } from "../packages/causoryn/src/doctor.js";
import { buildWorkspaceAutoConfig } from "../packages/mcp-server/src/index.js";
import type { IgnoreDiscoveryBudgets } from "../packages/mcp-server/src/workspace-ignore-discovery.js";

/**
 * `causoryn doctor` has no workspace of its own, but it already scans the
 * per-workspace data directories (`~/.causoryn/workspaces/*`). The MCP server
 * records there, when it builds a workspace's configuration with
 * `--auto-data-dir`, whether ignore discovery ran out of a work budget
 * (`ignore-discovery-notice.json`, removed again by a later complete run), and
 * doctor lists those workspaces read-only. Like the legacy index check this is
 * advisory: it changes neither the overall status nor the exit code.
 */

const NOTICE_FILE = "ignore-discovery-notice.json";

const absentToolchains: ToolchainProbeFn = () => ({
  available: false,
  version: null,
  detail: "ENOENT",
  failure: "not-found",
});

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeSandbox(): { home: string; repo: string } {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-discovery-doctor-")));
  tempDirs.push(base);
  const home = path.join(base, "home");
  const repo = path.join(home, "projects", "wide-service");
  mkdirSync(path.join(repo, "src"), { recursive: true });
  writeFileSync(path.join(repo, ".gitignore"), "build/\n");
  writeFileSync(path.join(repo, "src", "app.ts"), "export const a = 1;\n");
  for (const name of ["alpha", "beta", "gamma"]) {
    mkdirSync(path.join(repo, `pkg-${name}`), { recursive: true });
    writeFileSync(path.join(repo, `pkg-${name}`, ".gitignore"), "out/\n");
  }
  return { home, repo };
}

function buildConfig(home: string, repo: string, budgets?: IgnoreDiscoveryBudgets): string {
  const config = buildWorkspaceAutoConfig({
    roots: [repo],
    autoDataDir: true,
    homeDir: home,
    env: {},
    rawBaseConfig: { autoIndex: false },
    logger: () => {},
    ...(budgets === undefined ? {} : { ignoreDiscoveryBudgets: budgets }),
  });
  return path.dirname(config.storage.dataDbPath as string);
}

function doctorOf(home: string) {
  return runDoctor({
    homeDir: home,
    codexHomeDir: path.join(home, ".codex"),
    packageRoot: path.join(home, "no-package"),
    nodeVersion: "24.10.0",
    probeToolchain: absentToolchains,
  });
}

function snapshotTree(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = statSync(full);
      out.push(`${path.relative(root, full)}|${st.isDirectory() ? "d" : String(st.size)}|${String(st.mtimeMs)}`);
      if (st.isDirectory()) walk(full);
    }
  };
  walk(root);
  return out;
}

describe("doctor: ignore discovery budget notices of the workspace data directories", { timeout: 60_000 }, () => {
  it("lists a workspace whose last discovery ran out of a budget, and nothing once a run completes", () => {
    const { home, repo } = makeSandbox();
    const dataDir = buildConfig(home, repo, { maxDirectoryEntries: 2 });
    const noticeFile = path.join(dataDir, NOTICE_FILE);
    expect(lstatSync(noticeFile).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(noticeFile, "utf8"))).toMatchObject({ limitReached: "directory-entries", root: repo });

    const before = snapshotTree(home);
    const report = doctorOf(home);
    // Read-only.
    expect(snapshotTree(home)).toEqual(before);
    expect(report.ignoreDiscovery.status).toBe("warn");
    expect(report.ignoreDiscovery.workspaces).toEqual([
      { workspaceDataDir: dataDir, root: repo, limitReached: "directory-entries" },
    ]);
    expect(report.ignoreDiscovery.detail).toContain("directory-entries");
    const text = formatDoctorReportText(report);
    expect(text).toContain("[Ignore Discovery] WARN");
    expect(text).toContain(`${repo}: directory-entries budget`);

    // Advisory only: the overall status is decided by the other checks.
    const withoutNotice = { ...report, ignoreDiscovery: { ...report.ignoreDiscovery, status: "ok" as const, workspaces: [] } };
    expect(formatDoctorReportText(withoutNotice).split("\n")[0]).toBe(text.split("\n")[0]);

    // A later complete run removes the notice.
    expect(buildConfig(home, repo)).toBe(dataDir);
    expect(() => lstatSync(noticeFile)).toThrow();
    const clean = doctorOf(home);
    expect(clean.ignoreDiscovery.status).toBe("ok");
    expect(clean.ignoreDiscovery.workspaces).toEqual([]);
    expect(formatDoctorReportText(clean)).toContain("[Ignore Discovery] OK");
  });

  it("records the negation-work budget too", () => {
    const { home, repo } = makeSandbox();
    writeFileSync(path.join(repo, ".gitignore"), "*.log\n!keep.log\nbuild/\n");
    buildConfig(home, repo, { maxNegationWork: 1 });
    expect(doctorOf(home).ignoreDiscovery.workspaces.map((w) => w.limitReached)).toEqual(["negation-work"]);
  });

  it("ignores notice files it cannot trust (not JSON, unknown budget, oversized, not a regular file)", () => {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-discovery-doctor-bad-")));
    tempDirs.push(base);
    const workspaces = path.join(base, "workspaces");
    const write = (name: string, content: string): void => {
      mkdirSync(path.join(workspaces, name), { recursive: true });
      writeFileSync(path.join(workspaces, name, NOTICE_FILE), content);
    };
    write("a-000000000001", "not json");
    write("b-000000000002", JSON.stringify({ format: "causoryn-ignore-discovery-notice", version: 1, limitReached: "everything", root: "/x" }));
    write("c-000000000003", JSON.stringify({ format: "causoryn-ignore-discovery-notice", version: 1, limitReached: "match-work", root: "x".repeat(70_000) }));
    mkdirSync(path.join(workspaces, "d-000000000004", NOTICE_FILE), { recursive: true });
    write("e-000000000005", JSON.stringify({ format: "causoryn-ignore-discovery-notice", version: 1, limitReached: "match-work", root: "/srv/repo" }));
    const check = inspectIgnoreDiscoveryNotices([workspaces]);
    expect(check.workspaces).toEqual([
      { workspaceDataDir: path.join(workspaces, "e-000000000005"), root: "/srv/repo", limitReached: "match-work" },
    ]);
  });
});
