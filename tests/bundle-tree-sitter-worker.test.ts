/**
 * The MCP server bundle carries the tree-sitter worker (Java, Kotlin and PHP analysis).
 *
 * `npm run build:bundle` must put the worker bundle and its assets next to `mcp-server.mjs`, where the
 * bundled host adapter looks for them (`<bundle dir>/tree-sitter-worker.mjs` with
 * `<bundle dir>/tree-sitter/`), record all five files in `bundle-manifest.json` with the hashes the
 * grammar lock pins, build byte-identically twice, and stage the same files into the Antigravity
 * plugin directory. The last group starts the BUILT worker bundle in each layout with the command line
 * the host adapter uses (permission model, read access to the bundle directory only) and requires
 * symbols and CALLS edges for Java, Kotlin and PHP. The host side (the bundled adapter finding the
 * worker next to the server bundle) is exercised end to end through the packed tarball in
 * tests/open-source-distribution.test.ts.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TreeSitterLanguage } from "@causoryn/domain";
import { workerCommandLine } from "../adapters/jvm-php/src/worker-process.js";
import {
  PROBE_SYMBOLS,
  PROBE_WORKSPACE_FILES,
  createProbeWorkspace,
  removeProbeWorkspace,
} from "./helpers/jvm-php-workspace-probe.js";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MCP_SERVER_DIR = path.join(REPO_ROOT, "packages", "mcp-server");
const DIST_DIR = path.join(MCP_SERVER_DIR, "dist");
const BUILD_SCRIPT = path.join(MCP_SERVER_DIR, "scripts", "build-bundle.mjs");
const MANIFEST_PATH = path.join(DIST_DIR, "bundle-manifest.json");
const ANTIGRAVITY_SCRIPTS_DIR = path.join(REPO_ROOT, "integrations", "antigravity", "causoryn", "scripts");
const LOCK_PATH = path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json");

interface Lock {
  readonly runtime: { readonly files: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>> };
  readonly grammars: Readonly<Record<string, { readonly sha256: string; readonly bytes: number }>>;
}
const LOCK = JSON.parse(readFileSync(LOCK_PATH, "utf8")) as Lock;

/** Manifest key to the lock entry that pins its content. */
const LOCKED_ASSETS: ReadonlyArray<{ readonly key: string; readonly sha256: string; readonly bytes: number }> = [
  { key: "tree-sitter/web-tree-sitter.wasm", ...(LOCK.runtime.files["web-tree-sitter.wasm"] as { sha256: string; bytes: number }) },
  ...(["java", "kotlin", "php"] as const).map((id) => ({
    key: `tree-sitter/tree-sitter-${id}.wasm`,
    ...(LOCK.grammars[id] as { sha256: string; bytes: number }),
  })),
];
const WORKER_BUNDLE_KEY = "tree-sitter-worker.mjs";
const NEW_MANIFEST_KEYS = [WORKER_BUNDLE_KEY, ...LOCKED_ASSETS.map((asset) => asset.key)];

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function runBuild(): void {
  execFileSync(process.execPath, [BUILD_SCRIPT], { cwd: MCP_SERVER_DIR, stdio: ["ignore", "pipe", "pipe"] });
}

function readManifest(): Record<string, string> {
  return (JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as { files: Record<string, string> }).files;
}

function toPath(root: string, key: string): string {
  return path.join(root, ...key.split("/"));
}

const tempDirs: string[] = [];

beforeAll(() => {
  runBuild();
}, 180_000);

afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("bundle manifest records the tree-sitter worker", () => {
  it("lists the worker bundle and the four assets, and the assets carry the hashes the grammar lock pins", () => {
    const files = readManifest();
    for (const key of NEW_MANIFEST_KEYS) {
      expect(files[key], `${key} is not in bundle-manifest.json`).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const asset of LOCKED_ASSETS) {
      expect(files[asset.key], asset.key).toBe(asset.sha256);
      expect(statSync(toPath(DIST_DIR, asset.key)).size, `${asset.key} size`).toBe(asset.bytes);
    }
    expect(files[WORKER_BUNDLE_KEY]).toBe(sha256(toPath(DIST_DIR, WORKER_BUNDLE_KEY)));
  });

  it("has exactly 41 entries: the 36 earlier ones plus the five new ones", () => {
    const keys = Object.keys(readManifest());
    expect(keys).toHaveLength(41);
    expect(keys.filter((key) => NEW_MANIFEST_KEYS.includes(key))).toHaveLength(5);
  });

  it("lists nothing else under tree-sitter/ and puts no file there that the manifest omits", () => {
    const keys = Object.keys(readManifest()).filter((key) => key.startsWith("tree-sitter/"));
    const pinned = LOCKED_ASSETS.map((asset) => asset.key).sort();
    expect(keys.sort()).toEqual(pinned);
    // The directories themselves hold exactly those files: no leftover temporary file, no obsolete grammar.
    for (const root of [DIST_DIR, ANTIGRAVITY_SCRIPTS_DIR]) {
      const onDisk = readdirSync(path.join(root, "tree-sitter"), { withFileTypes: true });
      expect(onDisk.every((entry) => entry.isFile())).toBe(true);
      expect(onDisk.map((entry) => `tree-sitter/${entry.name}`).sort()).toEqual(pinned);
    }
  });

  it("removes a leftover temporary file, an obsolete grammar and a nested directory from tree-sitter/ when it builds", () => {
    const strays = ["tree-sitter-kotlin.wasm.tmp-1234-1-abcdef", "tree-sitter-ruby.wasm"];
    for (const root of [DIST_DIR, ANTIGRAVITY_SCRIPTS_DIR]) {
      for (const name of strays) writeFileSync(path.join(root, "tree-sitter", name), "left behind");
      mkdirSync(path.join(root, "tree-sitter", "nested"), { recursive: true });
      writeFileSync(path.join(root, "tree-sitter", "nested", "payload.bin"), "unhashed");
    }
    runBuild();
    const pinned = LOCKED_ASSETS.map((asset) => asset.key.slice("tree-sitter/".length)).sort();
    for (const root of [DIST_DIR, ANTIGRAVITY_SCRIPTS_DIR]) {
      expect(readdirSync(path.join(root, "tree-sitter")).sort()).toEqual(pinned);
    }
  }, 180_000);
});

describe("bundle build is deterministic", () => {
  it("two consecutive builds are byte-identical (worker bundle, assets, manifest and server bundle)", () => {
    const tracked = [...NEW_MANIFEST_KEYS, "mcp-server.mjs", "index-worker.mjs", "bundle-manifest.json"];
    const before = tracked.map((key) => sha256(toPath(DIST_DIR, key)));
    runBuild();
    const after = tracked.map((key) => sha256(toPath(DIST_DIR, key)));
    expect(after).toEqual(before);
  }, 180_000);
});

describe("Antigravity staging", () => {
  it("holds the same worker bundle, assets and manifest as dist, byte for byte", () => {
    for (const key of [...NEW_MANIFEST_KEYS, "bundle-manifest.json"]) {
      expect(existsSync(toPath(ANTIGRAVITY_SCRIPTS_DIR, key)), `${key} was not staged`).toBe(true);
      expect(sha256(toPath(ANTIGRAVITY_SCRIPTS_DIR, key)), key).toBe(sha256(toPath(DIST_DIR, key)));
    }
  });
});

/** A copy of the bundle files outside the monorepo, optionally without the assets directory. */
function cloneBundle(options: { readonly withAssets: boolean }): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-bundle-jvm-php-")));
  tempDirs.push(root);
  const clone = path.join(root, "clone");
  mkdirSync(clone, { recursive: true });
  cpSync(path.join(DIST_DIR, WORKER_BUNDLE_KEY), path.join(clone, WORKER_BUNDLE_KEY));
  if (options.withAssets) cpSync(path.join(DIST_DIR, "tree-sitter"), path.join(clone, "tree-sitter"), { recursive: true });
  return clone;
}

interface WorkerResponse {
  readonly status?: string;
  readonly nodes?: ReadonlyArray<{ readonly kind: string; readonly qualifiedName: string }>;
  readonly edges?: ReadonlyArray<{ readonly kind: string }>;
  readonly error?: { readonly code?: string };
}

/** Starts the bundle with the command line the host adapter uses and answers one analyze request. */
function analyzeWithBundle(bundleDir: string, language: TreeSitterLanguage, workspaceRoot: string): Promise<WorkerResponse> {
  const relative = Object.keys(PROBE_WORKSPACE_FILES).find((file) => LANGUAGE_EXTENSIONS[language].some((ext) => file.endsWith(ext)));
  if (relative === undefined) throw new Error(`no probe file for ${language}`);
  const workerPath = path.join(bundleDir, WORKER_BUNDLE_KEY);
  const { command, args } = workerCommandLine(language, workerPath);
  const request = {
    id: "layout-check",
    type: "analyze",
    protocolVersion: "1",
    language,
    files: [{ path: relative, content: readFileSync(path.join(workspaceRoot, ...relative.split("/")), "utf8") }],
    deadlineMs: 60_000,
  };
  return new Promise<WorkerResponse>((resolve, reject) => {
    const child = spawn(command, [...args], { cwd: bundleDir, shell: false, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", () => {
      const line = stdout.split("\n").find((candidate) => candidate.trim().length > 0);
      if (line === undefined) reject(new Error(`the worker answered nothing; stderr=${stderr}`));
      else resolve(JSON.parse(line) as WorkerResponse);
    });
    child.stdin.end(`${JSON.stringify(request)}\n`);
  });
}

const LANGUAGE_EXTENSIONS: Readonly<Record<TreeSitterLanguage, readonly string[]>> = {
  java: [".java"],
  kotlin: [".kt"],
  php: [".php"],
};
const LANGUAGES: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

function expectFacts(response: WorkerResponse, language: TreeSitterLanguage): void {
  const names = PROBE_SYMBOLS[language];
  expect(response.status, `${language}: ${JSON.stringify(response.error)}`).toBe("ready");
  const nodes = response.nodes ?? [];
  expect(nodes.some((node) => node.kind === "Class" && node.qualifiedName.endsWith(names.type))).toBe(true);
  expect(nodes.some((node) => node.kind === "Method" && node.qualifiedName.endsWith(names.member))).toBe(true);
  expect((response.edges ?? []).some((edge) => edge.kind === "CALLS")).toBe(true);
}

describe("the shipped worker bundle runs from each layout with the host's command line (permission model, assets next to the bundle)", () => {
  const layouts: ReadonlyArray<readonly [string, () => string]> = [
    ["dist", () => DIST_DIR],
    ["the Antigravity plugin directory", () => ANTIGRAVITY_SCRIPTS_DIR],
    ["a copy outside the monorepo", () => cloneBundle({ withAssets: true })],
  ];
  for (const [label, locate] of layouts) {
    it(`${label}: Java, Kotlin and PHP return symbols and CALLS edges, not a fallback`, async () => {
      const bundleDir = realpathSync.native(locate());
      const workspace = createProbeWorkspace();
      try {
        for (const language of LANGUAGES) expectFacts(await analyzeWithBundle(bundleDir, language, workspace), language);
      } finally {
        removeProbeWorkspace(workspace);
      }
    }, 120_000);
  }

  it("control: without the assets directory the worker reports an integrity error instead of analysing", async () => {
    const bundleDir = cloneBundle({ withAssets: false });
    const workspace = createProbeWorkspace();
    try {
      const response = await analyzeWithBundle(bundleDir, "java", workspace);
      expect(response.status).toBe("error");
      expect(response.error?.code).toBe("GRAMMAR_INTEGRITY_FAILED");
    } finally {
      removeProbeWorkspace(workspace);
    }
  }, 60_000);
});
