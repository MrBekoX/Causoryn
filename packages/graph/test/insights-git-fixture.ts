/**
 * Throwaway git repositories for the insight-engine tests. Everything is
 * deterministic: fixed identities, explicit author/committer dates, no user or
 * system git configuration. Repositories live under `os.tmpdir()`; the history
 * is written with plain `git` here and read back through the hardened runner.
 */
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

export interface Identity {
  readonly name: string;
  readonly email: string;
}

export const ALICE: Identity = { name: "Alice Fixture", email: "alice.fixture@causoryn.invalid" };
export const BOB: Identity = { name: "Bob Fixture", email: "bob.fixture@causoryn.invalid" };

export interface FixtureRepo {
  readonly root: string;
  git(args: readonly string[], env?: Record<string, string>): Promise<string>;
  write(relativePath: string, content: string | Buffer): Promise<void>;
  remove(relativePath: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  /** Stages everything and commits (allow-empty) at an explicit date; returns the commit id. */
  commit(message: string, date: string, author?: Identity): Promise<string>;
  dispose(): Promise<void>;
}

/** Creates an empty repository on branch `main`. */
export async function createFixtureRepo(): Promise<FixtureRepo> {
  const root = await mkdtemp(path.join(tmpdir(), "causoryn-insights-"));
  const baseEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
  };
  const git = async (args: readonly string[], env: Record<string, string> = {}): Promise<string> => {
    const result = await execFile("git", ["-C", root, ...args], {
      shell: false,
      windowsHide: true,
      env: { ...baseEnv, ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
    return result.stdout;
  };
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "core.autocrlf", "false"]);
  await git(["config", "commit.gpgsign", "false"]);
  await git(["config", "user.name", ALICE.name]);
  await git(["config", "user.email", ALICE.email]);

  return {
    root,
    git,
    async write(relativePath, content) {
      const target = path.join(root, ...relativePath.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content);
    },
    async remove(relativePath) {
      await rm(path.join(root, ...relativePath.split("/")), { force: true });
    },
    async move(from, to) {
      const target = path.join(root, ...to.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      await rename(path.join(root, ...from.split("/")), target);
    },
    async commit(message, date, author = ALICE) {
      await git(["add", "-A"]);
      await git(["commit", "-q", "--allow-empty", "-m", message], {
        GIT_AUTHOR_NAME: author.name,
        GIT_AUTHOR_EMAIL: author.email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_NAME: author.name,
        GIT_COMMITTER_EMAIL: author.email,
        GIT_COMMITTER_DATE: date,
      });
      return (await git(["rev-parse", "HEAD"])).trim();
    },
    async dispose() {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}

/** `n` numbered lines, so line-count assertions are exact. */
export function lines(count: number, prefix = "line"): string {
  let out = "";
  for (let i = 1; i <= count; i += 1) out += `${prefix} ${String(i)}\n`;
  return out;
}
