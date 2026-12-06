import { spawnSync, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CheckOutputError, resolveOutputTarget } from "../src/check/output-writer.js";

const { FAKE_NONBLOCK } = vi.hoisted(() => ({ FAKE_NONBLOCK: 0x40000000 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    readSync: vi.fn(actual.readSync),
    fstatSync: vi.fn(actual.fstatSync),
    // A platform without O_NONBLOCK (Windows) gets a stand-in bit, so the flag test runs everywhere;
    // the wrapper strips the stand-in before the real open.
    constants: { ...actual.constants, O_NONBLOCK: actual.constants.O_NONBLOCK ?? FAKE_NONBLOCK },
    openSync: vi.fn((file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) =>
      actual.openSync(file, typeof flags === "number" && actual.constants.O_NONBLOCK === undefined ? flags & ~FAKE_NONBLOCK : flags, mode),
    ),
  };
});

/**
 * The workspace gitfile is checked and read through ONE descriptor (CodeQL
 * js/file-system-race): no path-based `readFileSync`, and the read is bounded.
 */

const dirs: string[] = [];
afterEach(() => {
  vi.clearAllMocks();
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function layout(): { readonly cwd: string; readonly workspace: string; readonly gitDir: string } {
  const base = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-check-gitfd-")));
  dirs.push(base);
  const cwd = path.join(base, "cwd");
  const workspace = path.join(base, "workspace");
  const gitDir = path.join(base, "main.git");
  for (const dir of [cwd, workspace, gitDir]) mkdirSync(dir, { recursive: true });
  return { cwd, workspace, gitDir };
}

describe("gitfile read through one descriptor", () => {
  it("never reads the gitfile by path and still protects the gitdir it names", () => {
    const { cwd, workspace, gitDir } = layout();
    const gitfile = path.join(workspace, ".git");
    writeFileSync(gitfile, `gitdir: ${gitDir}\n`);
    expect(() =>
      resolveOutputTarget({ target: path.join(gitDir, "report.sarif"), cwd, workspaceRoot: workspace }),
    ).toThrow(CheckOutputError);
    const pathReads = vi.mocked(fs.readFileSync).mock.calls.filter((call) => String(call[0]) === gitfile);
    expect(pathReads).toHaveLength(0);
  });

  it("reads at most MAX_GITFILE_BYTES + 1 bytes and refuses an oversized file even if fstat lies", () => {
    const { cwd, workspace, gitDir } = layout();
    writeFileSync(path.join(workspace, ".git"), `gitdir: ${gitDir}\n${"x".repeat(100_000)}`);
    const real = vi.mocked(fs.fstatSync).getMockImplementation() as (fd: number) => fs.Stats;
    vi.mocked(fs.fstatSync).mockImplementation(((fd: number) => {
      const stat = real(fd);
      return Object.assign(Object.create(Object.getPrototypeOf(stat) as object), stat, { size: 10 }) as fs.Stats;
    }) as typeof fs.fstatSync);
    const target = path.join(gitDir, "report.sarif");
    // Oversized gitfile is ignored, so the gitdir is not protected and the target is allowed.
    expect(resolveOutputTarget({ target, cwd, workspaceRoot: workspace })).toBe(target);
    const reads = vi.mocked(fs.readSync).mock.calls;
    expect(reads.length).toBeGreaterThan(0);
    for (const call of reads) expect((call[1] as Buffer).length).toBeLessThanOrEqual(4097);
  });
});

describe("gitfile open must not block", () => {
  it("opens with O_NONBLOCK so a FIFO cannot hang the open", () => {
    const { cwd, workspace, gitDir } = layout();
    const gitfile = path.join(workspace, ".git");
    writeFileSync(gitfile, `gitdir: ${gitDir}
`);
    resolveOutputTarget({ target: path.join(cwd, "report.sarif"), cwd, workspaceRoot: workspace });
    const opens = vi.mocked(fs.openSync).mock.calls.filter((call) => String(call[0]) === gitfile);
    expect(opens.length).toBeGreaterThan(0);
    for (const call of opens) expect((call[1] as number) & fs.constants.O_NONBLOCK).not.toBe(0);
  });

  it.skipIf(process.platform === "win32")("a FIFO named .git is refused or ignored and does not hang", async () => {
    const { cwd, workspace } = layout();
    execFileSync("mkfifo", [path.join(workspace, ".git")]);
    const { buildSync } = await import("esbuild");
    const outfile = path.join(cwd, "output-writer.mjs");
    buildSync({
      entryPoints: [path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/check/output-writer.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile,
      logLevel: "silent",
    });
    const script = `import(process.argv[1]).then((m) => {
      m.resolveOutputTarget({ target: process.argv[2], cwd: process.argv[3], workspaceRoot: process.argv[4] });
      process.stdout.write("done");
    })`;
    const result = spawnSync(
      process.execPath,
      ["-e", script, "--", outfile, path.join(cwd, "report.sarif"), cwd, workspace],
      { timeout: 10_000, encoding: "utf8" },
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe("done");
  });
});
