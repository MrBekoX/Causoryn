import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CheckOutputError, resolveOutputTarget, writeReportFile } from "../src/check/output-writer.js";

/**
 * `--output` protection of the workspace's `.git` and `.causoryn` by file identity (C3,
 * SEC-3), and the Windows device-name rules for the file name (SEC-5). A lexical
 * comparison is not enough: a link, a gitfile or an 8.3 short name reaches the same
 * directory under another spelling.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function layout(): { readonly cwd: string; readonly workspace: string; readonly elsewhere: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-ident-"));
  dirs.push(base);
  const cwd = path.join(base, "cwd");
  const workspace = path.join(base, "workspace");
  const elsewhere = path.join(base, "elsewhere");
  for (const dir of [cwd, workspace, elsewhere]) mkdirSync(dir, { recursive: true });
  return { cwd, workspace, elsewhere };
}

function expectRefused(fn: () => void, fragment: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(CheckOutputError);
  expect((caught as CheckOutputError).message).toContain(fragment);
}

function dirLinksWork(): boolean {
  const probe = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-dirlink-probe-"));
  dirs.push(probe);
  try {
    mkdirSync(path.join(probe, "target"));
    symlinkSync(path.join(probe, "target"), path.join(probe, "link"), "junction");
    return true;
  } catch {
    return false;
  }
}

describe("a linked .git or .causoryn is protected by identity", () => {
  it.skipIf(!dirLinksWork())("refuses an output inside the directory a linked .git points to", () => {
    const { cwd, workspace, elsewhere } = layout();
    const realGitDir = path.join(elsewhere, "real-git");
    mkdirSync(realGitDir);
    symlinkSync(realGitDir, path.join(workspace, ".git"), "junction");
    const target = path.join(realGitDir, "report.sarif");
    expectRefused(() => writeReportFile({ target, content: "x", cwd, workspaceRoot: workspace }), "inside");
    expect(existsSync(target)).toBe(false);
  });

  it.skipIf(!dirLinksWork())("refuses an output inside the directory a linked .causoryn points to", () => {
    const { cwd, workspace, elsewhere } = layout();
    const realDir = path.join(elsewhere, "real-causoryn");
    mkdirSync(path.join(realDir, "nested"), { recursive: true });
    symlinkSync(realDir, path.join(workspace, ".causoryn"), "junction");
    const target = path.join(realDir, "nested", "report.sarif");
    expectRefused(() => writeReportFile({ target, content: "x", cwd, workspaceRoot: workspace }), "inside");
    expect(existsSync(target)).toBe(false);
  });

  it("protects the git directory a gitfile points to (relative and absolute)", () => {
    for (const absolute of [false, true]) {
      const { cwd, workspace, elsewhere } = layout();
      const gitDir = path.join(elsewhere, "main.git", "worktrees", "wt");
      mkdirSync(gitDir, { recursive: true });
      const pointer = absolute ? gitDir : path.relative(workspace, gitDir);
      writeFileSync(path.join(workspace, ".git"), `gitdir: ${pointer}\n`);
      const target = path.join(gitDir, "report.sarif");
      expectRefused(() => writeReportFile({ target, content: "x", cwd, workspaceRoot: workspace }), "inside");
      expect(existsSync(target)).toBe(false);
    }
  });

  it("still allows an unrelated directory next to a gitfile workspace", () => {
    const { cwd, workspace, elsewhere } = layout();
    const gitDir = path.join(elsewhere, "main.git");
    mkdirSync(gitDir);
    writeFileSync(path.join(workspace, ".git"), `gitdir: ${gitDir}\n`);
    const target = path.join(elsewhere, "report.sarif");
    writeReportFile({ target, content: "ok\n", cwd, workspaceRoot: workspace });
    expect(readFileSync(target, "utf8")).toBe("ok\n");
  });

  it.skipIf(process.platform !== "win32")("refuses the 8.3 short-name spelling of .git", (context) => {
    const { cwd, workspace } = layout();
    const gitDir = path.join(workspace, ".git");
    mkdirSync(gitDir);
    let short = gitDir;
    try {
      short = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:CAUSORYN_TEST_PATH).ShortPath",
        ],
        { env: { ...process.env, CAUSORYN_TEST_PATH: gitDir }, encoding: "utf8" },
      ).trim();
    } catch {
      context.skip();
    }
    if (short.length === 0 || short.toLowerCase() === gitDir.toLowerCase() || !short.includes("~")) {
      context.skip();
      return;
    }
    const target = path.join(short, "report.sarif");
    expectRefused(() => writeReportFile({ target, content: "x", cwd, workspaceRoot: workspace }), "inside");
    expect(existsSync(path.join(gitDir, "report.sarif"))).toBe(false);
  });
});

describe("SEC-5: DOS device names and colons in the output file name", () => {
  const refused = ["CON", "con.sarif", "NUL.txt", "aux.", "PRN .sarif", "COM1", "lpt9.log", "CONIN$", "Com3.json", "report:stream", "C:report.sarif"];
  for (const name of refused) {
    it(`refuses ${JSON.stringify(name)} on every platform`, () => {
      const { cwd, workspace, elsewhere } = layout();
      expectRefused(
        () => resolveOutputTarget({ target: path.join(elsewhere, name), cwd, workspaceRoot: workspace }),
        "device name",
      );
    });
  }

  it("allows names that only look similar", () => {
    const { cwd, workspace, elsewhere } = layout();
    for (const name of ["console.sarif", "communist.sarif", "com10.sarif", "conf.sarif", "aux1.sarif", "report.sarif"]) {
      expect(() => resolveOutputTarget({ target: path.join(elsewhere, name), cwd, workspaceRoot: workspace }), name).not.toThrow();
    }
  });
});
