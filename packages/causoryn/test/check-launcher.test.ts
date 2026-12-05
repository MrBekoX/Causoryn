import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";

/**
 * `causoryn check` routing (WP9-check): like `mcp`, the launcher hands `check` to
 * `dist/mcp-server.mjs` unchanged and keeps its exit code, so the CLI package gains the
 * command without a new bundle or a `files` entry. Every other subcommand keeps going
 * through `dist/index.js`.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

/** A package with the real launcher, a stub MCP bundle and a stub CLI module. */
function stubPackage(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "causoryn-check-launcher-"));
  dirs.push(root);
  cpSync(path.join(PKG_DIR, "scripts"), path.join(root, "scripts"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "causoryn", version: "1.2.3", type: "module" }));
  mkdirSync(path.join(root, "dist"), { recursive: true });
  writeFileSync(
    path.join(root, "dist", "mcp-server.mjs"),
    'process.stdout.write("BUNDLE " + JSON.stringify(process.argv.slice(2)) + "\\n");\nprocess.exitCode = 1;\n',
  );
  writeFileSync(
    path.join(root, "dist", "index.js"),
    'export async function runCli(args) { process.stdout.write("CLI " + JSON.stringify(args) + "\\n"); return 0; }\n',
  );
  return path.join(root, "scripts", "causoryn.mjs");
}

function run(launcher: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [launcher, ...args], { encoding: "utf8", timeout: 60_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe("launcher routing of the check subcommand", () => {
  it("hands check and its arguments to the MCP bundle and keeps the bundle's exit code", () => {
    const result = run(stubPackage(), ["check", "--format", "sarif", "some dir"]);
    expect(result.stdout).toBe('BUNDLE ["check","--format","sarif","some dir"]\n');
    expect(result.status).toBe(1);
  });

  it("still hands mcp to the bundle and the other subcommands to the CLI module", () => {
    const launcher = stubPackage();
    expect(run(launcher, ["mcp", "--allow-cwd"]).stdout).toBe('BUNDLE ["mcp","--allow-cwd"]\n');
    expect(run(launcher, ["doctor"]).stdout).toBe('CLI ["doctor"]\n');
  });

  it("reports a missing bundle for check with exit 2 instead of falling through to the CLI module", () => {
    const launcher = stubPackage();
    rmSync(path.join(path.dirname(path.dirname(launcher)), "dist", "mcp-server.mjs"));
    const result = run(launcher, ["check"]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("bundle not found");
  });

  it("documents check in the CLI help", async () => {
    const out: string[] = [];
    const code = await runCli(["--help"], { io: { stdout: (text: string) => void out.push(text), stderr: () => undefined } });
    expect(code).toBe(0);
    const help = out.join("");
    expect(help).toContain("causoryn check");
    expect(help).toContain("--fail-on");
    expect(help).toContain("sarif");
    expect(readFileSync(path.join(PKG_DIR, "scripts", "causoryn.mjs"), "utf8")).toContain('"check"');
  });

  it("explains that check is started by the launcher when runCli is called with it directly", async () => {
    const err: string[] = [];
    const out: string[] = [];
    const code = await runCli(["check"], {
      io: { stdout: (text: string) => void out.push(text), stderr: (text: string) => void err.push(text) },
    });
    expect(code).toBe(2);
    expect(out.join("")).toBe("");
    expect(err.join("")).toContain("causoryn check is started by the causoryn launcher");
    expect(err.join("")).not.toContain("Unknown subcommand");
  });
});
