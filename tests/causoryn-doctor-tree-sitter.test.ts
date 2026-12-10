import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  BUILT_IN_LANGUAGE_IDS,
  CANONICAL_SKILL_NAMES,
  TREE_SITTER_ASSET_PINS,
  formatDoctorReportText,
  runCli,
  runDoctor,
  runSetup,
  type ToolchainProbeFn,
} from "../packages/causoryn/src/index.js";
import { writeTreeSitterAssets } from "../packages/causoryn/test/helpers/tree-sitter-assets.js";

/**
 * Doctor: Java, Kotlin and PHP are built in. They need no toolchain; the report
 * checks that the shipped worker bundle, the runtime wasm and the grammar files
 * are present and unchanged, and names a problem file by its file name only.
 */

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `causoryn-doctor-ts-${prefix}-`)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakePkg(
  baseDir: string,
  folder = "pkg",
  assets: Parameters<typeof writeTreeSitterAssets>[1] = {},
): string {
  const pkgRoot = path.join(baseDir, folder);
  const files: Record<string, string> = {
    "package.json": '{"name":"causoryn","version":"0.5.3"}',
    "scripts/causoryn.mjs": "#!/usr/bin/env node\n",
    "dist/mcp-server.mjs": "// bundle\n",
    [`dist/node_modules/better-sqlite3/prebuilds/${process.platform}-${process.arch}.node`]: "bin",
    "dist/typescript-lib/lib.es2022.full.d.ts": "interface Array<T> {}\n",
    "native/python-worker/worker.py": "# py\n",
    "native/go-worker/cmd/worker/main.go": "package main\n",
    "native/rust-worker/Cargo.toml": "[package]\n",
    "native/roslyn-worker/Causoryn.RoslynWorker.csproj": "<Project />\n",
    "native/roslyn-worker/Causoryn.RoslynWorker.dll": "dll",
  };
  for (const skillName of CANONICAL_SKILL_NAMES) {
    files[`skills/${skillName}/SKILL.md`] = `---\nname: ${skillName}\n---\n`;
  }
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(pkgRoot, ...rel.split("/"));
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  writeTreeSitterAssets(pkgRoot, assets);
  return pkgRoot;
}

/** Probe for a machine with no sidecar toolchain at all, which records every command it is asked for. */
function noToolchainProbe(seen: string[] = []): ToolchainProbeFn {
  return (command) => {
    seen.push(command);
    return { available: false, version: null, detail: "ENOENT", failure: "not-found" };
  };
}

interface Sandbox {
  readonly sandbox: string;
  readonly home: string;
  readonly codexHome: string;
  readonly pkgRoot: string;
}

async function createConfiguredSandbox(
  prefix: string,
  assets: Parameters<typeof writeTreeSitterAssets>[1] = {},
): Promise<Sandbox> {
  const sandbox = createTempDir(prefix);
  const home = path.join(sandbox, "home");
  mkdirSync(home, { recursive: true });
  const codexHome = path.join(home, ".codex");
  const pkgRoot = createFakePkg(sandbox, "pkg", assets);
  await runSetup({
    homeDir: home,
    codexHomeDir: codexHome,
    packageRoot: pkgRoot,
    ephemeralTmpDir: path.join(sandbox, "unused-tmp"),
    clients: ["claude-code"],
    yes: true,
  });
  return { sandbox, home, codexHome, pkgRoot };
}

function doctorIn(sb: Sandbox, probe: ToolchainProbeFn = noToolchainProbe()) {
  return runDoctor({
    homeDir: sb.home,
    codexHomeDir: sb.codexHome,
    packageRoot: sb.pkgRoot,
    nodeVersion: "24.19.2",
    probeToolchain: probe,
  });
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

describe("doctor pins match the vendored grammar lock", () => {
  it("pins the runtime wasm and the three grammar files by size and sha256, exactly as grammars.lock.json does", () => {
    const lock = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json"), "utf8"),
    ) as {
      runtime: { files: Record<string, { bytes: number; sha256: string }> };
      grammars: Record<string, { file: string; bytes: number; sha256: string }>;
    };
    const runtimeWasm = lock.runtime.files["web-tree-sitter.wasm"];
    expect(TREE_SITTER_ASSET_PINS["web-tree-sitter.wasm"]).toEqual({
      bytes: runtimeWasm?.bytes,
      sha256: runtimeWasm?.sha256,
    });
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      const grammar = lock.grammars[id];
      expect(grammar, id).toBeDefined();
      const name = path.posix.basename(grammar?.file ?? "");
      expect(TREE_SITTER_ASSET_PINS[name as keyof typeof TREE_SITTER_ASSET_PINS], id).toEqual({
        bytes: grammar?.bytes,
        sha256: grammar?.sha256,
      });
    }
    expect(Object.keys(TREE_SITTER_ASSET_PINS).sort()).toEqual([
      "tree-sitter-java.wasm",
      "tree-sitter-kotlin.wasm",
      "tree-sitter-php.wasm",
      "web-tree-sitter.wasm",
    ]);
  });
});

describe("doctor: Java, Kotlin and PHP are built in", { timeout: 60_000 }, () => {
  it("reports all three as built in without a toolchain, probes none, and stays HEALTHY on a machine with no toolchain", async () => {
    const sb = await createConfiguredSandbox("healthy");
    const probed: string[] = [];
    const report = doctorIn(sb, noToolchainProbe(probed));

    expect(BUILT_IN_LANGUAGE_IDS).toEqual(["java", "kotlin", "php"]);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      const status = report.builtInLanguages[id];
      expect(status.status, id).toBe("ok");
      expect(status.mode, id).toBe("built-in");
      expect(status.toolchainRequired, id).toBe(false);
      expect(status.problems, id).toEqual([]);
    }
    // No Java, Kotlin or PHP command is ever started; the four sidecar toolchains are still probed.
    expect(probed).toEqual(expect.arrayContaining(["dotnet", "go", "cargo"]));
    for (const command of probed) {
      expect(command).not.toMatch(/java|kotlin|php|composer|gradle|maven|mvn/i);
    }
    // The four sidecar toolchains are absent, and that does not touch the three built-in languages.
    expect(report.overallStatus).toBe("HEALTHY");

    const text = formatDoctorReportText(report);
    expect(text).toContain("[Built-in Languages]");
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(text).toContain(`  - ${id}: OK — built-in (no toolchain required)`);
    }
  });

  it("flags a missing grammar file by file name, only for its language, and degrades the report", async () => {
    const sb = await createConfiguredSandbox("missing", { omit: ["tree-sitter-kotlin.wasm"] });
    const report = doctorIn(sb);

    expect(report.builtInLanguages.kotlin.status).toBe("warn");
    expect(report.builtInLanguages.kotlin.mode).toBe("l0-l1-fallback");
    expect(report.builtInLanguages.kotlin.problems).toEqual(["tree-sitter-kotlin.wasm is missing"]);
    expect(report.builtInLanguages.java.status).toBe("ok");
    expect(report.builtInLanguages.php.status).toBe("ok");
    expect(report.overallStatus).toBe("DEGRADED");
    expect(report.healthy).toBe(false);

    const text = formatDoctorReportText(report);
    expect(text).toContain("  - kotlin: WARN — l0-l1-fallback (tree-sitter-kotlin.wasm is missing");
    expect(text).toContain("Summary: A built-in language file is missing or changed");
  });

  it("flags an altered grammar file (same size, other bytes) and a truncated one, naming only the file", async () => {
    const sb = await createConfiguredSandbox("altered");
    const javaPath = path.join(sb.pkgRoot, "dist", "tree-sitter", "tree-sitter-java.wasm");
    const fd = openSync(javaPath, "r+");
    try {
      writeSync(fd, Buffer.from([0xff]), 0, 1, 100);
    } finally {
      closeSync(fd);
    }
    const phpPath = path.join(sb.pkgRoot, "dist", "tree-sitter", "tree-sitter-php.wasm");
    truncateSync(phpPath, 1000);

    const report = doctorIn(sb);
    expect(report.builtInLanguages.java.status).toBe("warn");
    expect(report.builtInLanguages.java.problems).toEqual([
      "tree-sitter-java.wasm was changed (its SHA-256 differs from the pinned value)",
    ]);
    expect(report.builtInLanguages.php.status).toBe("warn");
    expect(report.builtInLanguages.php.problems).toEqual([
      "tree-sitter-php.wasm was changed (its size differs from the pinned value)",
    ]);
    expect(report.builtInLanguages.kotlin.status).toBe("ok");
    expect(report.overallStatus).toBe("DEGRADED");

    // No machine path anywhere in the new report fields or in the text.
    const section = formatDoctorReportText(report).split("\n[Built-in Languages]\n")[1]?.split("[Hosts]")[0] ?? "";
    expect(section).toContain("tree-sitter-java.wasm was changed");
    const serialized = JSON.stringify(report.builtInLanguages) + section;
    expect(serialized).not.toContain(sb.pkgRoot);
    expect(serialized).not.toContain(sb.sandbox);
    expect(serialized).not.toContain(os.tmpdir());
  });

  it("flags a missing runtime wasm or worker bundle for all three languages", async () => {
    const noRuntime = await createConfiguredSandbox("no-runtime", { omit: ["web-tree-sitter.wasm"] });
    const runtimeReport = doctorIn(noRuntime);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(runtimeReport.builtInLanguages[id].problems, id).toEqual(["web-tree-sitter.wasm is missing"]);
    }

    const noWorker = await createConfiguredSandbox("no-worker", { omitWorkerBundle: true });
    const workerReport = doctorIn(noWorker);
    for (const id of BUILT_IN_LANGUAGE_IDS) {
      expect(workerReport.builtInLanguages[id].problems, id).toEqual(["tree-sitter-worker.mjs is missing"]);
      expect(workerReport.builtInLanguages[id].mode, id).toBe("l0-l1-fallback");
    }
    expect(workerReport.overallStatus).toBe("DEGRADED");
  });

  it("does not follow a link planted in place of a grammar file", async () => {
    const sb = await createConfiguredSandbox("link");
    const target = path.join(sb.pkgRoot, "dist", "tree-sitter", "tree-sitter-java.wasm");
    const real = path.join(sb.sandbox, "real-java.wasm");
    writeFileSync(real, readFileSync(target));
    unlinkSync(target);
    try {
      symlinkSync(real, target, "file");
    } catch {
      return; // Creating a symbolic link is not permitted on this machine.
    }
    const report = doctorIn(sb);
    expect(report.builtInLanguages.java.problems).toEqual(["tree-sitter-java.wasm is not a regular file"]);
  });

  it("also checks the staged runtime copy and says so without naming a path", async () => {
    const sb = await createConfiguredSandbox("staged");
    const staged = path.join(sb.home, ".causoryn", "runtime");
    createFakePkg(path.join(sb.home, ".causoryn"), "runtime", { omit: ["tree-sitter-php.wasm"] });
    expect(statSync(staged).isDirectory()).toBe(true);
    const report = doctorIn(sb);
    expect(report.builtInLanguages.php.status).toBe("warn");
    expect(report.builtInLanguages.php.problems).toEqual(["tree-sitter-php.wasm is missing (staged runtime copy)"]);
    expect(JSON.stringify(report.builtInLanguages)).not.toContain(sb.home);
  });

  it("stays read-only and prints the section in the JSON report of the CLI", async () => {
    const sb = await createConfiguredSandbox("cli");
    const before = snapshotTree(sb.sandbox);
    const out: string[] = [];
    const exitCode = await runCli(["doctor", "--json"], {
      homeDir: sb.home,
      codexHomeDir: sb.codexHome,
      packageRoot: sb.pkgRoot,
      probeToolchain: noToolchainProbe(),
      io: { stdout: (t) => out.push(t), stderr: () => undefined },
    });
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(out.join("")) as { builtInLanguages: Record<string, { mode: string }> };
    expect(Object.keys(parsed.builtInLanguages)).toEqual(["java", "kotlin", "php"]);
    expect(parsed.builtInLanguages["kotlin"]?.mode).toBe("built-in");
    expect(snapshotTree(sb.sandbox)).toEqual(before);
  });
});
