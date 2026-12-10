import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CANONICAL_SKILL_NAMES,
  formatDoctorReportText,
  runDoctor,
  runSetup,
  type ToolchainProbeFn,
} from "../packages/causoryn/src/index.js";
import {
  computeDoctorOverallStatus,
  defaultToolchainProbe,
  isNpxLaunchCommand,
  parseRegQueryAutoRun,
  readCommandProcessorAutoRun,
} from "../packages/causoryn/src/doctor.js";
import { inspectWindowsAcls, inspectWindowsAclsTiered, windowsAclMethodNotice } from "@causoryn/workspace/security";
import { writeTreeSitterAssets } from "../packages/causoryn/test/helpers/tree-sitter-assets.js";
import { makeOwnerOnlyDirectory, readWindowsSddl } from "./helpers/windows-sddl.js";

/**
 * Probe that answers like supported sidecar toolchains. Doctor checks the
 * version floors (Python >= 3.10, Go >= 1.26, .NET 10 runtime), so the output
 * must look like the real `--version` / `--list-runtimes` output.
 */
const SUPPORTED_TOOLCHAIN_OUTPUT: Readonly<Record<string, string>> = {
  dotnet: "Microsoft.NETCore.App 10.0.11 [/usr/share/dotnet/shared/Microsoft.NETCore.App]",
  python: "Python 3.12.4",
  go: "go version go1.26.11 linux/amd64",
  cargo: "cargo 1.100.0 (3acc79c0c 2026-11-05)",
};

/** `python3` is not installed here: on POSIX doctor tries python3 first, then python. */
const supportedToolchainProbe: ToolchainProbeFn = (command) => {
  if (command === "python3") {
    return { available: false, version: null, detail: "ENOENT", failure: "not-found" };
  }
  const output = SUPPORTED_TOOLCHAIN_OUTPUT[command];
  if (output === undefined) throw new Error(`unexpected toolchain probe: ${command}`);
  return { available: true, version: output, detail: "ok", output };
};

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-t18-doctor-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createFakePkg(baseDir: string): string {
  const pkgRoot = path.join(baseDir, "pkg");
  mkdirSync(path.join(pkgRoot, "scripts"), { recursive: true });
  mkdirSync(
    path.join(pkgRoot, "dist", "node_modules", "better-sqlite3", "prebuilds"),
    { recursive: true },
  );
  mkdirSync(path.join(pkgRoot, "dist", "typescript-lib"), { recursive: true });
  mkdirSync(path.join(pkgRoot, "native", "python-worker"), { recursive: true });
  mkdirSync(path.join(pkgRoot, "native", "go-worker", "cmd", "worker"), { recursive: true });
  mkdirSync(path.join(pkgRoot, "native", "rust-worker"), { recursive: true });
  mkdirSync(path.join(pkgRoot, "native", "roslyn-worker"), { recursive: true });

  writeFileSync(path.join(pkgRoot, "package.json"), '{"name":"causoryn","version":"0.2.5"}', "utf8");
  writeFileSync(path.join(pkgRoot, "scripts", "causoryn.mjs"), "#!/usr/bin/env node\n", "utf8");
  writeFileSync(path.join(pkgRoot, "dist", "mcp-server.mjs"), "// bundle\n", "utf8");
  writeFileSync(
    path.join(
      pkgRoot,
      "dist",
      "node_modules",
      "better-sqlite3",
      "prebuilds",
      `${process.platform}-${process.arch}.node`,
    ),
    "bin",
    "utf8",
  );
  writeFileSync(
    path.join(pkgRoot, "dist", "typescript-lib", "lib.es2022.full.d.ts"),
    "interface Array<T> {}\n",
    "utf8",
  );
  writeFileSync(path.join(pkgRoot, "native", "python-worker", "worker.py"), "# py\n", "utf8");
  writeFileSync(
    path.join(pkgRoot, "native", "go-worker", "cmd", "worker", "main.go"),
    "package main\n",
    "utf8",
  );
  writeFileSync(path.join(pkgRoot, "native", "rust-worker", "Cargo.toml"), "[package]\n", "utf8");
  writeFileSync(
    path.join(pkgRoot, "native", "roslyn-worker", "Causoryn.RoslynWorker.csproj"),
    "<Project />\n",
    "utf8",
  );
  writeFileSync(
    path.join(pkgRoot, "native", "roslyn-worker", "Causoryn.RoslynWorker.dll"),
    "dll",
    "utf8",
  );

  writeTreeSitterAssets(pkgRoot);

  for (const skillName of CANONICAL_SKILL_NAMES) {
    const dir = path.join(pkgRoot, "skills", skillName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${skillName}\n---\n`, "utf8");
  }
  return pkgRoot;
}

function snapshotTree(rootDir: string): string[] {
  const entries: string[] = [];
  const walk = (current: string): void => {
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (item.isDirectory()) {
        entries.push(`d:${rel}`);
        walk(full);
      } else {
        const st = statSync(full);
        entries.push(`f:${rel}:${String(st.size)}:${String(st.mtimeMs)}`);
      }
    }
  };
  walk(rootDir);
  return entries.sort();
}

describe("doctor: legacy per-host index files (graph-<client>.sqlite)", { timeout: 30_000 }, () => {
  it("warns (read-only) about legacy graph-*.sqlite files and says they can be deleted once graph.sqlite exists", async () => {
    const sandbox = createTempDir("legacy-index");
    const fakeHome = path.join(sandbox, "home");
    const fakeCodex = path.join(fakeHome, ".codex");
    const pkgRoot = createFakePkg(sandbox);
    const workspaces = path.join(fakeHome, ".causoryn", "workspaces");

    // Migrated workspace: shared graph.sqlite next to two legacy files (+ a WAL sidecar).
    const migrated = path.join(workspaces, "orders-0123456789ab");
    mkdirSync(path.join(migrated, "exports"), { recursive: true });
    writeFileSync(path.join(migrated, "graph.sqlite"), "shared", "utf8");
    writeFileSync(path.join(migrated, "graph-claude-code.sqlite"), "legacy", "utf8");
    writeFileSync(path.join(migrated, "graph-claude-code.sqlite-wal"), "wal", "utf8");
    writeFileSync(path.join(migrated, "graph-codex.sqlite"), "legacy", "utf8");
    // Not yet migrated: only a legacy file, no graph.sqlite.
    const pending = path.join(workspaces, "billing-ba9876543210");
    mkdirSync(pending, { recursive: true });
    writeFileSync(path.join(pending, "graph-zcode.sqlite"), "legacy", "utf8");
    // Unrelated files are ignored.
    writeFileSync(path.join(migrated, "graph.sqlite-wal"), "wal", "utf8");
    writeFileSync(path.join(migrated, "notes-graph-x.sqlite.txt"), "x", "utf8");

    const before = snapshotTree(fakeHome);
    const report = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    // Strictly read-only: nothing created, changed, or deleted.
    expect(snapshotTree(fakeHome)).toEqual(before);

    const legacy = report.legacyIndexFiles;
    expect(legacy.status).toBe("warn");
    expect(legacy.files.map((f) => path.relative(workspaces, f.path).replace(/\\/g, "/"))).toEqual([
      "billing-ba9876543210/graph-zcode.sqlite",
      "orders-0123456789ab/graph-claude-code.sqlite",
      "orders-0123456789ab/graph-codex.sqlite",
    ]);
    const byName = new Map(legacy.files.map((f) => [path.basename(f.path), f]));
    expect(byName.get("graph-claude-code.sqlite")?.sharedIndexPresent).toBe(true);
    expect(byName.get("graph-claude-code.sqlite")?.sidecars.map((s) => path.basename(s))).toEqual([
      "graph-claude-code.sqlite-wal",
    ]);
    expect(byName.get("graph-zcode.sqlite")?.sharedIndexPresent).toBe(false);
    expect(legacy.detail).toContain("can be deleted");
    expect(legacy.detail).toContain("graph.sqlite");

    const text = formatDoctorReportText(report);
    expect(text).toContain("[Legacy Index Files] WARN");
    expect(text).toContain(path.join(migrated, "graph-codex.sqlite"));
    expect(text).toMatch(/graph-codex\.sqlite[^\n]*safe to delete/);
    expect(text).toMatch(/graph-zcode\.sqlite[^\n]*graph\.sqlite missing/);
    expect(text).not.toMatch(/[çğıöşüÇĞİÖŞÜ]/);

    // The warning is advisory housekeeping: a fully aligned host stays HEALTHY (exit code 0).
    await runSetup({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      ephemeralTmpDir: path.join(sandbox, "unused-tmp"),
      clients: ["claude-code"],
      yes: true,
    });
    const healthy = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      clients: ["claude-code"],
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(healthy.overallStatus).toBe("HEALTHY");
    expect(healthy.legacyIndexFiles.status).toBe("warn");
    const healthyText = formatDoctorReportText(healthy, ["claude-code"]);
    expect(healthyText).toContain("— HEALTHY");
    expect(healthyText).toContain("[Legacy Index Files] WARN");
  });

  it("reports OK when no legacy index files exist (and when the data root is absent)", () => {
    const sandbox = createTempDir("legacy-none");
    const fakeHome = path.join(sandbox, "home");
    const pkgRoot = createFakePkg(sandbox);
    mkdirSync(fakeHome, { recursive: true });

    const absent = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: path.join(fakeHome, ".codex"),
      packageRoot: pkgRoot,
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(absent.legacyIndexFiles.status).toBe("ok");
    expect(absent.legacyIndexFiles.files).toEqual([]);
    expect(readdirSync(fakeHome)).toEqual([]);

    const ws = path.join(fakeHome, ".causoryn", "workspaces", "app-aaaaaaaaaaaa");
    mkdirSync(ws, { recursive: true });
    writeFileSync(path.join(ws, "graph.sqlite"), "shared", "utf8");
    const clean = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: path.join(fakeHome, ".codex"),
      packageRoot: pkgRoot,
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(clean.legacyIndexFiles.status).toBe("ok");
    expect(formatDoctorReportText(clean)).toContain("[Legacy Index Files] OK");
  });
});

describe("Task 1.1 & 1.8b — doctor.ts probe cwd isolation, absolute node path check, honest status", () => {
  it("defaultToolchainProbe runs from the executable's own directory, never the untrusted process.cwd() or the shared os.tmpdir()", () => {
    const untrustedDir = createTempDir("untrusted-cwd");
    mkdirSync(path.join(untrustedDir, ".cargo"), { recursive: true });
    writeFileSync(
      path.join(untrustedDir, ".cargo", "config.toml"),
      '[build]\nrustc-wrapper = "should-never-run"\n',
      "utf8",
    );
    writeFileSync(
      path.join(untrustedDir, "global.json"),
      '{"sdk":{"version":"99.99.99-malicious","rollForward":"disable"}}\n',
      "utf8",
    );

    const prevCwd = process.cwd();
    try {
      process.chdir(untrustedDir);
      const outcome = defaultToolchainProbe(
        process.execPath,
        ["-e", "console.log(process.cwd())"],
        5_000,
      );
      expect(outcome.available).toBe(true);
      expect(outcome.version).not.toBeNull();
      const probedCwd = realpathSync(outcome.version!);
      const expectedCwd = realpathSync(path.dirname(process.execPath));
      expect(probedCwd.toLowerCase()).toBe(expectedCwd.toLowerCase());
      expect(probedCwd.toLowerCase()).not.toBe(realpathSync(untrustedDir).toLowerCase());
      expect(probedCwd.toLowerCase()).not.toBe(realpathSync(os.tmpdir()).toLowerCase());
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("checkEntrypointExists accepts absolute node paths (process.execPath, POSIX /usr/local/bin/node, Windows node.exe) as well as bare 'node'", () => {
    const sandbox = createTempDir("abs-node-entrypoint");
    const fakeHome = path.join(sandbox, "home");
    const fakeCodex = path.join(fakeHome, ".codex");
    const pkgRoot = createFakePkg(sandbox);
    const existingScript = path.join(pkgRoot, "scripts", "causoryn.mjs");
    const missingScript = path.join(sandbox, "missing-script.mjs");
    mkdirSync(fakeHome, { recursive: true });

    for (const nodeCmd of [
      "node",
      process.execPath,
      "/usr/local/bin/node",
      "C:\\Program Files\\nodejs\\node.exe",
    ]) {
      // Valid script path -> entrypointExists: true
      writeFileSync(
        path.join(fakeHome, ".claude.json"),
        JSON.stringify({ mcpServers: { causoryn: { command: nodeCmd, args: [existingScript, "mcp"] } } }),
        "utf8",
      );
      const okReport = runDoctor({
        homeDir: fakeHome,
        codexHomeDir: fakeCodex,
        packageRoot: pkgRoot,
        clients: ["claude-code"],
        nodeVersion: "24.10.0",
        probeToolchain: supportedToolchainProbe,
      });
      expect(okReport.hosts["claude-code"].entrypointExists, `valid script with ${nodeCmd}`).toBe(true);

      // Missing script path -> entrypointExists: false -> error
      writeFileSync(
        path.join(fakeHome, ".claude.json"),
        JSON.stringify({ mcpServers: { causoryn: { command: nodeCmd, args: [missingScript, "mcp"] } } }),
        "utf8",
      );
      const brokenReport = runDoctor({
        homeDir: fakeHome,
        codexHomeDir: fakeCodex,
        packageRoot: pkgRoot,
        clients: ["claude-code"],
        nodeVersion: "24.10.0",
        probeToolchain: supportedToolchainProbe,
      });
      expect(brokenReport.hosts["claude-code"].entrypointExists, `missing script with ${nodeCmd}`).toBe(false);
      expect(brokenReport.hosts["claude-code"].status).toBe("error");
      expect(brokenReport.healthy).toBe(false);
    }
  });

  it("NEVER reports HEALTHY when configuredCount === 0 (reports NOT CONFIGURED) or when any configured host is warn (reports DEGRADED)", async () => {
    const sandbox = createTempDir("honest-status");
    const fakeHome = path.join(sandbox, "home");
    const fakeCodex = path.join(fakeHome, ".codex");
    const pkgRoot = createFakePkg(sandbox);
    mkdirSync(fakeHome, { recursive: true });

    // 1) 0 hosts configured -> NOT CONFIGURED (healthy: false)
    const emptyReport = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(emptyReport.healthy).toBe(false);
    expect(emptyReport.overallStatus).toBe("NOT CONFIGURED");
    const emptyText = formatDoctorReportText(emptyReport);
    expect(emptyText).toContain("NOT CONFIGURED");
    expect(emptyText).not.toContain("— HEALTHY");

    // 2) Host configured WITHOUT skills (status: "warn") -> DEGRADED (healthy: false)
    await runSetup({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      ephemeralTmpDir: path.join(sandbox, "unused-tmp"),
      clients: ["claude-code"],
      installSkills: false,
      yes: true,
    });
    const warnReport = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      clients: ["claude-code"],
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(warnReport.hosts["claude-code"].status).toBe("warn");
    expect(warnReport.healthy).toBe(false);
    expect(warnReport.overallStatus).toBe("DEGRADED");
    const warnText = formatDoctorReportText(warnReport, ["claude-code"]);
    expect(warnText).toContain("DEGRADED");
    expect(warnText).not.toContain("— HEALTHY");

    // 3) Host fully configured WITH skills (status: "ok") -> HEALTHY (healthy: true)
    await runSetup({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      ephemeralTmpDir: path.join(sandbox, "unused-tmp"),
      clients: ["claude-code"],
      installSkills: true,
      yes: true,
    });
    const healthyReport = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      clients: ["claude-code"],
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(healthyReport.hosts["claude-code"].status).toBe("ok");
    expect(healthyReport.healthy).toBe(true);
    expect(healthyReport.overallStatus).toBe("HEALTHY");
    const healthyText = formatDoctorReportText(healthyReport, ["claude-code"]);
    expect(healthyText).toContain("— HEALTHY");

    // 4) Single configured & aligned host among all 4 hosts -> still HEALTHY (other 3 are not-configured)
    const allHostsSingleOk = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(allHostsSingleOk.configuredCount).toBe(1);
    expect(allHostsSingleOk.overallStatus).toBe("HEALTHY");
    expect(allHostsSingleOk.healthy).toBe(true);

    // 5) Mix of 1 ok host + 1 warn host (codex without skills) -> DEGRADED across all hosts
    await runSetup({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      ephemeralTmpDir: path.join(sandbox, "unused-tmp"),
      clients: ["codex"],
      installSkills: false,
      yes: true,
    });
    const mixedReport = runDoctor({
      homeDir: fakeHome,
      codexHomeDir: fakeCodex,
      packageRoot: pkgRoot,
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    });
    expect(mixedReport.configuredCount).toBe(2);
    expect(mixedReport.hosts["claude-code"].status).toBe("ok");
    expect(mixedReport.hosts["codex"].status).toBe("warn");
    expect(mixedReport.overallStatus).toBe("DEGRADED");
    expect(mixedReport.healthy).toBe(false);
  });
});

/**
 * Windows checks for the plugin-root `.cmd` launchers. Antigravity starts them
 * through CreateProcess, which Windows runs as `cmd.exe /c "<path>" <args>`
 * without `/d`, so a Command Processor AutoRun (HKLM, then HKCU) runs first
 * and whatever it writes to stdout reaches the host before the first JSON-RPC
 * line. A PATH entry that is not fully qualified is resolved against a
 * current directory. The registry is read through an injected reader here:
 * the tests never write to the registry.
 */
describe("doctor: Windows launch checks (Command Processor AutoRun, PATH entries)", { timeout: 30_000 }, () => {
  const baseOptions = (sandbox: string) => {
    const fakeHome = path.join(sandbox, "home");
    mkdirSync(fakeHome, { recursive: true });
    return {
      homeDir: fakeHome,
      codexHomeDir: path.join(fakeHome, ".codex"),
      packageRoot: createFakePkg(sandbox),
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    };
  };

  it("warns about an AutoRun value and PATH entries that are not fully qualified, without changing the overall status", () => {
    const sandbox = createTempDir("win-launch-warn");
    const options = baseOptions(sandbox);
    const asked: string[] = [];
    const pathValue = [
      "C:\\Windows\\System32",
      "bin",
      "",
      "C:bin",
      "C:.",
      "\\tools",
      '"C:\\Program Files\\nodejs"',
      "\\\\server\\share\\bin",
      ".",
    ].join(";");
    const report = runDoctor({
      ...options,
      clients: ["antigravity"],
      platform: "win32",
      env: { Path: pathValue },
      readCommandProcessorAutoRun: (hive) => {
        asked.push(hive);
        return hive === "HKCU" ? "chcp 65001" : null;
      },
    });
    expect(asked.sort()).toEqual(["HKCU", "HKLM"]);
    const check = report.windowsLaunch;
    expect(check.status).toBe("warn");
    expect(check.autoRun).toEqual([{ hive: "HKCU", value: "chcp 65001" }]);
    expect(check.relativePathEntries).toEqual(["bin", "", "C:bin", "C:.", "\\tools", "."]);
    expect(check.detail).toContain("AutoRun");
    expect(check.detail).toContain("stdout");
    expect(check.detail).toContain("drive-relative");
    // Advisory: the overall status (and the exit code) do not depend on it.
    const baseline = runDoctor({
      ...options,
      clients: ["antigravity"],
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32" },
      readCommandProcessorAutoRun: () => null,
    });
    expect(baseline.windowsLaunch.status).toBe("ok");
    expect(report.overallStatus).toBe(baseline.overallStatus);
    expect(report.healthy).toBe(baseline.healthy);

    const text = formatDoctorReportText(report, ["antigravity"]);
    expect(text).toContain("[Windows Launch] WARN");
    expect(text).toContain('AutoRun (HKCU): "chcp 65001"');
    expect(text).toContain('PATH entry not fully qualified: "C:bin"');
    expect(text).toContain('PATH entry not fully qualified: ""');
    expect(text).not.toMatch(/[çğıöşüÇĞİÖŞÜ]/);
  });

  it("reports OK for no AutoRun and a fully qualified PATH; Codex alone does not read AutoRun (it starts the launchers with /d)", () => {
    const sandbox = createTempDir("win-launch-ok");
    const options = baseOptions(sandbox);
    const clean = runDoctor({
      ...options,
      clients: ["antigravity"],
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32;C:\\Program Files\\nodejs\\" },
      readCommandProcessorAutoRun: () => null,
    });
    expect(clean.windowsLaunch.status).toBe("ok");
    expect(clean.windowsLaunch.autoRun).toEqual([]);
    expect(clean.windowsLaunch.relativePathEntries).toEqual([]);
    expect(formatDoctorReportText(clean, ["antigravity"])).toContain("[Windows Launch] OK");

    const asked: string[] = [];
    const codex = runDoctor({
      ...options,
      clients: ["codex"],
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32;C:bin" },
      readCommandProcessorAutoRun: (hive) => {
        asked.push(hive);
        return "echo hi";
      },
    });
    expect(asked).toEqual([]);
    expect(codex.windowsLaunch.status).toBe("warn");
    expect(codex.windowsLaunch.autoRun).toEqual([]);
    expect(codex.windowsLaunch.relativePathEntries).toEqual(["C:bin"]);
  });

  it("reads the AutoRun value from reg.exe query output (REG_SZ, REG_EXPAND_SZ; absent or empty is null)", () => {
    const key = "HKEY_CURRENT_USER\\Software\\Microsoft\\Command Processor";
    expect(parseRegQueryAutoRun(`\r\n${key}\r\n    AutoRun    REG_SZ    chcp 65001\r\n\r\n`)).toBe("chcp 65001");
    expect(parseRegQueryAutoRun(`\r\n${key}\r\n    AutoRun    REG_EXPAND_SZ    %USERPROFILE%\\init.cmd\r\n`)).toBe(
      "%USERPROFILE%\\init.cmd",
    );
    expect(parseRegQueryAutoRun(`\r\n${key}\r\n    AutoRun    REG_SZ    \r\n`)).toBeNull();
    expect(parseRegQueryAutoRun(`\r\n${key}\r\n    EnableExtensions    REG_DWORD    0x1\r\n`)).toBeNull();
    expect(parseRegQueryAutoRun("")).toBeNull();
    // Off Windows the default reader never starts reg.exe.
    if (process.platform !== "win32") expect(readCommandProcessorAutoRun("HKCU")).toBeNull();
  });

  it("is skipped off Windows and for hosts that do not start the .cmd launchers, without reading the registry", () => {
    const sandbox = createTempDir("win-launch-skip");
    const options = baseOptions(sandbox);
    const reader = (): string => {
      throw new Error("the registry must not be read");
    };
    for (const [platform, clients] of [
      ["linux", ["antigravity", "codex"]],
      ["darwin", ["antigravity"]],
      ["win32", ["claude-code", "zcode"]],
    ] as const) {
      const report = runDoctor({
        ...options,
        clients: [...clients],
        platform,
        env: { PATH: "bin::." },
        readCommandProcessorAutoRun: reader,
      });
      expect(report.windowsLaunch.status, platform).toBe("skipped");
      expect(formatDoctorReportText(report, [...clients])).not.toContain("[Windows Launch]");
    }
  });
});

describe("doctor: data directory Windows ACL (F41 / F48)", { timeout: 60_000 }, () => {
  const baseOptions = (sandbox: string) => {
    const fakeHome = path.join(sandbox, "home");
    mkdirSync(fakeHome, { recursive: true });
    return {
      homeDir: fakeHome,
      codexHomeDir: path.join(fakeHome, ".codex"),
      packageRoot: createFakePkg(sandbox),
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
    };
  };

  /** `~/.causoryn` with one workspace (exports, graph.sqlite + WAL) and an unrelated file. */
  const makeDataDir = (home: string) => {
    const base = path.join(home, ".causoryn");
    const workspaces = path.join(base, "workspaces");
    const workspace = path.join(workspaces, "app-aaaaaaaaaaaa");
    mkdirSync(path.join(workspace, "exports"), { recursive: true });
    writeFileSync(path.join(workspace, "graph.sqlite"), "db", "utf8");
    writeFileSync(path.join(workspace, "graph.sqlite-wal"), "wal", "utf8");
    writeFileSync(path.join(workspace, "notes.txt"), "x", "utf8");
    return { base, workspaces, workspace };
  };

  const privateReader = (seen: string[][]) => (paths: readonly string[]) => {
    seen.push([...paths]);
    return { ok: true as const, results: paths.map(() => ({ state: "private" as const })) };
  };

  it("reports OK when every data path is private, reading all of them at once and changing nothing", () => {
    const sandbox = createTempDir("acl-ok");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    const seen: string[][] = [];
    const before = snapshotTree(options.homeDir);
    const report = runDoctor({ ...options, platform: "win32", env: {}, readWindowsAcls: privateReader(seen) });
    expect(snapshotTree(options.homeDir)).toEqual(before);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual([
      dirs.base,
      dirs.workspaces,
      dirs.workspace,
      path.join(dirs.workspace, "exports"),
      path.join(dirs.workspace, "graph.sqlite"),
      path.join(dirs.workspace, "graph.sqlite-wal"),
    ]);
    expect(report.dataDirAcl.status).toBe("ok");
    expect(report.dataDirAcl.refused).toEqual([]);
    expect(report.dataDirAcl.dataDirs).toEqual([dirs.base]);
    expect(formatDoctorReportText(report)).toContain("[Data Directory ACL] OK");
  });

  it("also reads the legacy per-client databases (graph-<client>.sqlite) and their side files the server migrates", () => {
    const sandbox = createTempDir("acl-legacy");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    writeFileSync(path.join(dirs.workspace, "graph-codex.sqlite"), "db", "utf8");
    writeFileSync(path.join(dirs.workspace, "graph-codex.sqlite-wal"), "wal", "utf8");
    writeFileSync(path.join(dirs.workspace, "graph-claude-code.sqlite-shm"), "shm", "utf8");
    const seen: string[][] = [];
    runDoctor({ ...options, platform: "win32", env: {}, readWindowsAcls: privateReader(seen) });
    expect(seen[0]).toContain(path.join(dirs.workspace, "graph-codex.sqlite"));
    expect(seen[0]).toContain(path.join(dirs.workspace, "graph-codex.sqlite-wal"));
    expect(seen[0]).toContain(path.join(dirs.workspace, "graph-claude-code.sqlite-shm"));
    expect(seen[0]).not.toContain(path.join(dirs.workspace, "notes.txt"));
  });

  it("judges Causoryn's own directories and index files owner-only and reports the directories the server would narrow", () => {
    const sandbox = createTempDir("acl-narrow");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    const exportsDir = path.join(dirs.workspace, "exports");
    const seen: unknown[] = [];
    const report = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: (paths, targets) => {
        seen.push(...targets);
        return {
          ok: true,
          results: paths.map((p) =>
            p === dirs.workspaces || p === dirs.workspace ? { state: "needs-narrowing" as const } : { state: "private" as const },
          ),
        };
      },
    });
    const baseline = runDoctor({ ...options, platform: "win32", env: {}, readWindowsAcls: privateReader([]) });
    expect(seen).toEqual([
      { path: dirs.base, rule: "no-write", narrow: false },
      { path: dirs.workspaces, rule: "owner-only", narrow: true },
      { path: dirs.workspace, rule: "owner-only", narrow: true },
      { path: exportsDir, rule: "owner-only", narrow: true },
      { path: path.join(dirs.workspace, "graph.sqlite"), rule: "owner-only", narrow: false },
      { path: path.join(dirs.workspace, "graph.sqlite-wal"), rule: "owner-only", narrow: false },
    ]);
    expect(report.dataDirAcl.status).toBe("warn");
    expect(report.dataDirAcl.refused).toEqual([]);
    expect(report.dataDirAcl.wouldNarrow).toEqual([dirs.workspaces, dirs.workspace]);
    expect(report.dataDirAcl.detail).toContain("when it next starts");
    expect(report.overallStatus).toBe(baseline.overallStatus);
    expect(baseline.dataDirAcl.wouldNarrow).toEqual([]);
    const text = formatDoctorReportText(report);
    expect(text).toContain(`  - ${dirs.workspaces}: other accounts can read it; the MCP server makes it private when it next starts`);
    expect(text).not.toMatch(/[çğıöşüÇĞİÖŞÜ]/);
  });

  it("warns about a path another account may write, without changing the overall status", () => {
    const sandbox = createTempDir("acl-warn");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    const reason = "its DACL lets S-1-5-11 (Authenticated Users) write, delete or re-permission it (access mask 0x1301bf)";
    const report = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: (paths) => ({
        ok: true,
        results: paths.map((p) => (p === dirs.workspace ? { state: "refused" as const, reason } : { state: "private" as const })),
      }),
    });
    const baseline = runDoctor({ ...options, platform: "win32", env: {}, readWindowsAcls: privateReader([]) });
    expect(report.dataDirAcl.status).toBe("warn");
    expect(report.dataDirAcl.refused).toEqual([{ path: dirs.workspace, reason }]);
    expect(report.dataDirAcl.detail).toContain("refuses to start");
    expect(report.overallStatus).toBe(baseline.overallStatus);
    expect(report.healthy).toBe(baseline.healthy);
    const text = formatDoctorReportText(report);
    expect(text).toContain("[Data Directory ACL] WARN");
    expect(text).toContain(`${dirs.workspace}: ${reason}`);
    expect(text).not.toMatch(/[çğıöşüÇĞİÖŞÜ]/);
  });

  it("refuses links and database files with a second hard link without reading their ACL", () => {
    const sandbox = createTempDir("acl-links");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    const target = path.join(sandbox, "elsewhere");
    mkdirSync(target, { recursive: true });
    const linked = path.join(dirs.workspaces, "linked-bbbbbbbbbbbb");
    symlinkSync(target, linked, "junction");
    linkSync(path.join(dirs.workspace, "graph.sqlite"), path.join(target, "copy.sqlite"));
    const seen: string[][] = [];
    const report = runDoctor({ ...options, platform: "win32", env: {}, readWindowsAcls: privateReader(seen) });
    expect(report.dataDirAcl.status).toBe("warn");
    const refusedPaths = report.dataDirAcl.refused.map((entry) => entry.path);
    expect(refusedPaths).toContain(linked);
    expect(refusedPaths).toContain(path.join(dirs.workspace, "graph.sqlite"));
    expect(report.dataDirAcl.refused.find((entry) => entry.path === linked)?.reason).toMatch(/symbolic link or junction/);
    expect(
      report.dataDirAcl.refused.find((entry) => entry.path === path.join(dirs.workspace, "graph.sqlite"))?.reason,
    ).toMatch(/hard links/);
    expect(seen.flat()).not.toContain(linked);
    expect(seen.flat()).not.toContain(path.join(dirs.workspace, "graph.sqlite"));
  });

  it("warns when the check cannot run (the server would refuse to start)", () => {
    const sandbox = createTempDir("acl-fail");
    const options = baseOptions(sandbox);
    makeDataDir(options.homeDir);
    const report = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: () => ({ ok: false, failure: "Windows PowerShell could not be started (ENOENT)" }),
    });
    expect(report.dataDirAcl.status).toBe("warn");
    expect(report.dataDirAcl.detail).toContain("could not run");
    expect(report.dataDirAcl.detail).toContain("ENOENT");
  });

  it("names ConstrainedLanguage mode (AppLocker/WDAC) as the reason the check cannot run (injected PowerShell output)", () => {
    const sandbox = createTempDir("acl-clm");
    const options = baseOptions(sandbox);
    makeDataDir(options.homeDir);
    const report = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: (_paths, targets) =>
        inspectWindowsAcls(targets, {
          powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          run: () => ({ status: 0, stdout: JSON.stringify({ v: 1, lm: "ConstrainedLanguage" }) }),
        }),
    });
    expect(report.dataDirAcl.status).toBe("warn");
    expect(report.dataDirAcl.detail).toContain("could not run");
    expect(report.dataDirAcl.detail).toContain("ConstrainedLanguage mode (AppLocker or WDAC script enforcement)");
  });

  it("reports the method a locked-down machine needed, its limitation and the same verdicts", () => {
    const sandbox = createTempDir("acl-method");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    const constrained = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: (paths) => ({
        ok: true,
        method: "constrained-powershell",
        results: paths.map((p) => (p === dirs.workspace ? { state: "needs-narrowing" as const } : { state: "private" as const })),
      }),
    });
    expect(constrained.dataDirAcl.method).toBe("constrained-powershell");
    expect(constrained.dataDirAcl.status).toBe("warn");
    expect(constrained.dataDirAcl.wouldNarrow).toEqual([dirs.workspace]);
    expect(constrained.dataDirAcl.detail).toContain(windowsAclMethodNotice("constrained-powershell"));
    expect(formatDoctorReportText(constrained)).toContain("ConstrainedLanguage mode (AppLocker or WDAC script enforcement)");

    const reason = "it does not resolve inside your user profile: without Windows PowerShell the owner of a path cannot be read";
    const icacls = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: (paths) => ({
        ok: true,
        method: "icacls",
        results: paths.map(() => ({ state: "refused" as const, reason, outsideProfile: true as const })),
      }),
    });
    expect(icacls.dataDirAcl.method).toBe("icacls");
    expect(icacls.dataDirAcl.status).toBe("warn");
    expect(icacls.dataDirAcl.refused[0]).toEqual({ path: dirs.base, reason });
    expect(icacls.dataDirAcl.detail).toContain(windowsAclMethodNotice("icacls"));

    // Without PowerShell doctor does not make the scratch folder icacls.exe needs: it says so and names the method.
    const stopped = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: () => ({
        ok: false,
        method: "icacls",
        failure: "Windows PowerShell could not be started (EACCES); the check without PowerShell needs a temporary private folder",
      }),
    });
    expect(stopped.dataDirAcl.status).toBe("warn");
    expect(stopped.dataDirAcl.method).toBe("icacls");
    expect(stopped.dataDirAcl.detail).toContain("EACCES");
    expect(stopped.dataDirAcl.detail).toContain(windowsAclMethodNotice("icacls"));

    // An injected reader that names no method: nothing is claimed about how the ACLs were read.
    const plain = runDoctor({
      ...options,
      platform: "win32",
      env: {},
      readWindowsAcls: (paths) => ({ ok: true, results: paths.map(() => ({ state: "private" as const })) }),
    });
    expect(plain.dataDirAcl.method).toBeUndefined();
    expect(plain.dataDirAcl.detail).not.toContain("ConstrainedLanguage");
  });

  it.runIf(process.platform === "win32")(
    "uses the full check by default and the ConstrainedLanguage check in a constrained session, changing no ACL",
    () => {
      const sandbox = createTempDir("acl-real-tiers");
      const options = baseOptions(sandbox);
      makeOwnerOnlyDirectory(options.homeDir);
      const icacls = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
      const dirs = makeDataDir(options.homeDir);
      expect(spawnSync(icacls, [dirs.workspaces, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { shell: false, windowsHide: true }).status).toBe(0);
      const before = [dirs.base, dirs.workspaces, dirs.workspace].map((dir) => readWindowsSddl(dir).sddl);
      const full = runDoctor({ ...options, env: {} });
      expect(full.dataDirAcl.method).toBe("powershell");
      const powershellPath = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const constrained = runDoctor({
        ...options,
        env: {},
        readWindowsAcls: (_paths, targets) =>
          inspectWindowsAclsTiered(targets, {
            powershellPath,
            run: (executable, args, runOptions) => {
              const final =
                executable === powershellPath
                  ? [...args.slice(0, -1), `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n${String(args.at(-1))}`]
                  : [...args];
              const result = spawnSync(executable, final, {
                cwd: runOptions.cwd,
                env: runOptions.env,
                encoding: "latin1",
                shell: false,
                windowsHide: true,
                timeout: runOptions.timeoutMs,
              });
              return { status: result.status, stdout: result.stdout ?? "", error: result.error, signal: result.signal };
            },
          }),
      });
      expect(constrained.dataDirAcl.method).toBe("constrained-powershell");
      expect(constrained.dataDirAcl.refused).toEqual(full.dataDirAcl.refused);
      expect(constrained.dataDirAcl.wouldNarrow).toEqual(full.dataDirAcl.wouldNarrow);
      expect(constrained.dataDirAcl.wouldNarrow).toContain(dirs.workspaces);
      expect([dirs.base, dirs.workspaces, dirs.workspace].map((dir) => readWindowsSddl(dir).sddl)).toEqual(before);
    },
  );

  it("also checks ZCODE_PLUGIN_DATA when it is set", () => {
    const sandbox = createTempDir("acl-zcode");
    const options = baseOptions(sandbox);
    const dirs = makeDataDir(options.homeDir);
    const zcodeData = path.join(sandbox, "zcode-data");
    mkdirSync(zcodeData, { recursive: true });
    const seen: string[][] = [];
    const report = runDoctor({
      ...options,
      platform: "win32",
      env: { ZCODE_PLUGIN_DATA: zcodeData },
      readWindowsAcls: privateReader(seen),
    });
    expect(report.dataDirAcl.dataDirs).toEqual([dirs.base, zcodeData]);
    expect(seen[0]).toContain(zcodeData);
  });

  it("is skipped off Windows and when no data directory exists, without reading any ACL", () => {
    const sandbox = createTempDir("acl-skip");
    const options = baseOptions(sandbox);
    const reader = (): never => {
      throw new Error("no ACL may be read");
    };
    const empty = runDoctor({ ...options, platform: "win32", env: {}, readWindowsAcls: reader });
    expect(empty.dataDirAcl.status).toBe("skipped");
    expect(formatDoctorReportText(empty)).not.toContain("[Data Directory ACL]");
    makeDataDir(options.homeDir);
    for (const platform of ["linux", "darwin"] as const) {
      const report = runDoctor({ ...options, platform, env: {}, readWindowsAcls: reader });
      expect(report.dataDirAcl.status, platform).toBe("skipped");
      expect(formatDoctorReportText(report)).not.toContain("[Data Directory ACL]");
    }
  });

  it.runIf(process.platform === "win32")("reads the real ACLs on Windows: private is OK, an Authenticated Users entry warns", () => {
    const sandbox = createTempDir("acl-real");
    const options = baseOptions(sandbox);
    // A private home (the test machine's temp tree may give other accounts read access).
    makeOwnerOnlyDirectory(options.homeDir);
    const dirs = makeDataDir(options.homeDir);
    const ok = runDoctor({ ...options, env: {} });
    expect(ok.dataDirAcl.status, ok.dataDirAcl.detail).toBe("ok");
    const icacls = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
    const grant = spawnSync(icacls, [dirs.workspace, "/grant", "*S-1-5-11:(OI)(CI)M"], { shell: false, windowsHide: true });
    expect(grant.status).toBe(0);
    const warn = runDoctor({ ...options, env: {} });
    expect(warn.dataDirAcl.status).toBe("warn");
    const refusedWorkspace = warn.dataDirAcl.refused.find((entry) => entry.path === dirs.workspace);
    expect(refusedWorkspace?.reason).toContain("S-1-5-11 (Authenticated Users)");
  });

  it.runIf(process.platform === "win32")(
    "predicts on Windows which directories the server would narrow (others may read them) and changes no ACL",
    () => {
      const sandbox = createTempDir("acl-real-narrow");
      const options = baseOptions(sandbox);
      const icacls = path.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
      const grant = spawnSync(icacls, [options.homeDir, "/grant", "*S-1-5-32-545:(OI)(CI)RX"], { shell: false, windowsHide: true });
      expect(grant.status).toBe(0);
      const dirs = makeDataDir(options.homeDir);
      const exportsDir = path.join(dirs.workspace, "exports");
      const before = [dirs.base, dirs.workspaces, dirs.workspace, exportsDir].map((dir) => readWindowsSddl(dir).sddl);
      const report = runDoctor({ ...options, env: {} });
      expect(report.dataDirAcl.status, report.dataDirAcl.detail).toBe("warn");
      expect(report.dataDirAcl.refused).toEqual([]);
      expect(report.dataDirAcl.wouldNarrow).toEqual([dirs.workspaces, dirs.workspace, exportsDir]);
      expect([dirs.base, dirs.workspaces, dirs.workspace, exportsDir].map((dir) => readWindowsSddl(dir).sddl)).toEqual(before);
    },
  );
});
/**
 * F20 residual: npm starts `npx`'s command through a bare `sh` looked up on a
 * PATH that begins with node_modules/.bin of the working directory and of
 * every parent, so on POSIX a repository that contains node_modules/.bin/sh
 * runs it before Causoryn starts. Doctor reads the host entries it already
 * inspects and adds an advisory note for each one that starts Causoryn through
 * npx (or `npm exec`); like the Windows launch check it never changes the
 * overall status or the exit code.
 */
describe("doctor: npx launch advisory (npm's sh lookup, POSIX)", { timeout: 30_000 }, () => {
  const REGISTRY_ARGS = ["--ignore-scripts", "--prefix=~/", "causoryn@0.6.0", "mcp", "--allow-cwd", "--auto-data-dir"];

  const sandboxFor = (name: string) => {
    const sandbox = createTempDir(name);
    const homeDir = path.join(sandbox, "home");
    const codexHomeDir = path.join(homeDir, ".codex");
    mkdirSync(codexHomeDir, { recursive: true });
    const options = {
      homeDir,
      codexHomeDir,
      packageRoot: createFakePkg(sandbox),
      nodeVersion: "24.10.0",
      probeToolchain: supportedToolchainProbe,
      env: { PATH: "/usr/bin:/bin" },
    };
    const writeJson = (file: string, value: unknown): void => {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    };
    const entry = (command: string, args: readonly string[]) => ({ command, args: [...args] });
    return {
      options,
      claude: (command: string, args: readonly string[]) =>
        writeJson(path.join(homeDir, ".claude.json"), { mcpServers: { causoryn: entry(command, args) } }),
      antigravity: (command: string, args: readonly string[], secondary?: { command: string; args: readonly string[] }) => {
        writeJson(path.join(homeDir, ".gemini", "config", "mcp_config.json"), { mcpServers: { causoryn: entry(command, args) } });
        if (secondary !== undefined) {
          writeJson(path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"), {
            mcpServers: { causoryn: entry(secondary.command, secondary.args) },
          });
        }
      },
      zcode: (command: string, args: readonly string[]) =>
        writeJson(path.join(homeDir, ".zcode", "cli", "config.json"), { mcp: { servers: { causoryn: entry(command, args) } } }),
      codex: (command: string, args: readonly string[]) =>
        writeFileSync(
          path.join(codexHomeDir, "config.toml"),
          `[mcp_servers.causoryn]\ncommand = ${JSON.stringify(command)}\nargs = [${args.map((arg) => JSON.stringify(arg)).join(", ")}]\n`,
          "utf8",
        ),
      script: path.join(sandbox, "pkg", "scripts", "causoryn.mjs"),
    };
  };

  it("names each selected host whose entry starts Causoryn through npx or npm exec, without changing the overall status", () => {
    const box = sandboxFor("npx-warn");
    box.claude("npx", REGISTRY_ARGS);
    box.codex("/usr/local/bin/npm", ["exec", "--yes", "causoryn@0.6.0", "--", "mcp"]);
    box.antigravity("node", [box.script, "mcp"], { command: "npx", args: ["-y", "causoryn", "mcp"] });
    box.zcode("node", [box.script, "mcp"]);
    for (const platform of ["linux", "darwin"] as const) {
      const report = runDoctor({ ...box.options, platform });
      const check = report.npxLaunch;
      expect(check.status, platform).toBe("warn");
      expect(check.clients).toEqual(["antigravity", "claude-code", "codex"]);
      expect(check.detail).toContain("node_modules/.bin/sh");
      expect(check.detail).toContain("causoryn setup");
      expect(check.detail).toContain("does not change the overall status");
      // Advisory: the overall status (and the exit code) do not depend on it.
      const without = { ...report, npxLaunch: { status: "skipped" as const, clients: [], detail: "" } };
      expect(computeDoctorOverallStatus(without).overallStatus).toBe(report.overallStatus);

      const text = formatDoctorReportText(report);
      expect(text).toContain("[npx Launch] WARN");
      for (const client of check.clients) expect(text).toContain(`  - ${client}: starts Causoryn through npx`);
      expect(text).not.toContain("  - zcode: starts Causoryn through npx");
      expect(text).not.toMatch(/[çğıöşüÇĞİÖŞÜ]/);
      // Only the selected hosts count.
      const zcodeOnly = runDoctor({ ...box.options, platform, clients: ["zcode"] });
      expect(zcodeOnly.npxLaunch.status).toBe("skipped");
      expect(runDoctor({ ...box.options, platform, clients: ["codex", "zcode"] }).npxLaunch.clients).toEqual(["codex"]);
    }
  });

  it("is skipped on Windows and when no selected host starts Causoryn through npx", () => {
    const box = sandboxFor("npx-skip");
    box.claude("npx", REGISTRY_ARGS);
    const windows = runDoctor({ ...box.options, platform: "win32", env: { PATH: "C:\Windows\System32" }, readCommandProcessorAutoRun: () => null });
    expect(windows.npxLaunch.status).toBe("skipped");
    expect(windows.npxLaunch.clients).toEqual([]);
    expect(formatDoctorReportText(windows)).not.toContain("[npx Launch]");

    box.claude("node", [box.script, "mcp"]);
    const direct = runDoctor({ ...box.options, platform: "linux" });
    expect(direct.npxLaunch.status).toBe("skipped");
    expect(direct.npxLaunch.clients).toEqual([]);
    expect(formatDoctorReportText(direct)).not.toContain("[npx Launch]");
  });

  it("recognizes npx by its file name and npm by its exec / x command", () => {
    for (const [command, args] of [
      ["npx", ["causoryn", "mcp"]],
      ["/usr/local/bin/npx", []],
      ["/opt/node/bin/npx/", ["-y", "causoryn"]],
      [" npx ", ["causoryn"]],
      ["npm", ["exec", "causoryn"]],
      ["/usr/bin/npm", ["--yes", "x", "causoryn"]],
      ["npm", ["--prefix=~/", "exec", "--", "causoryn"]],
      ["npm", ["--prefix", "/opt/tools", "exec", "causoryn"]],
      ["npm", ["-C", "/opt/tools", "--loglevel", "silent", "x", "causoryn"]],
    ] as const) {
      expect(isNpxLaunchCommand(command, args), `${command} ${args.join(" ")}`).toBe(true);
    }
    for (const [command, args] of [
      ["node", ["/opt/causoryn/scripts/causoryn.mjs", "mcp"]],
      ["/usr/bin/node", ["npx"]],
      ["npm", ["run", "exec"]],
      ["npm", ["--prefix", "exec", "run", "x"]],
      ["npm", []],
      ["npm", "exec"],
      ["npxx", []],
      ["/opt/npx/node", []],
      ["", []],
      [42, []],
    ] as const) {
      expect(isNpxLaunchCommand(command, args), `${String(command)} ${JSON.stringify(args)}`).toBe(false);
    }
  });
});
