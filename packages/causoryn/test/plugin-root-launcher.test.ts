import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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

/**
 * Plugin-root launcher (`scripts/causoryn-plugin`, `scripts/causoryn-plugin.cmd`).
 *
 * Codex resolves a bare manifest `command` such as `node` with `which_in`
 * against its own process cwd, so an empty or relative PATH entry let a
 * `node.cmd` planted in the repository (or in the directory Codex was started
 * from) run instead of Node (measured on Codex 0.172.0). A command that
 * contains a separator is resolved against the manifest `cwd` instead, which
 * Codex resolves against the plugin root (codex-mcp plugin_config.rs, which
 * finder.rs). The manifest therefore runs `./scripts/causoryn-plugin` with
 * `"cwd": "."`: on POSIX the extensionless sh script, on Windows (PATHEXT) the
 * sibling `.cmd`, run as `cmd.exe /e:ON /v:OFF /d /c ""<path>" <args>"`.
 *
 * Each launcher first enters the plugin root (the parent of its own
 * directory), so `node` is looked up from there even when a host passes
 * another cwd: sh and cmd.exe resolve relative and empty PATH entries (and
 * cmd.exe the current directory itself) against their cwd. These tests run
 * the launchers the way the host does, from the plugin root and from the
 * repository, with every PATH form that selected a planted `node` before.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(path.dirname(PKG_DIR));
const IS_WINDOWS = process.platform === "win32";
const SYSTEM_ROOT = process.env["SYSTEMROOT"] ?? "C:\\Windows";
const CMD_EXE = path.join(SYSTEM_ROOT, "System32", "cmd.exe");
const NODE_DIR = path.dirname(process.execPath);
const SYSTEM_DIRS = IS_WINDOWS ? [path.join(SYSTEM_ROOT, "System32"), SYSTEM_ROOT] : ["/usr/bin", "/bin"];

interface CodexEntry {
  readonly command: string;
  readonly cwd?: unknown;
  readonly args: readonly string[];
}

function codexEntry(): CodexEntry {
  const parsed = JSON.parse(readFileSync(path.join(PKG_DIR, ".codex-plugin", "mcp.json"), "utf8")) as {
    mcpServers: Record<string, CodexEntry>;
  };
  const entry = parsed.mcpServers["causoryn"];
  if (entry === undefined) throw new Error("no causoryn server in the Codex manifest");
  return entry;
}

function manifestVersion(entry: CodexEntry): string {
  return entry.args[entry.args.indexOf("--expected-version") + 1] ?? "";
}

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-plugin-root-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** Copies both launchers from the package into `<root>/scripts`, keeping the sh script's mode. */
function copyLaunchers(root: string): void {
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  for (const name of ["causoryn-plugin", "causoryn-plugin.cmd"]) {
    copyFileSync(path.join(PKG_DIR, "scripts", name), path.join(root, "scripts", name));
  }
}

/**
 * A plugin root whose `scripts/plugin-mcp-launcher.mjs` is a stub that writes
 * the node that runs it, its cwd and its arguments to `report`, and exits
 * with `CAUSORYN_TEST_STUB_EXIT` (default 0). It writes nothing to stdout.
 */
function stageStubPluginRoot(sandbox: string, report: string): string {
  const root = path.join(sandbox, "plugin-root");
  copyLaunchers(root);
  writeFileSync(
    path.join(root, "scripts", "plugin-mcp-launcher.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(report)}, JSON.stringify({ execPath: process.execPath, cwd: process.cwd(), argv: process.argv.slice(2) }));`,
      'process.exitCode = Number(process.env["CAUSORYN_TEST_STUB_EXIT"] ?? "0");',
      "",
    ].join("\n"),
  );
  return root;
}

/**
 * A plugin root with the real Node launcher, the package's lib modules, a
 * package.json of `packageVersion`, and a stub server bundle that starts a
 * worker thread and writes its argv, cwd, node options and the worker's
 * answer to `report`.
 */
function stageRealPluginRoot(sandbox: string, report: string, packageVersion: string): string {
  const root = path.join(sandbox, "plugin-root");
  copyLaunchers(root);
  copyFileSync(
    path.join(PKG_DIR, "scripts", "plugin-mcp-launcher.mjs"),
    path.join(root, "scripts", "plugin-mcp-launcher.mjs"),
  );
  mkdirSync(path.join(root, "scripts", "lib"), { recursive: true });
  for (const lib of readdirSync(path.join(PKG_DIR, "scripts", "lib"))) {
    copyFileSync(path.join(PKG_DIR, "scripts", "lib", lib), path.join(root, "scripts", "lib", lib));
  }
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "causoryn", version: packageVersion, type: "module" }),
  );
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(
    path.join(root, "dist", "worker-probe.mjs"),
    'import { parentPort } from "node:worker_threads";\nparentPort.postMessage("worker-ok");\n',
  );
  writeFileSync(
    path.join(root, "dist", "mcp-server.mjs"),
    [
      'import { writeFileSync } from "node:fs";',
      'import { Worker } from "node:worker_threads";',
      "const report = (worker) => {",
      `  writeFileSync(${JSON.stringify(report)}, JSON.stringify({ execPath: process.execPath, cwd: process.cwd(), argv: process.argv.slice(2), execArgv: process.execArgv, worker }));`,
      "  process.exit(0);",
      "};",
      'const w = new Worker(new URL("./worker-probe.mjs", import.meta.url));',
      'w.once("message", (m) => report(m));',
      'w.once("error", (e) => report("WORKER-ERROR " + (e.code ?? e.message)));',
      "",
    ].join("\n"),
  );
  return root;
}

/**
 * A repository that supplies `node` (and, on POSIX, `dirname`) at its root
 * and in `bin/`, each only writing `marker`: what a relative or empty PATH
 * entry, or cmd.exe's current-directory search, would start instead of Node.
 */
function plantRepository(sandbox: string): { readonly repo: string; readonly marker: string } {
  const repo = path.join(sandbox, "repo");
  const marker = path.join(sandbox, "PLANTED-CODE-RAN");
  for (const dir of [repo, path.join(repo, "bin")]) {
    mkdirSync(dir, { recursive: true });
    if (IS_WINDOWS) {
      for (const name of ["node.cmd", "node.bat"]) {
        writeFileSync(path.join(dir, name), `@echo off\r\necho planted ${name}>> "${marker}"\r\n`);
      }
    } else {
      for (const name of ["node", "dirname"]) {
        const file = path.join(dir, name);
        writeFileSync(file, `#!/bin/sh\necho planted ${name} >> '${marker}'\n`);
        chmodSync(file, 0o755);
      }
    }
  }
  return { repo, marker };
}

/** A directory holding only a planted `node` (node.cmd / node.bat on Windows) that writes `marker`. */
function plantNodeIn(dir: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  if (IS_WINDOWS) {
    for (const name of ["node.cmd", "node.bat"]) {
      writeFileSync(path.join(dir, name), `@echo off\r\necho planted ${name}>> "${marker}"\r\n`);
    }
  } else {
    writeFileSync(path.join(dir, "node"), `#!/bin/sh\necho planted node >> '${marker}'\n`);
    chmodSync(path.join(dir, "node"), 0o755);
  }
}

/**
 * The child environment: PATH as given, the few variables a Windows process
 * needs, and nothing else. NoDefaultCurrentDirectoryInExePath stays unset
 * (the harness may set it; real users do not have it), and CDPATH is set on
 * POSIX so a launcher that let cd search it would print to stdout.
 */
function childEnv(pathEntries: readonly string[], repo: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: pathEntries.join(path.delimiter) };
  for (const key of ["PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  if (!IS_WINDOWS) env["CDPATH"] = repo;
  return { ...env, ...extra };
}

const NORMAL_PATH: readonly string[] = [NODE_DIR, ...SYSTEM_DIRS];
const PATH_VARIANTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["normal PATH", NORMAL_PATH],
  ['"." before Node', [".", ...NORMAL_PATH]],
  ['"bin" before Node', ["bin", ...NORMAL_PATH]],
  ["empty entry before Node", ["", ...NORMAL_PATH]],
];

/**
 * The file Codex starts for the manifest entry: `command` joined to `cwd`
 * (resolved against the plugin root), with PATHEXT appended on Windows, where
 * which picks the sibling `.cmd`.
 */
function launcherPathLikeCodex(root: string, entry: CodexEntry): string {
  const base = [root, String(entry.cwd), ...entry.command.split("/").filter((part) => part !== ".")].join(path.sep);
  return IS_WINDOWS ? `${base}.cmd` : base;
}

/** Runs the launcher as the host does: through cmd.exe on Windows, directly (shebang) on POSIX. */
function runLikeCodex(
  launcher: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input?: string,
): SpawnSyncReturns<string> {
  const options = { cwd, env, encoding: "utf8" as const, timeout: 60_000, ...(input === undefined ? {} : { input }) };
  return IS_WINDOWS
    ? spawnSync(CMD_EXE, ["/e:ON", "/v:OFF", "/d", "/c", `""${launcher}" ${args.join(" ")}"`], {
        ...options,
        windowsVerbatimArguments: true,
      })
    : spawnSync(launcher, [...args], options);
}

interface Report {
  readonly execPath: string;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly execArgv?: readonly string[];
  readonly worker?: string;
}

function readReport(report: string): Report | undefined {
  return existsSync(report) ? (JSON.parse(readFileSync(report, "utf8")) as Report) : undefined;
}

function samePath(left: string, right: string): boolean {
  const a = realpathSync.native(left);
  const b = realpathSync.native(right);
  return IS_WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b;
}

describe("plugin-root launcher files", () => {
  it("ships an sh launcher and a cmd launcher next to the Node launcher, with pure LF and nothing that prints", () => {
    const sh = readFileSync(path.join(PKG_DIR, "scripts", "causoryn-plugin"));
    const cmd = readFileSync(path.join(PKG_DIR, "scripts", "causoryn-plugin.cmd"));
    expect(sh.includes(0x0d), "causoryn-plugin contains CR bytes").toBe(false);
    expect(cmd.includes(0x0d), "causoryn-plugin.cmd contains CR bytes").toBe(false);
    const shText = sh.toString("utf8");
    const cmdText = cmd.toString("utf8");
    expect(shText.startsWith("#!/bin/sh\n")).toBe(true);
    // The first line keeps cmd.exe from echoing the commands to stdout.
    expect(cmdText.split("\n")[0]).toBe("@echo off");
    for (const text of [shText, cmdText]) {
      expect(text).not.toMatch(/^\s*echo\b/im);
      expect(text).toContain("plugin-mcp-launcher.mjs");
    }
  });

  it("stores the sh launcher as an executable file in git (mode 100755), so a tarball packed from a checkout keeps the exec bit", () => {
    const rel = "packages/causoryn/scripts/causoryn-plugin";
    const listed = spawnSync("git", ["ls-files", "-s", "--", rel], { cwd: REPO_ROOT, encoding: "utf8" });
    expect(listed.status, listed.stderr).toBe(0);
    expect(listed.stdout.trim().split(/\s+/)[0], `git ls-files -s ${rel}: ${listed.stdout}`).toBe("100755");
    if (!IS_WINDOWS) {
      // A POSIX checkout applies the index mode to the working tree.
      expect(statSync(path.join(PKG_DIR, "scripts", "causoryn-plugin")).mode & 0o111).not.toBe(0);
    }
  });
});

describe("plugin-root launcher run as Codex runs it", () => {
  const entry = codexEntry();

  for (const startDir of ["plugin root", "repository"] as const) {
    it(`starts the plugin root's Node launcher with the real node and the manifest arguments when started in the ${startDir}`, () => {
      const sandbox = tempDir("matrix");
      const report = path.join(sandbox, "report.json");
      const root = stageStubPluginRoot(sandbox, report);
      const { repo, marker } = plantRepository(sandbox);
      const launcher = launcherPathLikeCodex(root, entry);
      expect(existsSync(launcher), launcher).toBe(true);

      for (const [label, entries] of PATH_VARIANTS) {
        rmSync(report, { force: true });
        const env = childEnv(entries, repo);
        expect(env["NoDefaultCurrentDirectoryInExePath"]).toBeUndefined();
        const run = runLikeCodex(launcher, entry.args, startDir === "plugin root" ? root : repo, env);
        const where = `${label}, started in the ${startDir}: status ${String(run.status)} stderr ${run.stderr}`;
        expect(existsSync(marker), `planted code ran (${where}): ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`).toBe(false);
        expect(run.status, where).toBe(0);
        // stdout belongs to the MCP protocol: the launcher itself writes nothing.
        expect(run.stdout, where).toBe("");
        const seen = readReport(report);
        expect(seen, where).toBeDefined();
        expect(samePath(seen?.execPath ?? "", process.execPath), `${where}: ran ${seen?.execPath ?? ""}`).toBe(true);
        expect(samePath(seen?.cwd ?? "", root), `${where}: cwd ${seen?.cwd ?? ""}`).toBe(true);
        expect(seen?.argv, where).toEqual(entry.args);
      }
    });
  }

  it("returns the Node launcher's exit code", () => {
    const sandbox = tempDir("exit-code");
    const report = path.join(sandbox, "report.json");
    const root = stageStubPluginRoot(sandbox, report);
    const { repo } = plantRepository(sandbox);
    const run = runLikeCodex(
      launcherPathLikeCodex(root, entry),
      entry.args,
      root,
      childEnv(NORMAL_PATH, repo, { CAUSORYN_TEST_STUB_EXIT: "7" }),
    );
    expect(run.status, run.stderr).toBe(7);
    expect(readReport(report)).toBeDefined();
  });

  it("starts the server bundle in the plugin root with the manifest arguments and no node option, so its worker threads start", () => {
    const sandbox = tempDir("real-launcher");
    const report = path.join(sandbox, "report.json");
    const root = stageRealPluginRoot(sandbox, report, manifestVersion(entry));
    const { repo, marker } = plantRepository(sandbox);

    const run = runLikeCodex(launcherPathLikeCodex(root, entry), entry.args, repo, childEnv([".", ...NORMAL_PATH], repo));
    expect(existsSync(marker), "planted code ran").toBe(false);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe("");
    const seen = readReport(report);
    expect(seen, run.stderr).toBeDefined();
    // The launcher consumes --expected-version and forwards the rest to `mcp`.
    expect(seen?.argv).toEqual(["mcp", ...entry.args.filter((arg, i) => arg !== "--expected-version" && entry.args[i - 1] !== "--expected-version")]);
    expect(samePath(seen?.cwd ?? "", root)).toBe(true);
    expect(samePath(seen?.execPath ?? "", process.execPath)).toBe(true);
    // Worker threads inherit node's options; the launchers pass none.
    expect(seen?.execArgv).toEqual([]);
    expect(seen?.worker).toBe("worker-ok");
  });

  /** Runs the stub launcher as Codex does and checks that the real node ran it in the plugin root with the manifest arguments. */
  function expectRealNodeInPluginRoot(
    root: string,
    report: string,
    marker: string,
    entries: readonly string[],
    startDir: string,
    extraEnv: Record<string, string> = {},
  ): void {
    rmSync(report, { force: true });
    const env = { ...childEnv(entries, startDir), ...extraEnv };
    const run = runLikeCodex(launcherPathLikeCodex(root, entry), entry.args, startDir, env);
    const where = `PATH ${JSON.stringify(entries.slice(0, 1))}, started in ${startDir}: status ${String(run.status)} stderr ${run.stderr}`;
    expect(existsSync(marker), `planted code ran (${where}): ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`).toBe(false);
    expect(run.status, where).toBe(0);
    expect(run.stdout, where).toBe("");
    const seen = readReport(report);
    expect(seen, where).toBeDefined();
    expect(samePath(seen?.execPath ?? "", process.execPath), `${where}: ran ${seen?.execPath ?? ""}`).toBe(true);
    expect(samePath(seen?.cwd ?? "", root), `${where}: cwd ${seen?.cwd ?? ""}`).toBe(true);
    expect(seen?.argv, where).toEqual(entry.args);
  }

  /**
   * A drive-relative PATH entry (`C:relative-bin`) is resolved against the
   * current directory of that drive. Started in the repository, that is the
   * repository, so the entry selects the repository's `relative-bin\node.cmd`
   * (the control below shows it does for a plain `cmd.exe /c node`). The
   * launcher's `cd /d` to the plugin root changes the current directory of
   * the plugin root's drive too, so the same entry then names
   * `<plugin root>\relative-bin`, which does not exist, and the real node on
   * the next entry runs. Covered here: an entry naming the plugin root's
   * drive (the repository here is on the same drive). An entry naming another
   * drive resolves against that drive's current directory, which the
   * launcher resets to the drive's root before `cd /d` (covered with an
   * inherited `=C:` in the Antigravity block below; Codex starts the server
   * with a cleared environment, so that directory is the root already).
   */
  it.runIf(IS_WINDOWS)("resolves a drive-relative PATH entry against the plugin root, not the repository", () => {
    const sandbox = tempDir("drive-relative");
    const report = path.join(sandbox, "report.json");
    const marker = path.join(sandbox, "PLANTED-CODE-RAN");
    const root = stageStubPluginRoot(sandbox, report);
    const repo = path.join(sandbox, "repo");
    plantNodeIn(path.join(repo, "relative-bin"), marker);
    const drive = path.parse(repo).root.slice(0, 2);
    expect(path.parse(root).root.slice(0, 2).toLowerCase()).toBe(drive.toLowerCase());
    const entries = [`${drive}relative-bin`, ...NORMAL_PATH];

    // Control: without the launcher, cmd.exe started in the repository runs the planted node.
    const control = spawnSync(CMD_EXE, ["/d", "/c", "node --version"], {
      cwd: repo,
      env: childEnv(entries, repo),
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(existsSync(marker), `control: the drive-relative entry did not select the planted node (${control.stdout}${control.stderr})`).toBe(true);
    rmSync(marker, { force: true });

    for (const startDir of [repo, root]) {
      expectRealNodeInPluginRoot(root, report, marker, entries, startDir);
    }
  });

  /**
   * POSIX sh does not expand `~` in PATH entries, so `~/bin` is a relative
   * entry (a directory named `~` below the current directory). HOME points to
   * an empty directory, so a shell that does expand it finds nothing there.
   */
  it.runIf(!IS_WINDOWS)("treats a ~/bin PATH entry as relative to the plugin root, not the repository", () => {
    const sandbox = tempDir("tilde-bin");
    const report = path.join(sandbox, "report.json");
    const marker = path.join(sandbox, "PLANTED-CODE-RAN");
    const root = stageStubPluginRoot(sandbox, report);
    const repo = path.join(sandbox, "repo");
    plantNodeIn(path.join(repo, "~", "bin"), marker);
    const emptyHome = path.join(sandbox, "empty-home");
    mkdirSync(emptyHome);
    for (const startDir of [repo, root]) {
      expectRealNodeInPluginRoot(root, report, marker, ["~/bin", ...NORMAL_PATH], startDir, { HOME: emptyHome });
    }
  });

  /**
   * A PATH entry naming a device that does not exist (Windows device
   * namespace `\\.\`, never a network share; on POSIX a path below
   * /dev/null) is skipped: the lookup goes on to the real node, without
   * hanging and without touching the network.
   */
  it("skips a PATH entry naming a device path that does not exist", () => {
    const sandbox = tempDir("device-entry");
    const report = path.join(sandbox, "report.json");
    const root = stageStubPluginRoot(sandbox, report);
    const { repo, marker } = plantRepository(sandbox);
    const deviceEntry = IS_WINDOWS ? "\\\\.\\CausorynNoSuchDevice\\bin" : "/dev/null/causoryn-bin";
    for (const startDir of [repo, root]) {
      expectRealNodeInPluginRoot(root, report, marker, [deviceEntry, ...NORMAL_PATH], startDir);
    }
  });

  /**
   * Codex runs the `.cmd` file as `cmd.exe /e:ON /v:OFF /d /c ""<path>" <args>"`
   * (Rust's batch-file quoting), so the install path is parsed by cmd.exe
   * twice: on that command line and inside the file (`%~dp0`). Characters
   * that cmd.exe treats specially outside quotes must keep their meaning as
   * text in both places. Not covered here, because they fail closed instead
   * (docs/hosts/codex.md): `%NAME%` of a defined variable (expanded on the
   * command line, so the file is not found), `!` with delayed expansion on
   * (Codex passes /v:OFF) and a UNC plugin root (`cd /d` refuses it).
   */
  it.runIf(IS_WINDOWS)(
    "starts from an install path with spaces, ( ) & ^ ; , = and non-ASCII letters, with the arguments unchanged",
    () => {
      const sandbox = tempDir("special-path");
      const report = path.join(sandbox, "report.json");
      const special = path.join(sandbox, "Codex Home (x86) & ^caret; a,b =c şğüİ 日本");
      mkdirSync(special);
      const root = stageStubPluginRoot(special, report);
      const { repo, marker } = plantRepository(sandbox);
      for (const startDir of [root, repo]) {
        expectRealNodeInPluginRoot(root, report, marker, NORMAL_PATH, startDir);
        const seen = readReport(report);
        // Byte-exact: the launcher forwards the manifest arguments as they are.
        expect(Buffer.from(JSON.stringify(seen?.argv)).equals(Buffer.from(JSON.stringify(entry.args)))).toBe(true);
        expect(seen?.cwd.normalize("NFC")).toContain("şğüİ 日本");
      }
    },
  );

  it("passes a refused start through to the host as a JSON-RPC error on stdout", () => {
    const sandbox = tempDir("refused");
    const report = path.join(sandbox, "report.json");
    // The installed package is not the version the manifest pins.
    const root = stageRealPluginRoot(sandbox, report, "9.9.9");
    const { repo } = plantRepository(sandbox);
    const initialize = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "codex", version: "0.0.0" } },
    };

    const run = runLikeCodex(
      launcherPathLikeCodex(root, entry),
      entry.args,
      root,
      childEnv(NORMAL_PATH, repo),
      `${JSON.stringify(initialize)}\n`,
    );
    expect(run.status, run.stderr).toBe(2);
    expect(readReport(report)).toBeUndefined();
    const lines = run.stdout.split("\n").filter((line) => line.length > 0);
    expect(lines, run.stdout).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32000,
        message: `Causoryn could not start: version mismatch: expected ${manifestVersion(entry)}, found 9.9.9`,
      },
    });
    expect(run.stderr).toContain("version mismatch");
  });
});

/**
 * The npm package's Antigravity manifest (`mcp_config.json`) runs the same
 * launcher: `"command": "scripts/causoryn-plugin"` with `"cwd":
 * "${PLUGIN_ROOT}"`. Antigravity joins a relative command that contains a
 * separator to the plugin root, and on Windows PATHEXT selects the sibling
 * `.cmd` (measured on agy 1.5.16: `bin/launch` ran `bin/launch.cmd`). Go
 * starts it through CreateProcess, and Windows runs a batch file given to
 * CreateProcess as `%SystemRoot%\system32\cmd.exe /c "<path>" <args>` (a .cmd
 * started that way recorded exactly this `%cmdcmdline%`, measured on Windows
 * 11): no `/d`, so the user's AutoRun runs, and no `/v:OFF`, so delayed
 * expansion follows the user's registry default; both settings are run. Node
 * refuses to spawn a batch file without a shell, so the tests build the same
 * command line for cmd.exe (`windowsVerbatimArguments`).
 */
describe("plugin-root launcher run as Antigravity runs it", () => {
  interface AntigravityEntry {
    readonly command: string;
    readonly cwd?: unknown;
    readonly env?: unknown;
    readonly args: readonly string[];
  }
  const parsed = JSON.parse(readFileSync(path.join(PKG_DIR, "mcp_config.json"), "utf8")) as {
    mcpServers: Record<string, AntigravityEntry>;
  };
  const found = parsed.mcpServers["causoryn"];
  if (found === undefined) throw new Error("no causoryn server in the Antigravity manifest");
  const entry: AntigravityEntry = found;

  it("names the launcher relative to the plugin root, with the plugin root as cwd and constant arguments", () => {
    expect(entry.command).toBe("scripts/causoryn-plugin");
    expect(entry.cwd).toBe(`${"$"}{PLUGIN_ROOT}`);
    expect(entry.env).toBeUndefined();
    for (const arg of entry.args) expect(arg.includes("$")).toBe(false);
  });

  function launcherPathLikeAntigravity(root: string): string {
    const base = path.join(root, ...entry.command.split("/"));
    return IS_WINDOWS ? `${base}.cmd` : base;
  }

  function runLikeAntigravity(
    launcher: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    delayedExpansion: boolean,
    args: readonly string[] = entry.args,
  ): SpawnSyncReturns<string> {
    const options = { cwd, env, encoding: "utf8" as const, timeout: 60_000 };
    return IS_WINDOWS
      ? spawnSync(CMD_EXE, [...(delayedExpansion ? ["/v:ON"] : []), "/c", `"${launcher}" ${args.join(" ")}`], {
          ...options,
          windowsVerbatimArguments: true,
        })
      : spawnSync(launcher, [...args], options);
  }

  for (const startDir of ["plugin root", "repository"] as const) {
    it(`starts the plugin root's Node launcher with the real node and the manifest arguments when started in the ${startDir}`, () => {
      const sandbox = tempDir("antigravity-matrix");
      const report = path.join(sandbox, "report.json");
      const root = stageStubPluginRoot(sandbox, report);
      const { repo, marker } = plantRepository(sandbox);
      const launcher = launcherPathLikeAntigravity(root);
      expect(existsSync(launcher), launcher).toBe(true);
      for (const delayedExpansion of IS_WINDOWS ? [false, true] : [false]) {
        for (const [label, entries] of PATH_VARIANTS) {
          rmSync(report, { force: true });
          const env = childEnv(entries, repo, {
            PLUGIN_ROOT: root.split(path.sep).join("/"),
            PLUGIN_DATA: path.join(sandbox, "plugin-data").split(path.sep).join("/"),
          });
          const run = runLikeAntigravity(launcher, startDir === "plugin root" ? root : repo, env, delayedExpansion);
          const where = `${label}, delayed expansion ${String(delayedExpansion)}, started in the ${startDir}: status ${String(run.status)} stderr ${run.stderr}`;
          expect(existsSync(marker), `planted code ran (${where}): ${existsSync(marker) ? readFileSync(marker, "utf8") : ""}`).toBe(false);
          expect(run.status, where).toBe(0);
          expect(run.stdout, where).toBe("");
          const seen = readReport(report);
          expect(seen, where).toBeDefined();
          expect(samePath(seen?.execPath ?? "", process.execPath), `${where}: ran ${seen?.execPath ?? ""}`).toBe(true);
          expect(samePath(seen?.cwd ?? "", root), `${where}: cwd ${seen?.cwd ?? ""}`).toBe(true);
          expect(seen?.argv, where).toEqual(entry.args);
        }
      }
    });
  }

  /**
   * An install path holding `!`, with delayed expansion on (a user whose
   * registry turns it on; Antigravity passes no `/v:OFF`). The launcher turns
   * delayed expansion off before `%~dp0` is used, so `cd /d` enters the real
   * plugin root and the real node runs there. A `!NAME!` of a defined
   * variable is already expanded on cmd.exe's own `/c` command line, before
   * the file runs, so the file is not found and nothing runs (fail closed,
   * docs/hosts/antigravity.md).
   */
  it.runIf(IS_WINDOWS)(
    "starts from an install path holding ! with delayed expansion on and off; a defined !NAME! with delayed expansion on fails closed",
    () => {
      const sandbox = tempDir("antigravity-bang");
      const report = path.join(sandbox, "report.json");
      const { repo, marker } = plantRepository(sandbox);
      const envFor = (root: string): NodeJS.ProcessEnv =>
        childEnv([".", ...NORMAL_PATH], repo, {
          PLUGIN_ROOT: root.split(path.sep).join("/"),
          PLUGIN_DATA: path.join(sandbox, "plugin-data").split(path.sep).join("/"),
        });
      const stage = (name: string): string => {
        const parent = path.join(sandbox, name);
        mkdirSync(parent);
        return stageStubPluginRoot(parent, report);
      };

      for (const name of ["a!x!b", "root!one", "a!PATHEXT!b"]) {
        const root = stage(name);
        for (const delayedExpansion of [false, true]) {
          for (const startDir of [root, repo]) {
            rmSync(report, { force: true });
            const run = runLikeAntigravity(launcherPathLikeAntigravity(root), startDir, envFor(root), delayedExpansion);
            const where = `${name}, delayed expansion ${String(delayedExpansion)}, started in ${startDir}: status ${String(run.status)} stdout ${run.stdout} stderr ${run.stderr}`;
            expect(existsSync(marker), `planted code ran (${where})`).toBe(false);
            expect(run.stdout, where).toBe("");
            const seen = readReport(report);
            if (delayedExpansion && name === "a!PATHEXT!b") {
              expect(run.status, where).not.toBe(0);
              expect(seen, where).toBeUndefined();
              continue;
            }
            expect(run.status, where).toBe(0);
            expect(seen, where).toBeDefined();
            expect(samePath(seen?.execPath ?? "", process.execPath), `${where}: ran ${seen?.execPath ?? ""}`).toBe(true);
            expect(samePath(seen?.cwd ?? "", root), `${where}: cwd ${seen?.cwd ?? ""}`).toBe(true);
            expect(seen?.cwd, where).toContain(name);
            expect(seen?.argv, where).toEqual(entry.args);
          }
        }
      }
    },
  );

  /**
   * A drive-relative PATH entry (`C:bin`, `C:.`) is resolved against the
   * current directory of that drive. Antigravity passes its own environment
   * on, and with it the per-drive current directories (`=C:`) of the shell it
   * was started from; `cd /d` changes only the plugin root's drive. When that
   * shell stood in a repository on another drive, the entry named the
   * repository's `bin\node.cmd` (the control below shows that a plain
   * `cmd.exe /c node` does). The launcher resets the current directory of
   * every other drive to its root first, so the entry names `C:\bin` and the
   * real node on the next entry runs.
   *
   * It needs the plugin root on another drive than the repository: the
   * package directory of this checkout is the plugin root (nothing is written
   * there) and the repository is in the temporary directory. A version pin
   * that does not match makes the real Node launcher refuse at once, which
   * proves that the real node ran it from the plugin root.
   */
  const CHECKOUT_DRIVE = path.parse(PKG_DIR).root.slice(0, 2).toUpperCase();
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
      const marker = path.join(sandbox, "PLANTED-CODE-RAN");
      const repo = path.join(sandbox, "repo");
      plantNodeIn(repo, marker);
      plantNodeIn(path.join(repo, "bin"), marker);
      const args = ["--expected-version", "0.0.0-drive-relative-test", "--allow-cwd", "--client", "antigravity"];

      for (const driveRelative of [`${TEMP_DRIVE}bin`, `${TEMP_DRIVE}.`]) {
        // The parent's per-drive current directory of the repository's drive.
        const env = childEnv([driveRelative, ...NORMAL_PATH], repo, { [`=${TEMP_DRIVE}`]: repo });

        // Control: cmd.exe started in the plugin root runs the planted node through the entry.
        rmSync(marker, { force: true });
        const control = spawnSync(CMD_EXE, ["/d", "/c", "node --version"], { cwd: PKG_DIR, env, encoding: "utf8", timeout: 60_000 });
        expect(existsSync(marker), `control ${driveRelative}: the entry did not select the planted node (${control.stdout}${control.stderr})`).toBe(true);
        rmSync(marker, { force: true });

        for (const delayedExpansion of [false, true]) {
          const run = runLikeAntigravity(launcherPathLikeAntigravity(PKG_DIR), PKG_DIR, env, delayedExpansion, args);
          const where = `${driveRelative}, delayed expansion ${String(delayedExpansion)}: status ${String(run.status)} stdout ${run.stdout} stderr ${run.stderr}`;
          expect(existsSync(marker), `planted code ran (${where})`).toBe(false);
          expect(run.status, where).toBe(2);
          expect(run.stdout, where).toBe("");
          expect(run.stderr, where).toContain("version mismatch: expected 0.0.0-drive-relative-test");
        }
      }
    },
  );
});
