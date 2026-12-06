import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CausorynToolError } from "../src/errors.js";
import { readTrustedGitBlob, resolveTrustedCommit } from "../src/tools/verify/trusted-git.js";

/**
 * The read-only git helpers shared by the architecture guard and the contracts check of verify_change:
 * one ref -> one commit SHA, then blobs by SHA. Real git repositories, argv only.
 */

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeRoot(label: string): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `causoryn-tg-${label}-`)));
  roots.push(root);
  return root;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-C", cwd, "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args],
    {
      shell: false,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Bot",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test Bot",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    },
  ).trim();
}

function repoWithCommit(label: string, files: Readonly<Record<string, string>>): { root: string; sha: string } {
  const root = makeRoot(label);
  git(root, ["init", "-q"]);
  for (const [relativePath, text] of Object.entries(files)) {
    const absolute = path.join(root, ...relativePath.split("/"));
    mkdirSync(path.dirname(absolute), { recursive: true });
    writeFileSync(absolute, text);
  }
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "fixture"]);
  return { root, sha: git(root, ["rev-parse", "HEAD"]) };
}

describe("resolveTrustedCommit", () => {
  it("resolves the default ref to the commit SHA", async () => {
    const { root, sha } = repoWithCommit("default", { "a.txt": "a\n" });
    await expect(resolveTrustedCommit(root, "HEAD", undefined)).resolves.toBe(sha);
  });

  it("an explicit ref wins over the default ref (a tag)", async () => {
    const { root, sha } = repoWithCommit("explicit", { "a.txt": "a\n" });
    git(root, ["tag", "release-1"]);
    writeFileSync(path.join(root, "a.txt"), "b\n");
    git(root, ["commit", "-q", "-am", "second"]);
    await expect(resolveTrustedCommit(root, "HEAD", "release-1")).resolves.toBe(sha);
  });

  it("a default ref that cannot be resolved is no error (no commit yet)", async () => {
    const root = makeRoot("nocommit");
    git(root, ["init", "-q"]);
    await expect(resolveTrustedCommit(root, "HEAD", undefined)).resolves.toBeUndefined();
  });

  it("a directory that is no git repository gives undefined for the default ref", async () => {
    const root = makeRoot("nogit");
    await expect(resolveTrustedCommit(root, "HEAD", undefined)).resolves.toBeUndefined();
  });

  it("the working-tree pseudo ref has no commit", async () => {
    const { root } = repoWithCommit("wt-default", { "a.txt": "a\n" });
    await expect(resolveTrustedCommit(root, "working-tree", undefined)).resolves.toBeUndefined();
  });

  it("an explicit working-tree ref is INVALID_ARGUMENT", async () => {
    const { root } = repoWithCommit("wt-explicit", { "a.txt": "a\n" });
    await expect(resolveTrustedCommit(root, "working-tree", "working-tree")).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("an explicit ref that looks like an option is rejected before git runs", async () => {
    const { root } = repoWithCommit("option", { "a.txt": "a\n" });
    const failure = await resolveTrustedCommit(root, "HEAD", "--output=x").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeUndefined();
  });

  it("an explicit ref that does not exist is a tool error, not undefined", async () => {
    const { root } = repoWithCommit("missing", { "a.txt": "a\n" });
    const failure = await resolveTrustedCommit(root, "HEAD", "no-such-branch").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CausorynToolError);
    expect((failure as CausorynToolError).code).toBe("INVALID_REVISION");
  });
});

describe("readTrustedGitBlob", () => {
  it("reads a blob of the commit, not the working tree", async () => {
    const { root, sha } = repoWithCommit("blob", { "specs/a.yaml": "committed\n" });
    writeFileSync(path.join(root, "specs", "a.yaml"), "edited\n");
    await expect(readTrustedGitBlob(root, sha, "specs/a.yaml", 1000)).resolves.toEqual({
      status: "ok",
      text: "committed\n",
    });
  });

  it("keeps CRLF bytes of the blob as they are", async () => {
    const { root, sha } = repoWithCommit("crlf", { "specs/a.yaml": "a: 1\r\nb: 2\r\n" });
    await expect(readTrustedGitBlob(root, sha, "specs/a.yaml", 1000)).resolves.toEqual({
      status: "ok",
      text: "a: 1\r\nb: 2\r\n",
    });
  });

  it("a path that is not in the commit is missing", async () => {
    const { root, sha } = repoWithCommit("absent", { "a.txt": "a\n" });
    await expect(readTrustedGitBlob(root, sha, "specs/none.yaml", 1000)).resolves.toEqual({ status: "missing" });
  });

  it("a blob over the byte limit is too-large", async () => {
    const { root, sha } = repoWithCommit("big", { "a.txt": "x".repeat(200) });
    await expect(readTrustedGitBlob(root, sha, "a.txt", 100)).resolves.toEqual({ status: "too-large" });
  });

  it("a blob exactly at the limit is readable", async () => {
    const { root, sha } = repoWithCommit("exact", { "a.txt": "x".repeat(100) });
    const read = await readTrustedGitBlob(root, sha, "a.txt", 100);
    expect(read.status).toBe("ok");
  });

  // The reader maps "git cannot show this object" to a missing blob (unchanged from the guard's own
  // reader before it was shared); both callers treat anything that is not `ok` as "no text".
  it("a commit that does not exist gives no text and never throws", async () => {
    const { root } = repoWithCommit("ghost", { "a.txt": "a\n" });
    const ghost = "0123456789abcdef0123456789abcdef01234567";
    await expect(readTrustedGitBlob(root, ghost, "a.txt", 1000)).resolves.toEqual({ status: "missing" });
  });

  it("a machine without a git executable gives no text and never throws (resolve: undefined)", async () => {
    const { root, sha } = repoWithCommit("nogit-binary", { "a.txt": "a\n" });
    const emptyBin = makeRoot("emptybin");
    vi.stubEnv("PATH", emptyBin);
    vi.stubEnv("Path", emptyBin);
    try {
      const read = await readTrustedGitBlob(root, sha, "a.txt", 1000);
      expect(read.status).not.toBe("ok");
      await expect(resolveTrustedCommit(root, "HEAD", undefined)).resolves.toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a directory without git gives no text and never throws", async () => {
    const root = makeRoot("plain");
    const ghost = "0123456789abcdef0123456789abcdef01234567";
    const read = await readTrustedGitBlob(root, ghost, "a.txt", 1000);
    expect(["missing", "unreadable"]).toContain(read.status);
  });
});
