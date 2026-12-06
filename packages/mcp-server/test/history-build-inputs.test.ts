import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BUILD_INPUT_NOTE_PREFIX } from "@causoryn/domain";
import { WorkspaceAccessPolicy, type WorkspacePolicyConfig } from "@causoryn/workspace";
import { defaultGitProcessRunner, setGitProcessRunnerForTesting } from "@causoryn/workspace/git";
import { afterEach, describe, expect, it } from "vitest";

import { collectCommitInventory } from "../src/history/commit-inventory.js";
import { readCommitBuildInputs } from "../src/history/commit-build-inputs.js";
import { HistoryBudgetError, type CommitAnalysisMeter } from "../src/history/types.js";

/**
 * WP5 (gate 8): the build/project files a commit analysis hands to the
 * analyzers (C# project files, workspace package.json) are read from the
 * commit's git objects through the hardened read helpers, never from the
 * working tree, and only for paths the inventory walk vetted: no symlink,
 * no gitlink, no path the read API refuses. The reads are bounded, counted
 * in the analysis budget once, and deterministic.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  setGitProcessRunnerForTesting(undefined);
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

const COMMIT_PACKAGE = '{"name":"root","type":"module"}\n';
const COMMIT_CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><AssemblyName>Commit.App</AssemblyName></PropertyGroup></Project>\n';
const COMMIT_PROPS = "<Project />\n";
const LIB_PACKAGE = '{"name":"lib"}\n';

interface Repo {
  readonly root: string;
  readonly sha: string;
}

/**
 * One commit with real build files plus entries that must never be read:
 * a symlink named package.json, a gitlink named evil.csproj, two paths git can
 * hold but the read API refuses, and a node_modules manifest. The entries
 * that need no working-tree file are added straight to the index.
 */
function makeRepo(): Repo {
  const root = makeTempDir("causoryn-history-build-inputs-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "core.autocrlf=false", "-c", "core.protectNTFS=false", ...args], {
      cwd: root,
      stdio: "pipe",
      encoding: "utf8",
    }).trim();
  const write = (relativePath: string, content: string): void => {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  git("init", "-b", "main");
  git("config", "user.email", "fixture@causoryn.local");
  git("config", "user.name", "Causoryn Fixture");
  git("config", "commit.gpgsign", "false");
  write("package.json", COMMIT_PACKAGE);
  write("packages/lib/package.json", LIB_PACKAGE);
  write("app/app.csproj", COMMIT_CSPROJ);
  write("app/Program.cs", "namespace App { class Program { } }\n");
  write("Directory.Build.props", COMMIT_PROPS);
  write("src/a.ts", "export const a = 1;\n");
  git("add", "-A");
  const blobOf = (content: string): string =>
    execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: content, encoding: "utf8" }).trim();
  const manifest = blobOf('{"name":"never-read"}\n');
  const target = blobOf("../package.json");
  git("update-index", "--add", "--cacheinfo", `120000,${target},link/package.json`);
  git("update-index", "--add", "--cacheinfo", `100644,${manifest},bad:name/package.json`);
  git("update-index", "--add", "--cacheinfo", `100644,${manifest},-dash/package.json`);
  git("update-index", "--add", "--cacheinfo", `100644,${manifest},src/node_modules/dep/package.json`);
  git("commit", "-m", "t1", "--allow-empty");
  // A gitlink (submodule entry) whose path looks like a project file.
  const head = git("rev-parse", "HEAD");
  git("update-index", "--add", "--cacheinfo", `160000,${head},evil.csproj`);
  git("commit", "-m", "t2", "--allow-empty");
  return { root, sha: git("rev-parse", "HEAD") };
}

/** One commit holding exactly `files` (relative path to content). */
function makeFilesRepo(files: Readonly<Record<string, string>>): Repo {
  const root = makeTempDir("causoryn-history-build-inputs-files-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "fixture@causoryn.local");
  git("config", "user.name", "Causoryn Fixture");
  git("config", "commit.gpgsign", "false");
  for (const [relativePath, content] of Object.entries(files)) {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  git("add", "-A");
  git("commit", "-m", "files");
  return { root, sha: git("rev-parse", "HEAD") };
}

function policyOf(root: string, overrides: Partial<WorkspacePolicyConfig> = {}): { policy: WorkspaceAccessPolicy } {
  return { policy: WorkspaceAccessPolicy.create({ allowRoots: [root], ...overrides }) };
}

interface TestMeter extends CommitAnalysisMeter {
  readonly accepted: () => number;
}

function meterOf(options: { readonly failAfterBytes?: number } = {}): TestMeter {
  let accepted = 0;
  const expired = new HistoryBudgetError("analysis-deadline-exceeded", "test deadline");
  return {
    checkDeadline: () => {},
    deadlineError: () => undefined,
    acceptBytes: (bytes) => {
      accepted += bytes;
      if (options.failAfterBytes !== undefined && accepted > options.failAfterBytes) {
        throw new HistoryBudgetError("commit-byte-budget-exceeded", "test byte budget");
      }
    },
    gitTimeoutMs: () => 30_000,
    remainingMs: () => 1_000_000,
    expiredError: () => expired,
    workerHeapMb: 256,
    accepted: () => accepted,
  };
}

function recordGitBlobReads(): string[] {
  const reads: string[] = [];
  setGitProcessRunnerForTesting((file, args, options) => {
    const index = args.indexOf("cat-file");
    if (index >= 0) reads.push(args[args.length - 1] ?? "");
    return defaultGitProcessRunner(file, args, options);
  });
  return reads;
}

async function collect(repo: Repo, config: Partial<WorkspacePolicyConfig> = {}, meter: CommitAnalysisMeter = meterOf()) {
  return collectCommitInventory(policyOf(repo.root, config), repo.root, repo.sha, 1000, meter);
}

describe("collectCommitInventory: build input paths", { timeout: 60_000 }, () => {
  it("lists the commit's build files, sorted, without symlinks, gitlinks, refused paths or node_modules manifests", async () => {
    const repo = makeRepo();
    const inventory = await collect(repo);
    expect(inventory.buildInputPaths).toEqual([
      "Directory.Build.props",
      "app/app.csproj",
      "package.json",
      "packages/lib/package.json",
    ]);
  });

  it("lists build files the inventory rules exclude (the analyzers read them regardless)", async () => {
    const repo = makeRepo();
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts"] });
    expect(inventory.entries.map((entry) => entry.relativePath)).toEqual(["src/a.ts"]);
    expect(inventory.buildInputPaths).toContain("app/app.csproj");
    expect(inventory.buildInputPaths).toContain("packages/lib/package.json");
  });
});

describe("readCommitBuildInputs", { timeout: 60_000 }, () => {
  it("reads the commit's content even when the working tree has other build files", async () => {
    const repo = makeRepo();
    writeFileSync(path.join(repo.root, "package.json"), '{"name":"working-tree","type":"commonjs"}\n', "utf8");
    writeFileSync(path.join(repo.root, "app", "app.csproj"), "<Project />\n", "utf8");
    const inventory = await collect(repo);
    const result = await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter: meterOf(),
    });
    expect(Object.fromEntries(result.files.map((file) => [file.relativePath, file.content]))).toEqual({
      "Directory.Build.props": COMMIT_PROPS,
      "app/app.csproj": COMMIT_CSPROJ,
      "package.json": COMMIT_PACKAGE,
      "packages/lib/package.json": LIB_PACKAGE,
    });
    expect(result.notes).toEqual([]);
  });

  it("never reads a symlink, a gitlink or a path the read API refuses, and never reads an inventory file twice", async () => {
    const repo = makeRepo();
    const reads = recordGitBlobReads();
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts", ".json", ".cs"] });
    await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter: meterOf(),
    });
    const blobs = reads.map((arg) => arg.slice(arg.indexOf(":") + 1)).sort();
    // The inventory read package.json files (.json allowed); only the non-inventory build files are read extra.
    expect(blobs.filter((blob) => /^(app\/app\.csproj|Directory\.Build\.props)$/.test(blob))).toEqual([
      "Directory.Build.props",
      "app/app.csproj",
    ]);
    expect(blobs.filter((blob) => blob === "package.json")).toHaveLength(1);
    expect(blobs.filter((blob) => blob === "packages/lib/package.json")).toHaveLength(1);
    for (const never of ["link/package.json", "evil.csproj", "bad:name/package.json", "-dash/package.json", "node_modules"]) {
      expect(blobs.some((blob) => blob.includes(never))).toBe(false);
    }
  });

  it("counts the bytes it reads in the analysis budget once and propagates a budget error", async () => {
    const repo = makeRepo();
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts", ".cs"] });
    const meter = meterOf();
    await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter,
    });
    const expected = [COMMIT_PROPS, COMMIT_CSPROJ, COMMIT_PACKAGE, LIB_PACKAGE].reduce(
      (total, content) => total + Buffer.byteLength(content, "utf8"),
      0,
    );
    expect(meter.accepted()).toBe(expected);

    await expect(
      readCommitBuildInputs({
        canonicalRoot: repo.root,
        commitSha: repo.sha,
        candidates: inventory.buildInputPaths,
        inventory: inventory.entries,
        meter: meterOf({ failAfterBytes: 10 }),
      }),
    ).rejects.toMatchObject({ code: "commit-byte-budget-exceeded" });
  });

  it("applies the file, size and total limits in path order and says what it left out", async () => {
    const repo = makeRepo();
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts", ".cs"] });
    const read = (limits: { maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number }) =>
      readCommitBuildInputs({
        canonicalRoot: repo.root,
        commitSha: repo.sha,
        candidates: inventory.buildInputPaths,
        inventory: inventory.entries,
        meter: meterOf(),
        limits,
      });

    const byCount = await read({ maxFiles: 2 });
    expect(byCount.files.map((file) => file.relativePath)).toEqual(["Directory.Build.props", "app/app.csproj"]);
    expect(byCount.notes).toHaveLength(1);
    expect(byCount.notes[0]).toMatch(new RegExp(`^${BUILD_INPUT_NOTE_PREFIX}2 build file\\(s\\) beyond the first 2`));

    const bySize = await read({ maxFileBytes: Buffer.byteLength(COMMIT_PROPS, "utf8") });
    expect(bySize.files.map((file) => file.relativePath)).toEqual(["Directory.Build.props"]);
    expect(bySize.notes).toHaveLength(1);
    expect(bySize.notes[0]).toContain("app/app.csproj");
    expect(bySize.notes[0]).toContain("package.json");

    const byTotal = await read({ maxTotalBytes: Buffer.byteLength(COMMIT_PROPS, "utf8") + Buffer.byteLength(COMMIT_CSPROJ, "utf8") });
    expect(byTotal.files.map((file) => file.relativePath)).toEqual(["Directory.Build.props", "app/app.csproj"]);
    expect(byTotal.notes).toHaveLength(1);
    expect(byTotal.notes[0]).toContain("2 build file(s)");
  });

  it("reads only the build files an analyzer can consult (no manifest it ignores, no project without a source)", async () => {
    const repo = makeFilesRepo({
      "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
      "packages/lib/package.json": LIB_PACKAGE,
      "packages/app/package.json": '{"name":"app"}\n',
      "packages/app/src/main.ts": "export const main = 1;\n",
      // Deeper than the manifest loader looks, and no ancestor of a source: never used.
      "a/b/c/d/e/package.json": '{"name":"too-deep"}\n',
      // A project with no analyzed C# source at or below its directory: never consulted.
      "tools/tool.csproj": COMMIT_CSPROJ,
      "src/App/App.csproj": COMMIT_CSPROJ,
      "src/App/Program.cs": "namespace App { class Program { } }\n",
      "Directory.Build.props": COMMIT_PROPS,
    });
    const reads = recordGitBlobReads();
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts", ".cs"] });
    const readsAfterInventory = reads.length;
    const result = await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter: meterOf(),
    });
    expect(result.files.map((file) => file.relativePath)).toEqual([
      "Directory.Build.props",
      "package.json",
      "packages/app/package.json",
      "packages/lib/package.json",
      "src/App/App.csproj",
    ]);
    const blobs = reads.slice(readsAfterInventory).map((arg) => arg.slice(arg.indexOf(":") + 1)).sort();
    expect(blobs).toEqual([...result.files.map((file) => file.relativePath)].sort());
    expect(result.notes).toEqual([]);
  });

  it("keeps the root, the workspace packages and the ancestors of the sources when a commit has more manifests than the analysis uses", async () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
      "packages/lib/package.json": LIB_PACKAGE,
      "packages/app/package.json": '{"name":"app"}\n',
      "packages/app/src/main.ts": "export const main = 1;\n",
    };
    for (let index = 0; index < 300; index += 1) {
      const name = `a${String(index).padStart(3, "0")}`;
      files[`apps/${name}/package.json`] = JSON.stringify({ name: `fixture-${name}` });
    }
    const repo = makeFilesRepo(files);
    const reads = recordGitBlobReads();
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts"] });
    const readsAfterInventory = reads.length;
    const run = (candidates: readonly string[]) =>
      readCommitBuildInputs({
        canonicalRoot: repo.root,
        commitSha: repo.sha,
        candidates,
        inventory: inventory.entries,
        meter: meterOf(),
      });
    const result = await run(inventory.buildInputPaths);

    const paths = result.files.map((file) => file.relativePath);
    // 303 manifests, at most 256 used: the root and the workspace packages come first, the rest by path.
    expect(paths).toHaveLength(256);
    for (const required of ["package.json", "packages/lib/package.json", "packages/app/package.json"]) {
      expect(paths).toContain(required);
    }
    expect(paths).toContain("apps/a000/package.json");
    expect(paths).not.toContain("apps/a299/package.json");
    // Only the manifests that are used are read from git.
    expect(reads.length - readsAfterInventory).toBe(256);
    // What was left out is counted, never silent.
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toMatch(new RegExp(`^${BUILD_INPUT_NOTE_PREFIX}47 package\\.json file\\(s\\) were not used`));
    expect(result.notes[0]).toContain("apps/a253/package.json");
    // The same result for a different candidate order.
    expect(await run([...inventory.buildInputPaths].reverse())).toEqual(result);
  }, 240_000);

  it("does not use a package.json larger than the analysis reads and says so", async () => {
    const repo = makeFilesRepo({
      "package.json": JSON.stringify({ name: "root" }),
      "packages/big/package.json": JSON.stringify({ name: "big", description: "x".repeat(300 * 1024) }),
      "packages/big/src/index.ts": "export const big = 1;\n",
    });
    const inventory = await collect(repo, { extensionFilterMode: "whitelist", allowedExtensions: [".ts"] });
    const result = await readCommitBuildInputs({
      canonicalRoot: repo.root,
      commitSha: repo.sha,
      candidates: inventory.buildInputPaths,
      inventory: inventory.entries,
      meter: meterOf(),
    });
    expect(result.files.map((file) => file.relativePath)).toEqual(["package.json"]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain("packages/big/package.json");
    expect(result.notes[0]).toContain("were not used");
  });

  it("is deterministic across runs", async () => {
    const repo = makeRepo();
    const inventory = await collect(repo);
    const run = () =>
      readCommitBuildInputs({
        canonicalRoot: repo.root,
        commitSha: repo.sha,
        candidates: [...inventory.buildInputPaths].reverse(),
        inventory: inventory.entries,
        meter: meterOf(),
        limits: { maxFiles: 3 },
      });
    expect(JSON.stringify(await run())).toBe(JSON.stringify(await run()));
  });
});
