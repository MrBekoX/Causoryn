import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  GraphRepositoryError,
  type ExecutableResolver,
  type GitReader,
  type SourceRevisionReader,
  type WikiArtifactWriter,
} from "@causoryn/domain/ports";
import { OutputAccessPolicy, OutputPolicyError } from "@causoryn/workspace";
import {
  collectUntrustedRoots,
  createExecutableResolver,
  isFullyQualifiedPath,
  isWithinUntrustedRoots,
  processCwdUntrustedRoot,
  readPathVariable,
  resolveExecutable,
  resolveWindowsSystemExecutable,
  sanitizePathValue,
  trustedSearchDirectories,
  trustedWorkingDirectory,
  withoutCwdExecutableSearch,
} from "@causoryn/workspace/exec";
import {
  assertValidBlobPath,
  assertValidGitRef,
  buildGitEnv,
  createGitReader,
  defaultGitProcessRunner,
  GIT_DEV_NULL,
  GIT_MIN_VERSION_FOR_PARTIAL_CLONE,
  isNetworkOrDevicePath,
  isSameOrInside,
  MAX_LAYOUT_FS_OPERATIONS,
  parseGitConfig,
  parseGitVersion,
  readGitBlob,
  readGitTree,
  resetGitRuntimeCachesForTesting,
  resolveGitCommitRef,
  runGit,
  setGitProcessRunnerForTesting,
  validateRepositoryLayout,
  WORKING_TREE_REF,
} from "@causoryn/workspace/git";
import {
  createSourceRevisionReader,
  createWikiArtifactWriter,
  readOptionalBoundedTextFile,
  readOptionalBoundedTextFileSync,
  resolveSourceRevision,
} from "@causoryn/workspace/io";
import {
  buildWindowsAclEnvironment,
  defaultWindowsProfileDir,
  describeWindowsSid,
  evaluateWindowsDataPathSddl,
  inspectWindowsAcls,
  inspectWindowsAclsTiered,
  parseConstrainedAclOutput,
  parseIcaclsSavedDacl,
  parseWhoamiUserSid,
  selectWindowsAclFallback,
  WINDOWS_ACL_CONSTRAINED_SCRIPT,
  WINDOWS_ACL_SCRIPT,
  WINDOWS_POWERSHELL_RELATIVE_PATH,
  windowsAclMethodNotice,
  windowsProfileAncestors,
  windowsProfileLocationProblem,
} from "@causoryn/workspace/security";

const IS_WIN = process.platform === "win32";
const tempDirs: string[] = [];

function makeTempDir(label: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), `causoryn-ws-subpath-${label}-`)));
  tempDirs.push(dir);
  return dir;
}

function writeRunnable(file: string): void {
  writeFileSync(file, IS_WIN ? "MZ-fake" : "#!/bin/sh\nexit 0\n", "utf8");
  if (!IS_WIN) chmodSync(file, 0o755);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
});

describe("@causoryn/workspace/exec", () => {
  it("exports all executable-resolution helpers and a Ring 0 ExecutableResolver factory", () => {
    const resolver: ExecutableResolver = createExecutableResolver();
    expect(typeof resolver.resolveExecutable).toBe("function");
    expect(typeof resolver.resolveWindowsSystemExecutable).toBe("function");
    expect(typeof resolver.withoutCwdExecutableSearch).toBe("function");
    expect(typeof resolveExecutable).toBe("function");
    expect(typeof collectUntrustedRoots).toBe("function");
    expect(typeof isFullyQualifiedPath).toBe("function");
    expect(typeof isWithinUntrustedRoots).toBe("function");
    expect(typeof processCwdUntrustedRoot).toBe("function");
    expect(typeof readPathVariable).toBe("function");
    expect(typeof sanitizePathValue).toBe("function");
    expect(typeof trustedSearchDirectories).toBe("function");
    expect(typeof trustedWorkingDirectory).toBe("function");
    expect(typeof withoutCwdExecutableSearch).toBe("function");
    expect(typeof resolveWindowsSystemExecutable).toBe("function");
  });

  it("resolves trusted executables, skips untrusted workspace roots, and fails closed on unsafe inputs", () => {
    const root = makeTempDir("exec");
    const workspace = path.join(root, "repo");
    const trustedBin = path.join(root, "trusted-bin");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(trustedBin, { recursive: true });
    const toolFile = IS_WIN ? "faketool.exe" : "faketool";
    writeRunnable(path.join(workspace, toolFile));
    writeRunnable(path.join(trustedBin, toolFile));

    const resolver = createExecutableResolver();
    const resolved = resolver.resolveExecutable("faketool", {
      env: { PATH: ["", ".", workspace, trustedBin].join(path.delimiter) },
      untrustedRoots: [workspace],
    });
    expect(resolved).toBe(path.join(trustedBin, toolFile));

    // Only untrusted entries -> fail closed (null)
    expect(
      resolver.resolveExecutable("faketool", {
        env: { PATH: ["", ".", workspace].join(path.delimiter) },
        untrustedRoots: [workspace],
      }),
    ).toBeNull();

    // Unsafe command shapes -> fail closed (null)
    expect(resolver.resolveExecutable("")).toBeNull();
    expect(resolver.resolveExecutable("./faketool")).toBeNull();
    expect(resolver.resolveExecutable("..")).toBeNull();
    expect(resolver.resolveExecutable("\\\\server\\share\\git.exe", { platform: "win32" })).toBeNull();

    // Windows system executable resolution + fallback on malformed SystemRoot
    expect(resolver.resolveWindowsSystemExecutable("taskkill.exe", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\taskkill.exe",
    );
    expect(resolver.resolveWindowsSystemExecutable("taskkill.exe", { SystemRoot: "C:\\..\\evil" })).toBe(
      "C:\\Windows\\System32\\taskkill.exe",
    );

    // withoutCwdExecutableSearch disables cwd search on win32 and leaves POSIX unchanged
    expect(resolver.withoutCwdExecutableSearch({ FOO: "1" }, "win32")).toEqual({
      FOO: "1",
      NoDefaultCurrentDirectoryInExePath: "1",
    });
    expect(resolver.withoutCwdExecutableSearch({ FOO: "1" }, "linux")).toEqual({ FOO: "1" });
  });
});

describe("@causoryn/workspace/security", () => {
  it("exports all Windows ACL policy and tiered inspection utilities", () => {
    expect(WINDOWS_POWERSHELL_RELATIVE_PATH).toContain("powershell.exe");
    expect(WINDOWS_ACL_SCRIPT.length).toBeGreaterThan(0);
    expect(WINDOWS_ACL_CONSTRAINED_SCRIPT.length).toBeGreaterThan(0);
    expect(typeof buildWindowsAclEnvironment).toBe("function");
    expect(typeof defaultWindowsProfileDir).toBe("function");
    expect(typeof describeWindowsSid).toBe("function");
    expect(typeof evaluateWindowsDataPathSddl).toBe("function");
    expect(typeof inspectWindowsAcls).toBe("function");
    expect(typeof inspectWindowsAclsTiered).toBe("function");
    expect(typeof parseConstrainedAclOutput).toBe("function");
    expect(typeof parseIcaclsSavedDacl).toBe("function");
    expect(typeof parseWhoamiUserSid).toBe("function");
    expect(typeof selectWindowsAclFallback).toBe("function");
    expect(typeof windowsAclMethodNotice).toBe("function");
    expect(typeof windowsProfileAncestors).toBe("function");
    expect(typeof windowsProfileLocationProblem).toBe("function");
  });

  it("evaluates SDDL descriptors accurately and fails closed on unsafe ACLs and malformed outputs", () => {
    const me = "S-1-5-21-111-222-333-1001";
    const other = "S-1-5-21-111-222-333-1002";
    const principal = { userSid: me, userToken: me } as const;

    const privateSddl = `O:${me}G:${me}D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${me})`;
    expect(evaluateWindowsDataPathSddl(privateSddl, principal, "owner-only")).toEqual({ ok: true });

    // Fail-closed: other user write access, NULL DACL, malformed SDDL
    const worldWrite = `O:${me}G:${me}D:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;${me})(A;OICI;0x1301bf;;;${other})`;
    expect(evaluateWindowsDataPathSddl(worldWrite, principal, "no-write").ok).toBe(false);
    expect(evaluateWindowsDataPathSddl(`O:${me}G:${me}D:NO_ACCESS_CONTROL`, principal).ok).toBe(false);
    expect(evaluateWindowsDataPathSddl("NOT_VALID_SDDL", principal).ok).toBe(false);

    // Minimal PowerShell env drops untrusted CLR profiler variables
    const psPath = `C:\\Windows\\System32\\${WINDOWS_POWERSHELL_RELATIVE_PATH}`;
    const env = buildWindowsAclEnvironment(psPath, {
      SystemRoot: "C:\\Windows",
      TEMP: "C:\\Temp",
      COR_ENABLE_PROFILING: "1",
      SECRET_TOKEN: "drop-me",
    });
    expect(env["SystemRoot"]).toBe("C:\\Windows");
    expect(env["COR_ENABLE_PROFILING"]).toBeUndefined();
    expect(env["SECRET_TOKEN"]).toBeUndefined();

    // Pure output parsers + fail-closed runner failure
    expect(parseWhoamiUserSid(`"pc\\user","${me}"\r\n`)).toBe(me);
    expect(parseWhoamiUserSid("garbage")).toBeUndefined();
    expect(describeWindowsSid("S-1-5-11")).toContain("Authenticated Users");

    const failed = inspectWindowsAcls(["C:\\data"], {
      powershellPath: psPath,
      run: () => ({ status: 1, stdout: "" }),
    });
    expect(failed.ok).toBe(false);
  });
});

describe("@causoryn/workspace/git", () => {
  it("exports all git-read and git-repository-layout APIs plus createGitReader()", () => {
    const reader: GitReader = createGitReader();
    expect(typeof reader.readGitTree).toBe("function");
    expect(typeof reader.readGitBlob).toBe("function");
    expect(typeof reader.resolveGitCommitRef).toBe("function");
    expect(typeof reader.runGit).toBe("function");
    expect(WORKING_TREE_REF).toBe("working-tree");
    expect(GIT_DEV_NULL).toBe(IS_WIN ? "NUL" : "/dev/null");
    expect(GIT_MIN_VERSION_FOR_PARTIAL_CLONE).toEqual({ major: 2, minor: 45, patch: 0 });
    expect(MAX_LAYOUT_FS_OPERATIONS).toBe(10_000);
    expect(typeof assertValidBlobPath).toBe("function");
    expect(typeof assertValidGitRef).toBe("function");
    expect(typeof buildGitEnv).toBe("function");
    expect(typeof defaultGitProcessRunner).toBe("function");
    expect(typeof isNetworkOrDevicePath).toBe("function");
    expect(typeof isSameOrInside).toBe("function");
    expect(typeof parseGitConfig).toBe("function");
    expect(typeof parseGitVersion).toBe("function");
    expect(typeof readGitBlob).toBe("function");
    expect(typeof readGitTree).toBe("function");
    expect(typeof resetGitRuntimeCachesForTesting).toBe("function");
    expect(typeof resolveGitCommitRef).toBe("function");
    expect(typeof runGit).toBe("function");
    expect(typeof setGitProcessRunnerForTesting).toBe("function");
    expect(typeof validateRepositoryLayout).toBe("function");
  });

  it("reads working-tree files via createGitReader() and enforces hardened git invariants", async () => {
    const repo = makeTempDir("git-reader");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    mkdirSync(path.join(repo, ".git"), { recursive: true });
    writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 2;\n", "utf8");
    writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    const reader = createGitReader();
    const entries = await reader.readGitTree(repo, WORKING_TREE_REF);
    expect(entries.map((entry) => entry.path)).toEqual(["src/a.ts", "src/b.ts"]);

    const blob = await reader.readGitBlob(repo, WORKING_TREE_REF, "src/a.ts");
    expect(blob).toBe("export const a = 1;\n");

    const layout = await validateRepositoryLayout(repo, "ls-tree");
    expect(layout.kind).toBe("git-directory");

    const env = buildGitEnv({ PATH: "/usr/bin", SECRET_KEY: "should-not-leak" });
    expect(env["GIT_NO_LAZY_FETCH"]).toBe("1");
    expect(env["GIT_ALLOW_PROTOCOL"]).toBe("");
    expect(env["GIT_TERMINAL_PROMPT"]).toBe("0");
    expect(env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
    expect(env["GIT_CONFIG_GLOBAL"]).toBe(GIT_DEV_NULL);
    expect(env["SECRET_KEY"]).toBeUndefined();
  });

  it("fails closed with Ring 0 GraphRepositoryError on disallowed commands, unsafe refs/paths, and UNC pointers", async () => {
    const repo = makeTempDir("git-fail");
    const reader = createGitReader();

    await expect(reader.runGit!(repo, ["checkout", "main"])).rejects.toMatchObject({
      name: "GraphRepositoryError",
      code: "compare/git-command-not-allowed",
    });

    try {
      await reader.runGit!(repo, ["reset", "--hard"]);
      expect.unreachable("expected GraphRepositoryError");
    } catch (error) {
      expect(error).toBeInstanceOf(GraphRepositoryError);
      expect((error as GraphRepositoryError).code).toBe("compare/git-command-not-allowed");
    }

    expect(() => assertValidGitRef("--exec=evil")).toThrowError(GraphRepositoryError);
    expect(() => assertValidBlobPath("../escape.ts")).toThrowError(GraphRepositoryError);
    await expect(reader.readGitTree("relative/repo", WORKING_TREE_REF)).rejects.toMatchObject({
      code: "compare/invalid-repo-root",
    });

    writeFileSync(path.join(repo, "big.txt"), "x".repeat(64), "utf8");
    await expect(
      reader.readGitBlob(repo, WORKING_TREE_REF, "big.txt", { maxBufferBytes: 16 }),
    ).rejects.toMatchObject({ code: "compare/blob-too-large" });

    // UNC gitdir pointer in .git file is refused before accessing network
    writeFileSync(path.join(repo, ".git"), "gitdir: //evil-host/share/repo.git\n", "utf8");
    expect(isNetworkOrDevicePath("//evil-host/share/repo.git")).toBe(true);
    await expect(validateRepositoryLayout(repo, "ls-tree")).rejects.toMatchObject({
      code: "compare/repository-refused",
    });
  });
});

describe("@causoryn/workspace/io", () => {
  it("resolves source revisions via createSourceRevisionReader() and fails closed on non-git/UNC layouts", async () => {
    const reader: SourceRevisionReader = createSourceRevisionReader();
    expect(typeof resolveSourceRevision).toBe("function");

    const repo = makeTempDir("source-rev");
    const sha = "a".repeat(40);
    mkdirSync(path.join(repo, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    writeFileSync(path.join(repo, ".git", "refs", "heads", "main"), `${sha}\n`, "utf8");

    const resolved = await reader.resolveSourceRevision(repo);
    expect(resolved.sourceRevision).toEqual({ kind: "working-tree", head: sha });
    expect(resolved.limitations.length).toBeGreaterThan(0);

    // Non-git directory -> undefined revision with honest limitation
    const plain = makeTempDir("source-rev-plain");
    const noGit = await reader.resolveSourceRevision(plain);
    expect(noGit.sourceRevision).toBeUndefined();
    expect(noGit.limitations.length).toBeGreaterThan(0);

    // UNC gitdir pointer -> refused without network access
    const uncRepo = makeTempDir("source-rev-unc");
    writeFileSync(path.join(uncRepo, ".git"), "gitdir: //evil-host/share/repo.git\n", "utf8");
    const uncResult = await reader.resolveSourceRevision(uncRepo);
    expect(uncResult.sourceRevision).toBeUndefined();
    expect(uncResult.limitations.some((note) => note.includes("network or device"))).toBe(true);

    // Relative repoRoot -> throws
    await expect(reader.resolveSourceRevision("relative/path")).rejects.toThrow();
  });

  it("publishes wiki artifacts atomically via createWikiArtifactWriter() and enforces OutputAccessPolicy invariants", () => {
    const outputDir = makeTempDir("wiki-writer");
    const undeclaredDir = makeTempDir("wiki-undeclared");
    const policy = OutputAccessPolicy.create([outputDir]);
    const writer: WikiArtifactWriter = createWikiArtifactWriter(policy);

    const dirDecision = writer.authorizeDirectory(outputDir);
    expect(dirDecision.allowed).toBe(true);
    if (!dirDecision.allowed) throw new Error("expected allow");

    const mdDir = writer.ensureSubdirectory(dirDecision.canonicalDir, "markdown");
    expect(mdDir).toBe(realpathSync(path.join(outputDir, "markdown")));

    const fileDecision = writer.authorizeFile(mdDir, "index.md");
    expect(fileDecision.allowed).toBe(true);
    if (!fileDecision.allowed) throw new Error("expected allow");

    writer.publishFile(fileDecision, "# Wiki\n");
    expect(readFileSync(path.join(mdDir, "index.md"), "utf8")).toBe("# Wiki\n");
    expect(readdirSync(mdDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // Fail-closed: undeclared directory denied without creating anything
    const deniedDir = writer.authorizeDirectory(undeclaredDir);
    expect(deniedDir.allowed).toBe(false);
    expect(() => writer.ensureSubdirectory(undeclaredDir, "markdown")).toThrowError(OutputPolicyError);
    expect(existsSync(path.join(undeclaredDir, "markdown"))).toBe(false);

    // Fail-closed: unsafe subDirName (traversal, separators, UNC, NUL)
    for (const unsafe of ["", ".", "..", "a/b", "a\\b", "bad\0name", "\\\\host\\share"]) {
      expect(() => writer.ensureSubdirectory(outputDir, unsafe)).toThrowError(OutputPolicyError);
    }

    // Fail-closed: forged WikiOutputAllow outside declared roots
    expect(() =>
      writer.publishFile(
        {
          allowed: true,
          canonicalDir: undeclaredDir,
          canonicalPath: path.join(undeclaredDir, "escape.md"),
        },
        "bad",
      ),
    ).toThrowError(OutputPolicyError);
    expect(existsSync(path.join(undeclaredDir, "escape.md"))).toBe(false);
  });

  it("refuses a pre-existing symlink/junction subdirectory in ensureSubdirectory (CWE-59)", (context) => {
    const outputDir = makeTempDir("wiki-symlink");
    const outsideDir = makeTempDir("wiki-outside");
    const linkPath = path.join(outputDir, "markdown");
    try {
      symlinkSync(outsideDir, linkPath, IS_WIN ? "junction" : "dir");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        context.skip();
        return;
      }
      throw error;
    }

    const writer = createWikiArtifactWriter(OutputAccessPolicy.create([outputDir]));
    expect(() => writer.ensureSubdirectory(outputDir, "markdown")).toThrowError(OutputPolicyError);
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  it("reads optional bounded text files safely and rejects oversized or escaped files", async () => {
    const root = makeTempDir("safe-read");
    const outside = makeTempDir("safe-read-outside");
    const small = path.join(root, "small.txt");
    const big = path.join(root, "big.txt");
    const external = path.join(outside, "secret.txt");
    writeFileSync(small, "hello", "utf8");
    writeFileSync(big, "x".repeat(64), "utf8");
    writeFileSync(external, "secret", "utf8");

    expect(await readOptionalBoundedTextFile(small, 32, { root })).toEqual({ status: "ok", text: "hello" });
    expect(readOptionalBoundedTextFileSync(small, 32, { root })).toEqual({ status: "ok", text: "hello" });

    expect(await readOptionalBoundedTextFile(big, 16, { root })).toMatchObject({ status: "too-large" });
    expect(readOptionalBoundedTextFileSync(big, 16, { root })).toMatchObject({ status: "too-large" });

    expect(await readOptionalBoundedTextFile(path.join(root, "missing.txt"), 32, { root })).toEqual({
      status: "missing",
    });
    expect(await readOptionalBoundedTextFile(external, 32, { root })).toEqual({ status: "missing" });
    expect(() => readOptionalBoundedTextFileSync(small, -1, { root })).toThrow(RangeError);
  });
});
