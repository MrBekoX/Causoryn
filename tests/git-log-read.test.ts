/**
 * git-read: the `log` subcommand (used by the history insight engines) is the
 * only history-walking form the runner accepts, and only in one validated argv
 * shape. Every check uses real temporary repositories. Poison fixtures point
 * repository-local keys at a script that creates a marker file; the assertion
 * is that no marker ever appears, while a control run with plain `git` proves
 * each fixture is live.
 */
import { execFile as execFileCallback, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import {
  GIT_DEV_NULL,
  defaultGitProcessRunner,
  resetGitRuntimeCachesForTesting,
  runGit,
  setGitProcessRunnerForTesting,
} from "@causoryn/workspace/git";

const execFile = promisify(execFileCallback);

const FORMAT_PLAIN = "--format=%H%x1f%P%x1f%ct";
const FORMAT_AUTHORS = "--format=%H%x1f%P%x1f%ct%x1f%ae";

/** The canonical argv the history reader sends. */
function logArgv(sha: string, overrides: { drop?: readonly string[]; add?: readonly string[] } = {}): string[] {
  const base = [
    "log",
    "-z",
    "--numstat",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-show-signature",
    "--no-use-mailmap",
    "--encoding=UTF-8",
    "-M",
    "--no-merges",
    "--max-count=50",
    FORMAT_PLAIN,
    "--end-of-options",
  ];
  const kept = base.filter((arg) => !(overrides.drop ?? []).includes(arg));
  const endIndex = kept.indexOf("--end-of-options");
  if (endIndex < 0) return [...kept, ...(overrides.add ?? []), sha];
  return [...kept.slice(0, endIndex), ...(overrides.add ?? []), ...kept.slice(endIndex), sha];
}

async function plainGit(repo: string, args: readonly string[]): Promise<string> {
  const res = await execFile("git", ["-C", repo, ...args], {
    shell: false,
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return res.stdout;
}

async function rejection(action: () => Promise<unknown>): Promise<GraphRepositoryError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return error as GraphRepositoryError;
  }
  throw new Error("expected a GraphRepositoryError rejection");
}

const cleanup: string[] = [];
afterAll(() => {
  for (const dir of cleanup) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
afterEach(() => {
  setGitProcessRunnerForTesting(undefined);
  resetGitRuntimeCachesForTesting();
});

function makeMarkerKit(): {
  readonly dir: string;
  command(name: string): string;
  /** An executable file (not a command line) for keys such as gpg.program that name a program path. */
  program(name: string): string;
  hits(): string[];
  clear(): void;
} {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-gitlog-marker-")));
  cleanup.push(dir);
  const script = path.join(dir, "marker.mjs");
  writeFileSync(
    script,
    'import { writeFileSync } from "node:fs";\n' +
      'writeFileSync(process.argv[2], "executed");\n' +
      "process.exit(1);\n",
    "utf8",
  );
  return {
    dir,
    command(name: string): string {
      return [process.execPath, script, path.join(dir, `${name}.hit`)]
        .map((part) => JSON.stringify(part.replace(/\\/g, "/")))
        .join(" ");
    },
    program(name: string): string {
      const hit = path.join(dir, `${name}.hit`);
      if (process.platform === "win32") {
        const file = path.join(dir, `${name}.cmd`);
        writeFileSync(file, `@"${process.execPath}" "${script}" "${hit}"\r\n`, "utf8");
        return file.replace(/\\/g, "/");
      }
      const file = path.join(dir, name);
      writeFileSync(
        file,
        `#!/bin/sh\nexec '${process.execPath}' '${script}' '${hit}'\n`,
        { encoding: "utf8", mode: 0o755 },
      );
      return file;
    },
    hits(): string[] {
      return readdirSync(dir).filter((entry) => entry.endsWith(".hit")).sort();
    },
    clear(): void {
      for (const entry of readdirSync(dir)) {
        if (entry.endsWith(".hit")) rmSync(path.join(dir, entry), { force: true });
      }
    },
  };
}

async function makeRepo(prefix: string): Promise<string> {
  const repo = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup.push(repo);
  await plainGit(repo, ["init", "-q", "-b", "main"]);
  await plainGit(repo, ["config", "user.name", "Causoryn Test"]);
  await plainGit(repo, ["config", "user.email", "test@causoryn.invalid"]);
  await plainGit(repo, ["config", "core.autocrlf", "false"]);
  return repo;
}

describe("git-read: runGit accepts exactly one validated `log` argv form", () => {
  let repo: string;
  let head: string;
  beforeAll(async () => {
    repo = await makeRepo("causoryn-gitlog-argv-");
    writeFileSync(path.join(repo, "a.txt"), "x\n", "utf8");
    await plainGit(repo, ["add", "-A"]);
    await plainGit(repo, ["commit", "-q", "-m", "c1"]);
    head = (await plainGit(repo, ["rev-parse", "HEAD"])).trim();
  }, 60_000);

  it("runs the canonical form and returns the NUL-framed numstat output", async () => {
    const out = await runGit(repo, logArgv(head));
    expect(out.startsWith(`${head}\x1f\x1f`)).toBe(true);
    expect(out).toContain("\n1\t0\ta.txt\0");
    const withAuthors = await runGit(
      repo,
      logArgv(head, { drop: [FORMAT_PLAIN], add: [FORMAT_AUTHORS] }),
    );
    expect(withAuthors).toContain("\x1ftest@causoryn.invalid\0");
  }, 60_000);

  it("accepts the first-parent form and the no-renames form", async () => {
    const firstParent = logArgv(head, {
      drop: ["--no-merges"],
      add: ["--first-parent", "--diff-merges=first-parent"],
    });
    expect(await runGit(repo, firstParent)).toContain("a.txt");
    const noRenames = logArgv(head, { drop: ["-M"], add: ["--no-renames"] });
    expect(await runGit(repo, noRenames)).toContain("a.txt");
    // The largest request the history reader can make: maxCommits ceiling (10000) plus one.
    const ceiling = logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=10001"] });
    expect(await runGit(repo, ceiling)).toContain("a.txt");
  }, 60_000);

  it("rejects every other shape before git starts", async () => {
    const spawned: Array<readonly string[]> = [];
    setGitProcessRunnerForTesting((file, args, options) => {
      if (args.includes("-C")) spawned.push(args);
      return defaultGitProcessRunner(file, args, options);
    });
    const withoutFlag = (flag: string): string[] => logArgv(head, { drop: [flag] });
    const rejected: Array<[string, string[]]> = [
      ["patch output", logArgv(head, { add: ["-p"] })],
      ["external diff", logArgv(head, { add: ["--ext-diff"] })],
      ["textconv", logArgv(head, { add: ["--textconv"] })],
      ["show signature", logArgv(head, { drop: ["--no-show-signature"], add: ["--show-signature"] })],
      ["missing --no-show-signature", withoutFlag("--no-show-signature")],
      ["missing --no-ext-diff", withoutFlag("--no-ext-diff")],
      ["missing --no-textconv", withoutFlag("--no-textconv")],
      ["missing --no-use-mailmap", withoutFlag("--no-use-mailmap")],
      // `--no-mailmap` is an alias that only git 2.28 and newer knows; the accepted spelling works from 2.24.
      ["alias spelling --no-mailmap", logArgv(head, { drop: ["--no-use-mailmap"], add: ["--no-mailmap"] })],
      ["both mailmap spellings", logArgv(head, { add: ["--no-mailmap"] })],
      ["missing -z", withoutFlag("-z")],
      ["missing --numstat", withoutFlag("--numstat")],
      ["missing --encoding", withoutFlag("--encoding=UTF-8")],
      ["missing --end-of-options", withoutFlag("--end-of-options")],
      ["missing --max-count", withoutFlag("--max-count=50")],
      ["missing format", withoutFlag(FORMAT_PLAIN)],
      ["missing merge policy", withoutFlag("--no-merges")],
      ["missing rename policy", withoutFlag("-M")],
      ["both rename policies", logArgv(head, { add: ["--no-renames"] })],
      ["both merge policies", logArgv(head, { add: ["--first-parent", "--diff-merges=first-parent"] })],
      ["first-parent without diff-merges", logArgv(head, { drop: ["--no-merges"], add: ["--first-parent"] })],
      ["duplicate flag", logArgv(head, { add: ["--numstat"] })],
      ["format with patch placeholder", logArgv(head, { drop: [FORMAT_PLAIN], add: ["--format=%H%x1f%an"] })],
      ["format with body", logArgv(head, { drop: [FORMAT_PLAIN], add: ["--format=%H%x1f%P%x1f%ct%x1f%b"] })],
      ["pretty alias", logArgv(head, { drop: [FORMAT_PLAIN], add: ["--pretty=full"] })],
      ["max-count zero", logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=0"] })],
      ["max-count huge", logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=99999999"] })],
      // The history reader asks for at most maxCommits (10000) + 1.
      ["max-count one above the history ceiling", logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=10002"] })],
      ["max-count leading zero", logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=050"] })],
      ["max-count negative", logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=-1"] })],
      ["max-count hex", logArgv(head, { drop: ["--max-count=50"], add: ["--max-count=0x10"] })],
      ["output file", logArgv(head, { add: ["--output=out.txt"] })],
      ["exec option", logArgv(head, { add: ["--exec=evil"] })],
      ["branch name instead of sha", logArgv("main")],
      ["short sha", logArgv(head.slice(0, 12))],
      ["upper-case sha", logArgv(head.toUpperCase())],
      ["range", logArgv(`${head}..${head}`)],
      ["revision with suffix", logArgv(`${head}^`)],
      ["pathspec after sha", [...logArgv(head), "--", "a.txt"]],
      ["second revision", [...logArgv(head), head]],
      ["option as revision", logArgv("--all")],
      ["no revision", logArgv(head).slice(0, -1)],
      ["empty argument", [...logArgv(head).slice(0, -1), "", head]],
    ];
    for (const [label, argv] of rejected) {
      const error = await rejection(() => runGit(repo, argv));
      expect(error.code, label).toBe("compare/git-command-not-allowed");
    }
    expect(spawned).toEqual([]);
  }, 60_000);

  it("every log call carries the pager, signature and credential hardening", async () => {
    const seen: Array<readonly string[]> = [];
    setGitProcessRunnerForTesting((file, args, options) => {
      if (args.includes("-C")) seen.push(args);
      return defaultGitProcessRunner(file, args, options);
    });
    await runGit(repo, logArgv(head));
    expect(seen).toHaveLength(1);
    const args = seen[0]!;
    const subcommandIndex = args.indexOf("log");
    expect(subcommandIndex).toBeGreaterThan(0);
    expect(args.indexOf("--no-pager")).toBeLessThan(subcommandIndex);
    const configs: string[] = [];
    for (let i = 0; i < subcommandIndex; i += 1) {
      if (args[i] === "-c") configs.push(args[i + 1]!);
    }
    expect(configs).toContain("log.showSignature=false");
    expect(configs).toContain("diff.external=false");
    expect(configs).toContain("credential.helper=");
    // `git log --numstat` is the only allowlisted form that reads these two path-valued keys.
    expect(configs).toContain(`diff.orderFile=${GIT_DEV_NULL}`);
    expect(configs).toContain(`core.attributesFile=${GIT_DEV_NULL}`);
  }, 60_000);
});

describe("git-read: repository-local command keys never run during a history read", () => {
  let repo: string;
  let kit: ReturnType<typeof makeMarkerKit>;
  let signed: string;

  beforeAll(async () => {
    kit = makeMarkerKit();
    repo = await makeRepo("causoryn-gitlog-poison-");
    writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
    writeFileSync(path.join(repo, ".gitattributes"), "* diff=drv\n", "utf8");
    await plainGit(repo, ["add", "-A"]);
    await plainGit(repo, ["commit", "-q", "-m", "c1"]);
    writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n", "utf8");
    await plainGit(repo, ["add", "-A"]);
    await plainGit(repo, ["commit", "-q", "-m", "c2"]);
    // A commit object carrying a (fake) signature header: with log.showSignature
    // an unhardened `git log` hands it to gpg.program.
    const tree = (await plainGit(repo, ["rev-parse", "HEAD^{tree}"])).trim();
    const parent = (await plainGit(repo, ["rev-parse", "HEAD"])).trim();
    const commitText =
      `tree ${tree}\nparent ${parent}\n` +
      "author A <a@causoryn.invalid> 1700000000 +0000\n" +
      "committer A <a@causoryn.invalid> 1700000000 +0000\n" +
      "gpgsig -----BEGIN PGP SIGNATURE-----\n \n fake\n -----END PGP SIGNATURE-----\n\nsigned\n";
    const hashed = spawnSync("git", ["-C", repo, "hash-object", "-t", "commit", "-w", "--stdin"], {
      input: commitText,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
    });
    expect(hashed.status).toBe(0);
    signed = (hashed.stdout ?? "").trim();
    await plainGit(repo, ["update-ref", "refs/heads/main", signed]);

    const hooksDir = path.join(kit.dir, "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const keys: Array<[string, string]> = [
      ["log.showSignature", "true"],
      ["gpg.program", kit.program("gpg-program")],
      ["gpg.ssh.program", kit.program("gpg-ssh-program")],
      ["gpg.x509.program", kit.program("gpg-x509-program")],
      ["diff.external", kit.command("diff-external")],
      ["diff.drv.textconv", kit.command("diff-textconv")],
      ["diff.drv.command", kit.command("diff-command")],
      ["core.pager", kit.command("core-pager")],
      ["pager.log", kit.command("pager-log")],
      ["core.fsmonitor", kit.command("core-fsmonitor")],
      ["core.hooksPath", hooksDir.replace(/\\/g, "/")],
      ["alias.log", `!${kit.command("alias-log")}`],
      ["log.mailmap", "true"],
      ["mailmap.file", path.join(kit.dir, "no-such-mailmap").replace(/\\/g, "/")],
    ];
    for (const [key, value] of keys) await plainGit(repo, ["config", key, value]);

    // Control: unhardened git really starts the configured programs.
    await plainGit(repo, ["log", "-1", "--show-signature", signed]).catch(() => undefined);
    await plainGit(repo, ["log", "-p", "-2", signed]).catch(() => undefined);
    await plainGit(repo, ["log", "-p", "--ext-diff", "-2", signed]).catch(() => undefined);
    expect(kit.hits()).toEqual(
      expect.arrayContaining(["diff-command.hit", "diff-textconv.hit", "gpg-program.hit"]),
    );
    kit.clear();
  }, 60_000);

  it("the history log forms start no configured command", async () => {
    const firstParent = logArgv(signed, {
      drop: ["--no-merges"],
      add: ["--first-parent", "--diff-merges=first-parent"],
    });
    const forms = [
      logArgv(signed),
      logArgv(signed, { drop: [FORMAT_PLAIN], add: [FORMAT_AUTHORS] }),
      firstParent,
      logArgv(signed, { drop: ["-M"], add: ["--no-renames"] }),
    ];
    for (const argv of forms) {
      const out = await runGit(repo, argv);
      expect(out.startsWith(signed)).toBe(true);
      expect(out).toContain("a.txt");
    }
    expect(kit.hits()).toEqual([]);
  }, 60_000);
});

describe("git-read: path-valued repository keys are not honored by a history read", () => {
  let repo: string;
  let head: string;
  let dir: string;

  beforeAll(async () => {
    dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-gitlog-paths-")));
    cleanup.push(dir);
    repo = await makeRepo("causoryn-gitlog-pathkeys-");
    writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
    await plainGit(repo, ["add", "-A"]);
    await plainGit(repo, ["commit", "-q", "-m", "c1"]);
    writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n", "utf8");
    await plainGit(repo, ["add", "-A"]);
    await plainGit(repo, ["commit", "-q", "-m", "c2"]);
    head = (await plainGit(repo, ["rev-parse", "HEAD"])).trim();
  }, 60_000);

  afterEach(async () => {
    await plainGit(repo, ["config", "--unset-all", "diff.orderFile"]).catch(() => undefined);
    await plainGit(repo, ["config", "--unset-all", "core.attributesFile"]).catch(() => undefined);
  });

  it("diff.orderFile: live control fails without hardening, the runner never opens the file", async () => {
    // A path that does not exist: git reports `failed to read orderfile` only when it
    // opens it, so success proves the file was never read. No network or device path.
    const missing = path.join(dir, "no-such-order-file").replace(/\\/g, "/");
    await plainGit(repo, ["config", "diff.orderFile", missing]);
    const control = await plainGit(repo, logArgv(head)).then(
      () => "ok",
      (error: unknown) => String((error as { stderr?: unknown }).stderr ?? error),
    );
    expect(control).toContain("failed to read orderfile");
    const out = await runGit(repo, logArgv(head));
    expect(out.startsWith(head)).toBe(true);
    expect(out).toContain("\n1\t0\ta.txt\0");
  }, 60_000);

  it("core.attributesFile: live control changes numstat without hardening, the runner ignores it", async () => {
    const attributes = path.join(dir, "attributes");
    writeFileSync(attributes, "* -diff\n", "utf8");
    await plainGit(repo, ["config", "core.attributesFile", attributes.replace(/\\/g, "/")]);
    const control = await plainGit(repo, logArgv(head));
    expect(control).toContain("\n-\t-\ta.txt\0");
    const out = await runGit(repo, logArgv(head));
    expect(out).toContain("\n1\t0\ta.txt\0");
    expect(out).not.toContain("\n-\t-\ta.txt\0");
  }, 60_000);
});
