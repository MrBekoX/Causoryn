import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Claude Code plugin manifest (`.claude-plugin/plugin.json`).
 *
 * Measured on Claude Code 2.1.332 (Windows): the host ignores a `cwd` field and
 * starts the server in its own working directory, the project. A bare `node`
 * command is protected by the host itself: when the name could resolve through
 * the start folder or a relative PATH entry, Claude Code rewrites it to the copy
 * on an absolute PATH entry or refuses to start the server. An absolute launcher
 * (`${CLAUDE_PLUGIN_ROOT}/….cmd` or a shebang script) bypasses that check and a
 * `node` planted behind a relative PATH entry ran. So the command stays a bare
 * `node`, and the project is passed explicitly with `--project-dir
 * ${CLAUDE_PROJECT_DIR}` (Claude Code substitutes it in `args`, with forward
 * slashes on Windows), so it does not depend on the spawn directory. If a host
 * leaves the variable unexpanded, the launcher ignores it and `--allow-cwd`
 * binds the spawn directory as before.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DOLLAR_BRACE = "$" + "{";
const PROJECT_DIR_VALUE = DOLLAR_BRACE + "CLAUDE_PROJECT_DIR}";
const LAUNCHER_ARG =
  DOLLAR_BRACE + "CLAUDE_PLUGIN_ROOT}/scripts/plugin-mcp-launcher.mjs";

interface ServerEntry {
  readonly command?: unknown;
  readonly args?: unknown;
  readonly cwd?: unknown;
}

function claudeCodeEntry(): ServerEntry {
  const manifest = JSON.parse(
    readFileSync(path.join(PKG_DIR, ".claude-plugin", "plugin.json"), "utf8"),
  ) as {
    readonly mcpServers?: Readonly<Record<string, ServerEntry>>;
  };
  const entry = manifest.mcpServers?.["causoryn"];
  if (entry === undefined)
    throw new Error("causoryn entry missing in .claude-plugin/plugin.json");
  return entry;
}

describe("Claude Code plugin manifest", () => {
  it("keeps the bare node command the host guards and passes the project explicitly", () => {
    const entry = claudeCodeEntry();
    expect(entry.command).toBe("node");
    expect(entry.cwd).toBeUndefined();
    const args = entry.args as readonly string[];
    expect(args[0]).toBe(LAUNCHER_ARG);
    const at = args.indexOf("--project-dir");
    expect(at, "--project-dir is passed").toBeGreaterThan(0);
    expect(args[at + 1]).toBe(PROJECT_DIR_VALUE);
    expect(args.filter((arg) => arg === "--project-dir")).toHaveLength(1);
    // Fallback when the variable is not substituted: the spawn directory.
    expect(args).toContain("--allow-cwd");
    expect(
      args.slice(args.indexOf("--client"), args.indexOf("--client") + 2),
    ).toEqual(["--client", "claude-code"]);
  });
});

describe("plugin-mcp-launcher with the values Claude Code passes", () => {
  let sandbox = "";
  let pluginRoot = "";
  let projectDir = "";
  let launcher = "";

  beforeAll(() => {
    sandbox = mkdtempSync(
      path.join(os.tmpdir(), "causoryn-claude-code-manifest-"),
    );
    pluginRoot = path.join(sandbox, "plugin");
    projectDir = path.join(sandbox, "project");
    mkdirSync(path.join(pluginRoot, "scripts", "lib"), { recursive: true });
    mkdirSync(path.join(pluginRoot, "dist"), { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      path.join(pluginRoot, "package.json"),
      JSON.stringify({ name: "causoryn", version: "0.2.0", type: "module" }),
      "utf8",
    );
    copyFileSync(
      path.join(PKG_DIR, "scripts", "plugin-mcp-launcher.mjs"),
      path.join(pluginRoot, "scripts", "plugin-mcp-launcher.mjs"),
    );
    for (const lib of ["node-version-guard.mjs", "asset-root.mjs"]) {
      copyFileSync(
        path.join(PKG_DIR, "scripts", "lib", lib),
        path.join(pluginRoot, "scripts", "lib", lib),
      );
    }
    // Stub server: reports the argv it received and the directory it runs in.
    writeFileSync(
      path.join(pluginRoot, "dist", "mcp-server.mjs"),
      "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n",
      "utf8",
    );
    launcher = path.join(pluginRoot, "scripts", "plugin-mcp-launcher.mjs");
  });

  afterAll(() => {
    if (sandbox.length > 0) rmSync(sandbox, { recursive: true, force: true });
  });

  function run(
    projectDirValue: string,
    spawnCwd: string,
  ): { status: number | null; cwd: string; argv: string[]; stderr: string } {
    const result = spawnSync(
      process.execPath,
      [
        launcher,
        "--expected-version",
        "0.2.0",
        "--project-dir",
        projectDirValue,
        "--allow-cwd",
        "--client",
        "claude-code",
      ],
      { cwd: spawnCwd, encoding: "utf8", shell: false },
    );
    const stub = JSON.parse(result.stdout.trim() || "{}") as {
      argv?: string[];
      cwd?: string;
    };
    return {
      status: result.status,
      cwd: stub.cwd ?? "",
      argv: stub.argv ?? [],
      stderr: result.stderr,
    };
  }

  it("enters the project given in the forward-slash form Claude Code substitutes", () => {
    const forwardSlash = projectDir.split(path.sep).join("/");
    const result = run(forwardSlash, pluginRoot);
    expect(result.status, result.stderr).toBe(0);
    expect(realpathSync.native(result.cwd)).toBe(
      realpathSync.native(projectDir),
    );
    expect(result.argv).toEqual([
      "mcp",
      "--allow-cwd",
      "--client",
      "claude-code",
    ]);
    expect(result.stderr).not.toContain("--project-dir ignored");
  });

  it("falls back to the spawn directory when the host leaves the variable unexpanded", () => {
    const result = run(PROJECT_DIR_VALUE, projectDir);
    expect(result.status, result.stderr).toBe(0);
    expect(realpathSync.native(result.cwd)).toBe(
      realpathSync.native(projectDir),
    );
    expect(result.stderr).toContain(
      "--project-dir ignored (unexpanded host variable)",
    );
  });
});
