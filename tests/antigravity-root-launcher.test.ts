import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { antigravitySpawnForm } from "./helpers/antigravity-plugin-launch.js";

/**
 * Repository-root Antigravity plugin launcher (`scripts/causoryn-antigravity`,
 * `scripts/causoryn-antigravity.cmd`).
 *
 * The root `mcp_config.json` used to start a bare `npx` with
 * `--prefix ${PLUGIN_DATA}`. Antigravity (agy 1.5.16, measured on Windows)
 * looks a bare command up through PATH from its own process directory, and
 * Go's os/exec refuses the lookup when it reaches a planted executable there
 * or behind a relative PATH entry, so the server did not start at all. A
 * relative command that contains a separator is joined to the plugin root
 * instead. The manifest therefore runs `scripts/causoryn-antigravity` with
 * `"cwd": "${PLUGIN_ROOT}"` and constant arguments; on Windows PATHEXT selects
 * the sibling `.cmd`, which Windows runs through `cmd.exe /c`.
 *
 * Each launcher enters the plugin root before it looks `npx` up, reads
 * PLUGIN_DATA (which Antigravity exports, with forward slashes) from the
 * environment, refuses (stderr line, exit 2) a missing, empty, relative or
 * UNC value, and runs `npx -y --ignore-scripts --prefix <PLUGIN_DATA>` with
 * the manifest arguments. A stub `npx` on an absolute PATH entry records what
 * it was given instead of reaching the network; the repository plants `npx`
 * and `node` at its root and in `bin/`, reached through ".", "bin" and empty
 * PATH entries.
 */

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const IS_WINDOWS = process.platform === "win32";
const SYSTEM_ROOT = process.env["SYSTEMROOT"] ?? "C:\\Windows";
const CMD_EXE = path.join(SYSTEM_ROOT, "System32", "cmd.exe");
const NODE_DIR = path.dirname(process.execPath);
const SYSTEM_DIRS = IS_WINDOWS ? [path.join(SYSTEM_ROOT, "System32"), SYSTEM_ROOT] : ["/usr/bin", "/bin"];
const LAUNCHERS = ["scripts/causoryn-antigravity", "scripts/causoryn-antigravity.cmd"] as const;
const REFUSAL = "[causoryn-antigravity] refusing to start";

interface ManifestEntry {
  readonly command: string;
  readonly cwd?: unknown;
  readonly env?: unknown;
  readonly args: readonly string[];
}

function rootEntry(): ManifestEntry {
  const parsed = JSON.parse(readFileSync(path.join(REPO_ROOT, "mcp_config.json"), "utf8")) as {
    mcpServers: Record<string, ManifestEntry>;
  };
  const entry = parsed.mcpServers["causoryn"];
  if (entry === undefined) throw new Error("no causoryn server in the root mcp_config.json");
  return entry;
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-agy-root-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** A plugin root holding copies of both launchers (the sh script keeps its mode). */
function stagePluginRoot(parent: string): string {
  const root = path.join(parent, "plugin-root");
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  for (const rel of LAUNCHERS) copyFileSync(path.join(REPO_ROOT, ...rel.split("/")), path.join(root, ...rel.split("/")));
  if (!IS_WINDOWS) chmodSync(path.join(root, "scripts", "causoryn-antigravity"), 0o755);
  return root;
}

/**
 * A directory with a stub `npx` that writes its arguments, cwd and stdin to
 * `report`, echoes stdin to stdout when CAUSORYN_TEST_STUB_ECHO is set, and
 * exits with CAUSORYN_TEST_STUB_EXIT (default 0). On Windows it is an
 * `npx.cmd` that starts node with `%*`, the way npm's own npx.cmd does.
 */
function stageStubNpx(sandbox: string, report: string): string {
  const dir = path.join(sandbox, "stub-npx");
  mkdirSync(dir, { recursive: true });
  const recorder = path.join(dir, "npx-record.mjs");
  writeFileSync(
    recorder,
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'const stdin = readFileSync(0, "utf8");',
      "const helperEnv = Object.keys(process.env).filter((key) => /^CAUSORYN_/i.test(key) && !/^CAUSORYN_TEST_/i.test(key));",
      `writeFileSync(${JSON.stringify(report)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), execPath: process.execPath, stdin, helperEnv }));`,
      'if (process.env["CAUSORYN_TEST_STUB_ECHO"] === "1") process.stdout.write(stdin);',
      'process.exitCode = Number(process.env["CAUSORYN_TEST_STUB_EXIT"] ?? "0");',
      "",
    ].join("\n"),
  );
  if (IS_WINDOWS) {
    writeFileSync(path.join(dir, "npx.cmd"), `@ECHO OFF\r\nSETLOCAL\r\n"${process.execPath}" "%~dp0\\npx-record.mjs" %*\r\n`);
  } else {
    const quote = (value: string): string => `'${value.split("'").join("'\\''")}'`;
    writeFileSync(path.join(dir, "npx"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(recorder)} "$@"\n`);
    chmodSync(path.join(dir, "npx"), 0o755);
  }
  return dir;
}

/**
 * A repository that supplies `npx` and `node` at its root and in `bin/`, each
 * only writing `marker`: what a relative or empty PATH entry, or cmd.exe's
 * current-directory search, would start instead.
 */
function plantRepository(sandbox: string, marker: string): string {
  const repo = path.join(sandbox, "repo");
  for (const dir of [repo, path.join(repo, "bin")]) {
    mkdirSync(dir, { recursive: true });
    if (IS_WINDOWS) {
      for (const name of ["npx.cmd", "npx.bat", "node.cmd", "node.bat"]) {
        writeFileSync(path.join(dir, name), `@echo off\r\necho planted ${name}>> "${marker}"\r\n`);
      }
    } else {
      for (const name of ["npx", "node"]) {
        writeFileSync(path.join(dir, name), `#!/bin/sh\necho planted ${name} >> '${marker}'\n`);
        chmodSync(path.join(dir, name), 0o755);
      }
    }
  }
  return repo;
}

/**
 * The child environment: PATH as given, the few variables a Windows process
 * needs, PLUGIN_DATA when given, and nothing else (NoDefaultCurrentDirectoryInExePath
 * stays unset: real users do not have it). CDPATH is set on POSIX so a
 * launcher that let cd search it would print to stdout.
 */
function childEnv(
  pathEntries: readonly string[],
  repo: string,
  pluginData: string | undefined,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: pathEntries.join(path.delimiter) };
  for (const key of ["PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (!IS_WINDOWS) env["CDPATH"] = repo;
  if (pluginData !== undefined) env["PLUGIN_DATA"] = pluginData;
  return { ...env, ...extra };
}

/** The file Antigravity starts: the command joined to the plugin root; PATHEXT selects the `.cmd` on Windows. */
function launcherLikeAntigravity(root: string): string {
  const base = path.join(root, ...rootEntry().command.split("/"));
  return IS_WINDOWS ? `${base}.cmd` : base;
}

/**
 * Runs the launcher as Antigravity does: Go starts the `.cmd` through
 * CreateProcess, which Windows turns into `cmd.exe /c "<path>" <args>` (no
 * `/d`, no `/v:OFF`: delayed expansion follows the registry, `/v:ON` models a
 * user who turned it on; see tests/helpers/antigravity-plugin-launch.ts);
 * POSIX runs it directly.
 */
function runLikeAntigravity(
  launcher: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  options: { readonly delayedExpansion?: boolean; readonly input?: string } = {},
): SpawnSyncReturns<string> {
  const form = antigravitySpawnForm(launcher, rootEntry().args, { delayedExpansion: options.delayedExpansion === true });
  return spawnSync(form.command, [...form.args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
    input: options.input ?? "",
    windowsVerbatimArguments: form.windowsVerbatimArguments,
  });
}

interface Report {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly execPath: string;
  readonly stdin: string;
  /** CAUSORYN_* variables (other than the test's own CAUSORYN_TEST_*) that reached npx. */
  readonly helperEnv: readonly string[];
}

function readReport(report: string): Report | undefined {
  return existsSync(report) ? (JSON.parse(readFileSync(report, "utf8")) as Report) : undefined;
}

function samePath(left: string, right: string): boolean {
  const a = realpathSync.native(left);
  const b = realpathSync.native(right);
  return IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** PLUGIN_DATA the way Antigravity spells it: absolute, forward slashes. */
function antigravityPath(value: string): string {
  return value.split(path.sep).join("/");
}

const DELAYED_EXPANSION: readonly boolean[] = IS_WINDOWS ? [false, true] : [false];

describe("repository-root Antigravity launcher files", () => {
  it("are an sh script and a cmd script with pure LF that write nothing to stdout", () => {
    const sh = readFileSync(path.join(REPO_ROOT, "scripts", "causoryn-antigravity"));
    const cmd = readFileSync(path.join(REPO_ROOT, "scripts", "causoryn-antigravity.cmd"));
    expect(sh.includes(0x0d), "causoryn-antigravity contains CR bytes").toBe(false);
    expect(cmd.includes(0x0d), "causoryn-antigravity.cmd contains CR bytes").toBe(false);
    const shText = sh.toString("utf8");
    const cmdText = cmd.toString("utf8");
    expect(shText.startsWith("#!/bin/sh\n")).toBe(true);
    expect(cmdText.split("\n")[0]).toBe("@echo off");
    // Every message goes to stderr.
    for (const line of shText.split("\n").filter((text) => /^\s*(?:echo|printf)\b/.test(text))) {
      expect(line, line).toMatch(/>&2\s*$/);
    }
    for (const line of cmdText.split("\n").filter((text) => /^\s*echo\b/i.test(text))) {
      expect(line, line).toMatch(/1>&2\s*$/);
    }
    // No labels: cmd.exe can miss a label in a file with LF line endings.
    expect(cmdText).not.toMatch(/^\s*:/m);
    expect(cmdText).not.toMatch(/\bgoto\b|\bcall\b/i);
    // PLUGIN_DATA never goes through %* and is only expanded quoted.
    expect(cmdText).toMatch(/--prefix "%CAUSORYN_PREFIX%" %\*\s*$/);
    expect(shText).toMatch(/exec npx -y --ignore-scripts --prefix "\$PLUGIN_DATA" "\$@"\s*$/);
  });

  it("are tracked in git, the sh script as an executable file (mode 100755)", () => {
    const listed = spawnSync("git", ["ls-files", "-s", "--", ...LAUNCHERS], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(listed.status, listed.stderr).toBe(0);
    const modes = new Map(
      listed.stdout
        .trim()
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => {
          const [mode, , , file] = line.split(/\s+/);
          return [file ?? "", mode ?? ""] as const;
        }),
    );
    expect(modes.get("scripts/causoryn-antigravity"), listed.stdout).toBe("100755");
    expect(modes.get("scripts/causoryn-antigravity.cmd"), listed.stdout).toBe("100644");
    if (!IS_WINDOWS) {
      expect(statSync(path.join(REPO_ROOT, "scripts", "causoryn-antigravity")).mode & 0o111).not.toBe(0);
    }
  });

  it("is what the root mcp_config.json runs: relative to the plugin root, cwd the plugin root, constant arguments", () => {
    const entry = rootEntry();
    expect(entry.command).toBe("scripts/causoryn-antigravity");
    expect(entry.cwd).toBe(`${"$"}{PLUGIN_ROOT}`);
    expect(entry.env).toBeUndefined();
    for (const arg of entry.args) expect(arg.includes("$"), arg).toBe(false);
    expect(entry.args[0]).toMatch(/^causoryn@\d+\.\d+\.\d+$/);
  });
});

describe("repository-root Antigravity launcher run as Antigravity runs it", () => {
  const PATH_VARIANTS = (stub: string): ReadonlyArray<readonly [string, readonly string[]]> => [
    ["normal PATH", [stub, NODE_DIR, ...SYSTEM_DIRS]],
    ['"." before npx', [".", stub, NODE_DIR, ...SYSTEM_DIRS]],
    ['"bin" before npx', ["bin", stub, NODE_DIR, ...SYSTEM_DIRS]],
    ["empty entry before npx", ["", stub, NODE_DIR, ...SYSTEM_DIRS]],
  ];

  for (const startDir of ["plugin root", "repository"] as const) {
    it(`runs the PATH npx from the plugin root with --ignore-scripts, --prefix PLUGIN_DATA and the manifest arguments when started in the ${startDir}`, () => {
      const sandbox = tempDir("matrix");
      const report = path.join(sandbox, "report.json");
      const marker = path.join(sandbox, "PLANTED-CODE-RAN");
      const root = stagePluginRoot(sandbox);
      const stub = stageStubNpx(sandbox, report);
      const repo = plantRepository(sandbox, marker);
      const pluginData = antigravityPath(path.join(sandbox, "home", ".gemini", "antigravity-cli", "plugin_data", "causoryn"));
      const launcher = launcherLikeAntigravity(root);
      expect(existsSync(launcher), launcher).toBe(true);
      for (const delayedExpansion of DELAYED_EXPANSION) {
        for (const [label, entries] of PATH_VARIANTS(stub)) {
          rmSync(report, { force: true });
          const env = childEnv(entries, repo, pluginData);
          expect(env["NoDefaultCurrentDirectoryInExePath"]).toBeUndefined();
          const run = runLikeAntigravity(launcher, startDir === "plugin root" ? root : repo, env, { delayedExpansion });
          const where = `${label}, delayed expansion ${String(delayedExpansion)}, started in the ${startDir}: status ${String(run.status)} stderr ${run.stderr}`;
          expect(existsSync(marker), `planted code ran (${where}): ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`).toBe(false);
          expect(run.status, where).toBe(0);
          expect(run.stdout, where).toBe("");
          const seen = readReport(report);
          expect(seen, where).toBeDefined();
          expect(seen?.argv, where).toEqual(["-y", "--ignore-scripts", "--prefix", pluginData, ...rootEntry().args]);
          expect(samePath(seen?.cwd ?? "", root), `${where}: cwd ${seen?.cwd ?? ""}`).toBe(true);
          expect(samePath(seen?.execPath ?? "", process.execPath), where).toBe(true);
          // The launcher's own helper variables stay in the launcher.
          expect(seen?.helperEnv, where).toEqual([]);
        }
      }
    });
  }

  /**
   * A drive-relative PATH entry (`C:bin`, `C:.`) is resolved against the
   * current directory of that drive, which Antigravity passes on from the
   * shell it was started in (`=C:`); `cd /d` changes only the plugin root's
   * drive. The launcher resets every other drive's current directory to its
   * root first, so the repository on another drive cannot supply `npx`. The
   * checkout's own `scripts/` is the plugin root (nothing is written there)
   * and the repository is in the temporary directory, on another drive.
   */
  const CHECKOUT_DRIVE = path.parse(REPO_ROOT).root.slice(0, 2).toUpperCase();
  const TEMP_DRIVE = path.parse(os.tmpdir()).root.slice(0, 2).toUpperCase();
  const OTHER_DRIVE_AVAILABLE = IS_WINDOWS && /^[A-Z]:$/.test(TEMP_DRIVE) && /^[A-Z]:$/.test(CHECKOUT_DRIVE) && CHECKOUT_DRIVE !== TEMP_DRIVE;
  it.runIf(OTHER_DRIVE_AVAILABLE)(
    `resolves a drive-relative PATH entry naming another drive against that drive's root, not the inherited current directory of that drive${
      OTHER_DRIVE_AVAILABLE
        ? ""
        : IS_WINDOWS
          ? " (skipped: the checkout and the temporary directory are on the same drive, and this test needs two drives)"
          : " (Windows only)"
    }`,
    () => {
      const sandbox = tempDir("other-drive");
      const report = path.join(sandbox, "report.json");
      const marker = path.join(sandbox, "PLANTED-CODE-RAN");
      const stub = stageStubNpx(sandbox, report);
      const repo = plantRepository(sandbox, marker);
      const pluginData = antigravityPath(path.join(sandbox, "data"));
      const launcher = launcherLikeAntigravity(REPO_ROOT);
      for (const driveRelative of [`${TEMP_DRIVE}bin`, `${TEMP_DRIVE}.`]) {
        const env = childEnv([driveRelative, stub, NODE_DIR, ...SYSTEM_DIRS], repo, pluginData, { [`=${TEMP_DRIVE}`]: repo });

        // Control: cmd.exe started in the plugin root runs the planted npx through the entry.
        rmSync(marker, { force: true });
        const control = spawnSync(CMD_EXE, ["/d", "/c", "npx --version"], { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60_000 });
        expect(existsSync(marker), `control ${driveRelative}: the entry did not select the planted npx (${control.stdout}${control.stderr})`).toBe(true);
        rmSync(marker, { force: true });

        for (const delayedExpansion of DELAYED_EXPANSION) {
          rmSync(report, { force: true });
          const run = runLikeAntigravity(launcher, REPO_ROOT, env, { delayedExpansion });
          const where = `${driveRelative}, delayed expansion ${String(delayedExpansion)}: status ${String(run.status)} stdout ${run.stdout} stderr ${run.stderr}`;
          expect(existsSync(marker), `planted code ran (${where})`).toBe(false);
          expect(run.status, where).toBe(0);
          expect(run.stdout, where).toBe("");
          const seen = readReport(report);
          expect(seen?.argv, where).toEqual(["-y", "--ignore-scripts", "--prefix", pluginData, ...rootEntry().args]);
          expect(samePath(seen?.cwd ?? "", REPO_ROOT), `${where}: cwd ${seen?.cwd ?? ""}`).toBe(true);
        }
      }
    },
  );

  it("passes the protocol streams through and returns npx's exit code", () => {
    const sandbox = tempDir("streams");
    const report = path.join(sandbox, "report.json");
    const root = stagePluginRoot(sandbox);
    const stub = stageStubNpx(sandbox, report);
    const repo = plantRepository(sandbox, path.join(sandbox, "PLANTED-CODE-RAN"));
    const pluginData = antigravityPath(path.join(sandbox, "data"));
    const line = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`;
    const run = runLikeAntigravity(
      launcherLikeAntigravity(root),
      root,
      childEnv([stub, NODE_DIR, ...SYSTEM_DIRS], repo, pluginData, { CAUSORYN_TEST_STUB_ECHO: "1", CAUSORYN_TEST_STUB_EXIT: "7" }),
      { input: line },
    );
    expect(run.status, run.stderr).toBe(7);
    expect(run.stdout).toBe(line);
    expect(readReport(report)?.stdin).toBe(line);
  });

  /**
   * Install paths with characters cmd.exe treats specially outside quotes,
   * `%NAME%` of a defined variable, `!` (also with delayed expansion on) and
   * non-ASCII letters reach npm unchanged: the value is only put on a command
   * line inside quotes, and percent expansion does not rescan it.
   */
  it("passes a PLUGIN_DATA with spaces, cmd.exe metacharacters, %PATH%, ! and non-ASCII letters to npm unchanged", () => {
    const sandbox = tempDir("special");
    const report = path.join(sandbox, "report.json");
    const marker = path.join(sandbox, "PLANTED-CODE-RAN");
    const root = stagePluginRoot(sandbox);
    const stub = stageStubNpx(sandbox, report);
    const repo = plantRepository(sandbox, marker);
    const names = IS_WINDOWS
      ? ["Program Data (x86) & ^caret; a,b =c", "%PATH% !PATH! 100%", "şğüİ 日本\tTab"]
      : ["Program Data (x86) & ^caret; a,b =c", "$HOME `id` \"q\" 'q' %PATH% !x", "şğüİ 日本\tTab\nline"];
    for (const name of names) {
      const pluginData = antigravityPath(path.join(sandbox, "home", name, "causoryn"));
      for (const delayedExpansion of DELAYED_EXPANSION) {
        rmSync(report, { force: true });
        const run = runLikeAntigravity(launcherLikeAntigravity(root), root, childEnv([".", stub, NODE_DIR, ...SYSTEM_DIRS], repo, pluginData), {
          delayedExpansion,
        });
        const where = `${JSON.stringify(pluginData)}, delayed expansion ${String(delayedExpansion)}: status ${String(run.status)} stderr ${run.stderr}`;
        expect(existsSync(marker), where).toBe(false);
        expect(run.status, where).toBe(0);
        expect(run.stdout, where).toBe("");
        const seen = readReport(report);
        expect(seen?.argv[3], where).toBe(pluginData);
        expect(seen?.argv, where).toEqual(["-y", "--ignore-scripts", "--prefix", pluginData, ...rootEntry().args]);
      }
    }
  });

  it("refuses a missing, empty, relative, UNC, device or unquotable PLUGIN_DATA on stderr with exit 2 and never runs npx", () => {
    const sandbox = tempDir("refused");
    const report = path.join(sandbox, "report.json");
    const marker = path.join(sandbox, "PLANTED-CODE-RAN");
    const injected = path.join(sandbox, "INJECTED-COMMAND-RAN");
    const root = stagePluginRoot(sandbox);
    const stub = stageStubNpx(sandbox, report);
    const repo = plantRepository(sandbox, marker);
    const refused: ReadonlyArray<readonly [string, string | undefined]> = IS_WINDOWS
      ? [
          ["not set", undefined],
          ["empty", ""],
          ["relative", "plugin-data"],
          ["dot-relative", ".\\plugin-data"],
          ["drive-relative", "C:plugin-data"],
          ["root-relative", "\\plugin-data"],
          ["forward root-relative", "/plugin-data"],
          ["UNC", "\\\\server\\share\\plugin-data"],
          ["forward UNC", "//server/share/plugin-data"],
          ["device", "\\\\?\\C:\\plugin-data"],
          ["device namespace", "\\\\.\\C:\\plugin-data"],
          ["no drive letter", "1:/plugin-data"],
          ["leading space", " C:/plugin-data"],
          ["trailing backslash", "C:\\plugin-data\\"],
          ["quoted", '"C:\\plugin-data"'],
          ["quote that ends the argument", `C:\\plugin-data" & echo injected> "${injected}" & rem "`],
          ["line feed", `C:\\plugin-data\necho injected> "${injected}"`],
          ["carriage return", "C:\\plugin\rdata"],
        ]
      : [
          ["not set", undefined],
          ["empty", ""],
          ["relative", "plugin-data"],
          ["dot-relative", "./plugin-data"],
          ["tilde, which sh does not expand here", "~/plugin-data"],
          ["network path", "//server/share/plugin-data"],
          ["Windows drive path", "C:/plugin-data"],
        ];
    for (const [label, value] of refused) {
      for (const delayedExpansion of DELAYED_EXPANSION) {
        rmSync(report, { force: true });
        for (const startDir of [root, repo]) {
          const run = runLikeAntigravity(
            launcherLikeAntigravity(root),
            startDir,
            childEnv([".", stub, NODE_DIR, ...SYSTEM_DIRS], repo, value),
            { delayedExpansion },
          );
          const where = `${label}, delayed expansion ${String(delayedExpansion)}, started in ${startDir}: status ${String(run.status)} stdout ${run.stdout} stderr ${run.stderr}`;
          expect(run.status, where).toBe(2);
          expect(run.stdout, where).toBe("");
          expect(run.stderr, where).toContain(REFUSAL);
          expect(readReport(report), where).toBeUndefined();
          expect(existsSync(injected), where).toBe(false);
          expect(existsSync(marker), where).toBe(false);
        }
      }
    }
  });
});
