import { realpathSync, rmSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";

import { createCausorynContext } from "../src/context.js";
import { parseCheckArgs } from "../src/check/check-args.js";
import { describeError } from "../src/check/check-errors.js";
import { logIndexWarnings, prepareAnalysis } from "../src/check/check-stages.js";
import { CLEAN_FILES, VIOLATING_VIEW, createWorkspace, writeFiles } from "./helpers/check-cli-fixture.js";

const roots: string[] = [];

afterAll(() => {
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("R-01: prepareAnalysis lists HEAD tracked files first without walking huge untracked ignored trees", () => {
  it("succeeds with tight maxFiles even when an untracked gitignored directory holds many files", async () => {
    const root = realpathSync(
      createWorkspace({
        ...CLEAN_FILES,
        ".gitignore": "out/\n",
      }),
    );
    roots.push(root);

    // Create 80 untracked gitignored source files under out/.
    const extra: Record<string, string> = {};
    for (let i = 0; i < 80; i += 1) {
      extra[`out/artifact_${String(i)}.ts`] = `export const a${String(i)} = ${String(i)};\n`;
    }
    writeFiles(root, extra);

    // maxFiles=20 is plenty for the ~5 tracked files, but would fail if prepareAnalysis walked out/.
    const context = createCausorynContext({
      workspaceId: "r01-test",
      allowRoots: [root],
      autoIndex: false,
      index: { maxFiles: 20 },
    });
    try {
      const analysis = await prepareAnalysis({
        options: parseCheckArgs([root, "--format", "json", "--base", "HEAD"]),
        context,
        canonicalRoot: root,
        strict: false,
        log: () => {},
      });
      const files = analysis.snapshot.nodes
        .filter((n) => n.kind === "File")
        .map((n) => n.location?.relativePath)
        .sort();
      expect(files).toContain("src/ui/view.ts");
      expect(files).toContain("src/db/store.ts");
      expect(files.some((p) => p?.startsWith("out/"))).toBe(false);
    } finally {
      context.close();
    }
  }, 60_000);

  it("still detects tracked files hidden by .gitignore (SEC-1) and reports non-ignored untracked files", async () => {
    const root = realpathSync(createWorkspace(CLEAN_FILES));
    roots.push(root);
    writeFiles(root, {
      ".gitignore": "src/ui/\n",
      "src/ui/view.ts": VIOLATING_VIEW,
      "src/db/untracked_extra.ts": "export const extra = 1;\n",
    });

    const context = createCausorynContext({
      workspaceId: "r01-sec1-test",
      allowRoots: [root],
      autoIndex: false,
    });
    try {
      const analysis = await prepareAnalysis({
        options: parseCheckArgs([root, "--format", "json", "--base", "HEAD"]),
        context,
        canonicalRoot: root,
        strict: false,
        log: () => {},
      });
      const files = analysis.snapshot.nodes
        .filter((n) => n.kind === "File")
        .map((n) => n.location?.relativePath);
      expect(files).toContain("src/ui/view.ts");
      expect(files).not.toContain("src/db/untracked_extra.ts");
      const untrackedNote = analysis.notifications.find((n) => n.code === "untracked-files-not-analysed");
      expect(untrackedNote?.message).toMatch(/^1 untracked source file\(s\)/);
    } finally {
      context.close();
    }
  }, 60_000);
});

describe("R-03: check-errors and index warnings never print raw absolute machine paths", () => {
  it("strips Windows drive paths, forward-slash drive paths, UNC paths, and POSIX home/system paths", () => {
    const winErr = new Error(
      "EPERM: operation not permitted, scandir 'D:\\SampleMonorepo\\out\\sample-pytest-run'",
    );
    const described = describeError(winErr, "D:\\SampleMonorepo");
    expect(described).not.toContain("D:\\SampleMonorepo");
    expect(described).not.toMatch(/[A-Za-z]:[\\/]/);
    expect(described).toContain("out/sample-pytest-run");

    const rawNoRoot = describeError(winErr);
    expect(rawNoRoot).not.toContain("D:\\SampleMonorepo");
    expect(rawNoRoot).not.toMatch(/[A-Za-z]:[\\/]/);

    const fwdWin = describeError(
      new Error('Type error in typeof import("D:/SampleMonorepo/src/frontend/node_modules/pkg/index")'),
      "D:\\SampleMonorepo",
    );
    expect(fwdWin).not.toContain("D:/SampleMonorepo");
    expect(fwdWin).not.toMatch(/[A-Za-z]:[\\/]/);

    const unc = describeError(new Error("ENOENT: no such file '\\\\fileserver\\share\\secret\\a.ts'"));
    expect(unc).not.toContain("fileserver");
    expect(unc).not.toContain("\\\\");

    const posixPrefix = ["", "Users", "sampleuser"].join("/");
    const posix = describeError(new Error(`EACCES: permission denied, scandir '${posixPrefix}/projects/app/out/tmp'`));
    expect(posix).not.toContain(posixPrefix);
  });

  it("redacts raw absolute paths when printing index warnings to stderr", () => {
    const lines: string[] = [];
    logIndexWarnings(
      ['typeof import("D:/SampleMonorepo/src/frontend/sample-web/node_modules/@uiw/react-md-editor/esm/index")'],
      (msg) => lines.push(msg),
      "D:\\SampleMonorepo",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("D:/SampleMonorepo");
    expect(lines[0]).not.toMatch(/[A-Za-z]:[\\/]/);
  });
});
