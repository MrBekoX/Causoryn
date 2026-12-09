import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildSync } from "esbuild";

/**
 * Shared harness for the `causoryn check` end-to-end tests: builds the CLI entry
 * (`src/cli-stdio.ts`, the same file `build:package` bundles into
 * `dist/mcp-server.mjs`) once, creates fixture workspaces with real git history and
 * spawns the bundle with `process.execPath`.
 */

const PKG_DIR = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

export interface CheckCliBundle {
  readonly entry: string;
  readonly dispose: () => void;
}

/** Bundles the CLI entry next to the repo node_modules so the external better-sqlite3 resolves. */
export function buildCheckCliBundle(): CheckCliBundle {
  const dir = path.join(PKG_DIR, "dist", `check-e2e-${String(process.pid)}-${Date.now().toString(36)}`);
  mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, "mcp-server.mjs");
  buildSync({
    absWorkingDir: PKG_DIR,
    entryPoints: ["src/cli-stdio.ts"],
    outfile: entry,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    external: ["better-sqlite3"],
    banner: {
      js: [
        'import { createRequire } from "node:module";',
        'import { fileURLToPath as __causorynFileURLToPath } from "node:url";',
        "const require = createRequire(import.meta.url);",
        "const __filename = __causorynFileURLToPath(import.meta.url);",
        'const __dirname = __causorynFileURLToPath(new URL(".", import.meta.url));',
      ].join("\n"),
    },
    sourcemap: false,
    minify: false,
    logLevel: "warning",
  });
  return { entry, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface CheckRun {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCheck(
  bundle: CheckCliBundle,
  args: readonly string[],
  options: { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> } = {},
): CheckRun {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  delete env["CAUSORYN_CONFIG"];
  if (options.env?.["CAUSORYN_CONFIG"] !== undefined) env["CAUSORYN_CONFIG"] = options.env["CAUSORYN_CONFIG"];
  const run = spawnSync(process.execPath, [bundle.entry, "check", ...args], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

export const POLICY_YAML = [
  "version: 1",
  "rules:",
  "  - id: ui-no-db",
  "    type: forbidden-dependency",
  '    from: "src/ui/**"',
  '    to: "src/db/**"',
  "    edgeKinds: [IMPORTS]",
  "    severity: error",
  '    description: "The UI layer must not import the database layer."',
  "",
].join("\n");

export const CLEAN_FILES: Readonly<Record<string, string>> = {
  ".causoryn/architecture.rules.yaml": POLICY_YAML,
  "package.json": `${JSON.stringify({ name: "fixture-app", version: "1.0.0", main: "src/ui/view.ts" }, null, 2)}\n`,
  "src/db/store.ts": "export function query(): number {\n  return 1;\n}\n",
  "src/ui/view.ts": "export function view(): number {\n  return 2;\n}\n",
};

export const VIOLATING_VIEW = [
  'import { query } from "../db/store";',
  "",
  "export function view(): number {",
  "  return query() + 2;",
  "}",
  "",
].join("\n");

export function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

const GIT_FIXTURE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Bot",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test Bot",
  GIT_COMMITTER_EMAIL: "test@example.com",
  // Fixed dates: the report names the commit the rules came from (rules-source), so two
  // fixtures with the same content must get the same commit id to be byte-identical.
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

// No automatic maintenance: newer git runs it detached after a commit, and its lock file in `.git/objects` would
// race the tree digest of the read-only tests.
const GIT_FIXTURE_CONFIG = ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", "-c", "gc.auto=0"];

function git(root: string, args: readonly string[]): void {
  execFileSync("git", [...GIT_FIXTURE_CONFIG, "-C", root, ...args], {
    shell: false,
    stdio: "ignore",
    env: GIT_FIXTURE_ENV,
  });
}

export function commitAll(root: string, message: string): void {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
}

export interface PlumbingBlob {
  readonly path: string;
  readonly content: string;
}

/**
 * Commits blobs through git plumbing (`hash-object`, `update-index --index-info`, `commit`),
 * without reading or writing the working tree. Tracked paths that one file system cannot hold at
 * the same time (two names that differ only in case or in Unicode form) can only be created this
 * way, so the test works on a case-insensitive file system too.
 */
export function commitBlobs(root: string, message: string, blobs: readonly PlumbingBlob[]): void {
  const records = blobs.map((blob) => {
    const sha = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
      shell: false,
      encoding: "utf8",
      input: blob.content,
      env: GIT_FIXTURE_ENV,
    }).trim();
    return `100644 blob ${sha}\t${blob.path}\0`;
  });
  // `--index-info` must be the last option.
  execFileSync("git", ["-c", "core.ignorecase=false", "-C", root, "update-index", "-z", "--index-info"], {
    shell: false,
    input: records.join(""),
    stdio: ["pipe", "ignore", "ignore"],
    env: GIT_FIXTURE_ENV,
  });
  git(root, ["commit", "-q", "-m", message]);
}

/** A fresh temp workspace; `useGit: false` leaves it a plain directory (no history). */
export function createWorkspace(
  files: Readonly<Record<string, string>>,
  options: { readonly useGit?: boolean; readonly prefix?: string } = {},
): string {
  const root = mkdtempSync(path.join(os.tmpdir(), options.prefix ?? "causoryn-check-ws-"));
  writeFiles(root, files);
  if (options.useGit !== false) {
    git(root, ["init", "-q", "-b", "main"]);
    commitAll(root, "base");
  }
  return root;
}

/** Sorted "relative-path sha256" lines of every file under `root` (read-only proof). */
export function treeDigest(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const hash = createHash("sha256").update(readFileSync(full)).digest("hex");
        lines.push(`${path.relative(root, full).split(path.sep).join("/")} ${hash}`);
      }
    }
  };
  walk(root);
  return lines.sort().join("\n");
}
