import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { CheckOutputError, resolveOutputTarget, writeReportFile } from "../src/check/output-writer.js";

/**
 * `--output <file>` safety (WP9-check): only a path the user names, never a directory,
 * a link, a missing parent, or git/Causoryn metadata of the analysed workspace.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function layout(): { readonly cwd: string; readonly workspace: string; readonly elsewhere: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-out-"));
  dirs.push(base);
  const cwd = path.join(base, "cwd");
  const workspace = path.join(base, "ws");
  const elsewhere = path.join(base, "elsewhere");
  for (const dir of [cwd, workspace, elsewhere, path.join(workspace, ".git"), path.join(workspace, ".causoryn")]) {
    mkdirSync(dir, { recursive: true });
  }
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

function symlinksWork(): boolean {
  const probe = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-link-probe-"));
  dirs.push(probe);
  try {
    writeFileSync(path.join(probe, "t"), "x");
    symlinkSync(path.join(probe, "t"), path.join(probe, "l"));
    return true;
  } catch {
    return false;
  }
}

describe("writeReportFile", () => {
  it("writes the report to a relative path resolved against the current directory", () => {
    const { cwd, workspace } = layout();
    writeReportFile({ target: "report.sarif", content: "{}\n", cwd, workspaceRoot: workspace });
    expect(readFileSync(path.join(cwd, "report.sarif"), "utf8")).toBe("{}\n");
  });

  it("writes outside the workspace and overwrites an earlier regular file", () => {
    const { cwd, workspace, elsewhere } = layout();
    const target = path.join(elsewhere, "r.sarif");
    writeFileSync(target, "old");
    writeReportFile({ target, content: "new\n", cwd, workspaceRoot: workspace });
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(readdirSync(elsewhere)).toEqual(["r.sarif"]);
  });

  it("allows a path inside the workspace only because the user named it explicitly", () => {
    const { cwd, workspace } = layout();
    writeReportFile({ target: path.join(workspace, "results.sarif"), content: "ok\n", cwd, workspaceRoot: workspace });
    expect(readFileSync(path.join(workspace, "results.sarif"), "utf8")).toBe("ok\n");
  });

  it("refuses a missing parent directory instead of creating it", () => {
    const { cwd, workspace, elsewhere } = layout();
    expectRefused(
      () => writeReportFile({ target: path.join(elsewhere, "nope", "r.sarif"), content: "x", cwd, workspaceRoot: workspace }),
      "output directory does not exist",
    );
    expect(existsSync(path.join(elsewhere, "nope"))).toBe(false);
  });

  it("refuses an existing directory as the target", () => {
    const { cwd, workspace, elsewhere } = layout();
    expectRefused(
      () => writeReportFile({ target: elsewhere, content: "x", cwd, workspaceRoot: workspace }),
      "must be a regular file",
    );
  });

  it("refuses the workspace root itself and an empty path", () => {
    const { cwd, workspace } = layout();
    expectRefused(() => writeReportFile({ target: workspace, content: "x", cwd, workspaceRoot: workspace }), "must be a regular file");
    expectRefused(() => writeReportFile({ target: "", content: "x", cwd, workspaceRoot: workspace }), "must not be empty");
  });

  it("refuses UNC and device paths before touching the file system", () => {
    const { cwd, workspace } = layout();
    for (const target of ["\\\\host\\share\\r.sarif", "//host/share/r.sarif", "\\\\?\\C:\\r.sarif", "\\\\.\\pipe\\r"]) {
      expectRefused(() => writeReportFile({ target, content: "x", cwd, workspaceRoot: workspace }), "UNC");
    }
  });

  it("does not resolve a UNC workspace root while validating the output target", () => {
    const { cwd } = layout();
    // A UNC root is rejected later by the runner; here it must only be compared lexically.
    expect(() =>
      resolveOutputTarget({ target: path.join(cwd, "r.sarif"), cwd, workspaceRoot: "\\\\host\\share\\repo" }),
    ).not.toThrow();
  });

  it("refuses NUL bytes", () => {
    const { cwd, workspace } = layout();
    expectRefused(() => writeReportFile({ target: "a\0b", content: "x", cwd, workspaceRoot: workspace }), "NUL");
  });

  it("refuses git and Causoryn metadata of the analysed workspace", () => {
    const { cwd, workspace } = layout();
    for (const inner of [".git/hooks-report", ".git/config", ".causoryn/architecture.rules.yaml", ".causoryn/out.sarif"]) {
      expectRefused(
        () => writeReportFile({ target: path.join(workspace, ...inner.split("/")), content: "x", cwd, workspaceRoot: workspace }),
        "inside",
      );
    }
    expect(existsSync(path.join(workspace, ".git", "hooks-report"))).toBe(false);
  });

  it("refuses a metadata file whose name merely starts with two dots", () => {
    const { cwd, workspace } = layout();
    for (const inner of [".git/..report", ".causoryn/..report", ".git/..."]) {
      expectRefused(
        () => writeReportFile({ target: path.join(workspace, ...inner.split("/")), content: "x", cwd, workspaceRoot: workspace }),
        "inside",
      );
    }
    expect(existsSync(path.join(workspace, ".git", "..report"))).toBe(false);
  });

  it("refuses a dot-dot path that lands in workspace metadata", () => {
    const { cwd, workspace } = layout();
    expectRefused(
      () => writeReportFile({ target: path.join(workspace, "src", "..", ".git", "x"), content: "x", cwd, workspaceRoot: workspace }),
      "inside",
    );
  });

  it.skipIf(!symlinksWork())("refuses a symbolic link as the target and never writes through it", () => {
    const { cwd, workspace, elsewhere } = layout();
    const real = path.join(elsewhere, "real.txt");
    writeFileSync(real, "keep");
    const link = path.join(elsewhere, "link.sarif");
    symlinkSync(real, link);
    expectRefused(() => writeReportFile({ target: link, content: "x", cwd, workspaceRoot: workspace }), "must be a regular file");
    expect(readFileSync(real, "utf8")).toBe("keep");
  });

  it.skipIf(!symlinksWork())("refuses a parent that is a link into workspace metadata", () => {
    const { cwd, workspace, elsewhere } = layout();
    const linkDir = path.join(elsewhere, "gitlink");
    symlinkSync(path.join(workspace, ".git"), linkDir, "dir");
    expectRefused(() => writeReportFile({ target: path.join(linkDir, "x"), content: "x", cwd, workspaceRoot: workspace }), "inside");
    expect(existsSync(path.join(workspace, ".git", "x"))).toBe(false);
  });
});
