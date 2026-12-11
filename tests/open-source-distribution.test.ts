import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

import {
  CAUSORYN_TOOL_ERROR_CODES,
  CORE_TOOL_NAMES,
  INSIGHTS_TOOL_NAMES,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_NAMES,
  WIKI_TOOL_NAMES,
} from "@causoryn/mcp-server";

import {
  codexServerEnv,
  codexSpawnForm,
  openStdioSession,
  resolveCodexPluginCommand,
  type CodexManifestEntry,
} from "./helpers/codex-plugin-launch.js";
import {
  PROBE_SYMBOLS,
  createProbeWorkspace,
  probeRootArgs,
  probeWorkspace,
  removeProbeWorkspace,
  type ProbeLanguage,
} from "./helpers/jvm-php-workspace-probe.js";

/**
 * K-021 Açık Kaynak Çoklu-Host Dağıtım Sözleşme ve Uçtan Uca Paket Testi.
 *
 * Kapsam:
 * 1. Kanonik `skills/{causoryn,map-system,preflight-change,verify-change}/SKILL.md`
 *    YAML frontmatter + ADR-010 `TOOL_NAMES` dürüstlüğü + `map-system` derin sözleşmesi.
 * 2. Repo kökü (7 manifest) + `packages/causoryn` paket içi (6 manifest) 4-host
 *    pazaryeri şemaları, `0.1.0` sürüm eşliği ve sıfır kimlik-bilgisi kalıbı.
 * 3. `packages/causoryn/README.md`: 29 `TOOL_NAMES`, 21 hata kodu (15 aktif
 *    `CAUSORYN_TOOL_ERROR_CODES` + 6 TŞ §10.1 rezerve kod), `Node.js >= 24`,
 *    salt-okunur garanti, 4 host (`Antigravity`, `Claude Code`, `Codex`,
 *    `ZCode (GLM)`) için hem `npx causoryn setup` hem yerel pazaryeri kurulumu.
 * 4. `build-package.mjs` sahneleme bütünlüğü + gerçek `npm pack` `.tgz` arşivinden
 *    izole `os.tmpdir()` dizininde `setup`, `doctor --json`, `plugin-mcp-launcher.mjs`
 *    ve `causoryn.mjs mcp` saf JSON-RPC `stdio` el sıkışması.
 */

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PKG_DIR = path.join(REPO_ROOT, "packages", "causoryn");
const MCP_SERVER_BUNDLE = path.join(REPO_ROOT, "packages", "mcp-server", "dist", "mcp-server.mjs");

const DOLLAR_BRACE = "$" + "{";
const CLAUDE_PLUGIN_ROOT_TOKEN = DOLLAR_BRACE + "CLAUDE_PLUGIN_ROOT}";
const ZCODE_PLUGIN_ROOT_TOKEN = DOLLAR_BRACE + "ZCODE_PLUGIN_ROOT}";
const ZCODE_PROJECT_DIR_TOKEN = DOLLAR_BRACE + "ZCODE_PROJECT_DIR}";
/** Antigravity expands this token to the plugin directory in a plugin's mcp_config.json. */
const ANTIGRAVITY_PLUGIN_ROOT_TOKEN = DOLLAR_BRACE + "PLUGIN_ROOT}";
/** Antigravity expands this token to the plugin's writable data directory outside any workspace. */
const ANTIGRAVITY_PLUGIN_DATA_TOKEN = DOLLAR_BRACE + "PLUGIN_DATA}";

const CREDENTIAL_PATTERN =
  /(api[_-]?key|secret|token|password|credential|bearer|private[_-]?key)/i;

const BACKTICK_CAUSORYN_TOOL = /`(causoryn_[a-z0-9_]+)`/g;

// WP4 registered WIKI_REVISION_NOT_AVAILABLE and WIKI_NOTE_CONFLICT in
// CAUSORYN_TOOL_ERROR_CODES, so the spec-listed names now overlap: the pin
// counts the DISTINCT codes (still exactly 21; the toHaveLength(21) check
// below is unchanged).
const ALL_21_ERROR_CODES: readonly string[] = [
  ...new Set([
    ...CAUSORYN_TOOL_ERROR_CODES,
    "UNRESOLVED_FLOW",
    "STALE_PREFLIGHT",
    "CANCELLED",
    "WIKI_REVISION_NOT_AVAILABLE",
    "WIKI_BROKEN_LINK",
    "WIKI_NOTE_CONFLICT",
  ]),
];

const ALLOWED_ANTIGRAVITY_PLUGIN_KEYS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "logo",
  "suggestedPrompts",
  "displayName",
  "version",
  "author",
  "homepage",
  "repository",
  "disabled",
]);

const EXPECTED_SKILLS = [
  "causoryn",
  "map-system",
  "preflight-change",
  "verify-change",
  "architecture-blueprint",
] as const;

/** The runtime wasm and the three vendored grammars the tree-sitter worker loads from dist/tree-sitter/. */
const TREE_SITTER_ASSET_FILES = [
  "web-tree-sitter.wasm",
  "tree-sitter-java.wasm",
  "tree-sitter-kotlin.wasm",
  "tree-sitter-php.wasm",
] as const;

/**
 * The published causoryn@0.5.3 tarball, measured before the Java, Kotlin and PHP worker was added.
 * The total is only logged: a tree can carry other changes since 0.5.3 (native workers, host code),
 * so the budget below applies to the files this feature adds, which are measured on their own.
 */
const BASELINE_PACKED_BYTES = 17_695_539;
const BASELINE_UNPACKED_BYTES = 57_577_580;
/** What the worker bundle and its four wasm files may add: under 1.0 MB packed (gzip) and 6.5 MB unpacked. */
const MAX_PACKED_GROWTH_BYTES = 1_000_000;
const MAX_UNPACKED_GROWTH_BYTES = 6_500_000;

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `causoryn-dist-${prefix}-`));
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

function readJsonObject(absPath: string): Record<string, unknown> {
  expect(existsSync(absPath), `eksik JSON dosyası: ${absPath}`).toBe(true);
  const raw = readFileSync(absPath, "utf8");
  expect(
    CREDENTIAL_PATTERN.test(raw),
    `manifest yasaklı kimlik bilgisi kalıbı içeriyor: ${absPath}`,
  ).toBe(false);
  const parsed: unknown = JSON.parse(raw);
  expect(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)).toBe(true);
  return parsed as Record<string, unknown>;
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** Mode of every regular file in a `.tgz`, by entry name, read from its tar headers (ustar and pax `path`). */
function tarEntryModes(tgzPath: string): Map<string, number> {
  const tar = gunzipSync(readFileSync(tgzPath));
  const modes = new Map<string, number>();
  let offset = 0;
  let paxPath: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number): string =>
      header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const prefix = field(345, 155);
    const name = paxPath ?? (prefix.length > 0 ? `${prefix}/${field(0, 100)}` : field(0, 100));
    paxPath = undefined;
    if (type === "x") {
      paxPath = /\d+ path=([^\n]*)\n/.exec(tar.subarray(offset + 512, offset + 512 + size).toString("utf8"))?.[1];
    } else if (type === "0" || type === "") {
      modes.set(name, Number.parseInt(field(100, 8).trim() || "0", 8));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return modes;
}

function isCausorynPackageAlreadyStaged(): boolean {
  const srcManifestPath = path.join(
    REPO_ROOT,
    "packages",
    "mcp-server",
    "dist",
    "bundle-manifest.json",
  );
  const stagedBundlePath = path.join(PKG_DIR, "dist", "mcp-server.mjs");
  const stagedManifestPath = path.join(PKG_DIR, "dist", "bundle-manifest.json");
  const requiredPaths = [
    srcManifestPath,
    stagedBundlePath,
    stagedManifestPath,
    path.join(PKG_DIR, "dist", "mcp-server.mjs.LEGAL.txt"),
    path.join(PKG_DIR, "dist", "node_modules", "better-sqlite3", "package.json"),
    path.join(PKG_DIR, "dist", "node_modules", "better-sqlite3", "LICENSE"),
    path.join(PKG_DIR, "dist", "typescript-lib", "lib.es2022.full.d.ts"),
    path.join(PKG_DIR, "dist", "tree-sitter-worker.mjs"),
    ...TREE_SITTER_ASSET_FILES.map((name) => path.join(PKG_DIR, "dist", "tree-sitter", name)),
    path.join(PKG_DIR, "native", "python-worker", "worker.py"),
    path.join(PKG_DIR, "native", "roslyn-worker", "Causoryn.RoslynWorker.dll"),
    path.join(PKG_DIR, "native", "roslyn-worker", "Microsoft.CodeAnalysis.CSharp.dll"),
    path.join(PKG_DIR, "skills", "causoryn", "SKILL.md"),
    path.join(PKG_DIR, "LICENSE"),
    path.join(PKG_DIR, "THIRD-PARTY-NOTICES.md"),
    path.join(PKG_DIR, "licenses", "Apache-2.0.txt"),
    path.join(PKG_DIR, "licenses", "TypeScript-ThirdPartyNoticeText.txt"),
    path.join(PKG_DIR, "licenses", "better-sqlite3-LICENSE.txt"),
  ];
  for (const req of requiredPaths) {
    if (!existsSync(req)) {
      return false;
    }
  }
  try {
    const srcManifest = JSON.parse(readFileSync(srcManifestPath, "utf8")) as {
      files?: Record<string, string>;
    };
    const stagedManifest = JSON.parse(readFileSync(stagedManifestPath, "utf8")) as {
      files?: Record<string, string>;
    };
    const expectedSqlitePkgSha = srcManifest.files?.["node_modules/better-sqlite3/package.json"];
    const stagedBundleSha = stagedManifest.files?.["mcp-server.mjs"];
    if (
      typeof expectedSqlitePkgSha !== "string" ||
      typeof stagedBundleSha !== "string" ||
      stagedBundleSha.length !== 64
    ) {
      return false;
    }
    if (
      stagedManifest.files?.["node_modules/better-sqlite3/package.json"] !== expectedSqlitePkgSha
    ) {
      return false;
    }
    return sha256File(stagedBundlePath) === stagedBundleSha.toLowerCase();
  } catch {
    return false;
  }
}

function ensureCausorynPackageStaged(): void {
  if (isCausorynPackageAlreadyStaged()) {
    return;
  }
  execFileSync(process.execPath, [path.join(PKG_DIR, "scripts", "build-package.mjs")], {
    cwd: PKG_DIR,
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function listAllFilesRelative(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(path.relative(rootDir, full).replace(/\\/g, "/"));
      }
    }
  };
  walk(rootDir);
  return results.sort();
}

function snapshotDirectoryState(rootDir: string): string[] {
  const entries: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        entries.push(`d:${rel}`);
        walk(full);
      } else if (entry.isFile()) {
        entries.push(`f:${rel}:${sha256File(full)}`);
      }
    }
  };
  walk(rootDir);
  return entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function packAndUnpackCausorynTarball(sandbox: string): string {
  ensureCausorynPackageStaged();
  const packDest = path.join(sandbox, "pack-out");
  const unpackRoot = path.join(sandbox, "unpacked");
  mkdirSync(packDest, { recursive: true });
  mkdirSync(unpackRoot, { recursive: true });

  const bundledNpmCli = path.join(
    path.dirname(process.execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  const packCommand = existsSync(bundledNpmCli) ? process.execPath : "npm";
  const packArgs = existsSync(bundledNpmCli)
    ? [bundledNpmCli, "pack", "--pack-destination", packDest]
    : ["pack", "--pack-destination", packDest];
  const packStdout = execFileSync(packCommand, packArgs, {
    cwd: PKG_DIR,
    shell: false,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tgzName = packStdout
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.endsWith(".tgz"))
    .pop();
  expect(tgzName).toBeDefined();

  const tgzPath = path.join(packDest, tgzName ?? `causoryn-${SERVER_VERSION}.tgz`);
  execFileSync("tar", ["-xzf", tgzPath, "-C", unpackRoot], {
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
  });

  return path.join(unpackRoot, "package");
}

interface JsonRpcLine {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

async function runStdioSequence(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  requests: ReadonlyArray<Record<string, unknown>>,
  responseTimeoutMs = 30_000,
): Promise<{
  readonly stdoutLines: readonly string[];
  readonly responses: ReadonlyMap<number, JsonRpcLine>;
}> {
  const child: ChildProcess = spawn(command, [...args], {
    cwd,
    env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stdoutLines: string[] = [];
  const stderrChunks: string[] = [];
  const responses = new Map<number, JsonRpcLine>();
  const waiters = new Map<number, (msg: JsonRpcLine) => void>();

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrChunks.push(chunk);
  });

  child.stdout?.setEncoding("utf8");
  let buffer = "";
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
      if (line.length === 0) continue;
      stdoutLines.push(line);
      const parsed = JSON.parse(line) as JsonRpcLine;
      if (typeof parsed.id === "number") {
        responses.set(parsed.id, parsed);
        if (waiters.has(parsed.id)) {
          waiters.get(parsed.id)?.(parsed);
          waiters.delete(parsed.id);
        }
      }
    }
  });

  const closePromise = new Promise<void>((resolve) => {
    child.on("close", () => resolve());
  });

  const pendingById = new Map<number, Promise<JsonRpcLine>>();
  const waitForId = (id: number): Promise<JsonRpcLine> => {
    const cached = pendingById.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const existing = responses.get(id);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    const promise = new Promise<JsonRpcLine>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `JSON-RPC id=${String(id)} zaman aşımı. stderr=${stderrChunks.join("")}`,
          ),
        );
      }, responseTimeoutMs);
      waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    pendingById.set(id, promise);
    return promise;
  };

  try {
    const expectedIds = requests
      .map((req) => req["id"])
      .filter((id): id is number => typeof id === "number");
    const responsePromises = expectedIds.map((id) => waitForId(id));

    for (const req of requests) {
      child.stdin?.write(`${JSON.stringify(req)}\n`);
      if (typeof req["id"] === "number") {
        await waitForId(req["id"]);
      }
    }

    await Promise.all(responsePromises);
    child.stdin?.end();
    await closePromise;
    return { stdoutLines, responses };
  } catch (error) {
    child.kill("SIGKILL");
    throw error;
  }
}

async function runStdioHandshake(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly stdoutLines: readonly string[];
  readonly responses: ReadonlyMap<number, JsonRpcLine>;
}> {
  return runStdioSequence(command, args, cwd, env, [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "causoryn-dist-test", version: "0.1.0" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "causoryn_status", arguments: {} },
    },
  ]);
}

describe("1. Canonical skills/ (YAML frontmatter + ADR-010 tool honesty)", () => {
  // WIKI_TOOL_NAMES adds the wiki-profile-only writer (causoryn_wiki_annotate,
  // WP4): it is a really registered tool, so a skill may name it (honestly,
  // as a wiki-profile tool); a phantom name still fails this check.
  // The insights tools are published but kept out of the legacy TOOL_NAMES list.
  const knownTools = new Set<string>([
    ...TOOL_NAMES,
    ...CORE_TOOL_NAMES,
    ...WIKI_TOOL_NAMES,
    ...INSIGHTS_TOOL_NAMES,
  ]);

  it("ships all 5 canonical skills with valid frontmatter and strictly real published tools", () => {
    for (const skillName of EXPECTED_SKILLS) {
      const skillPath = path.join(REPO_ROOT, "skills", skillName, "SKILL.md");
      expect(existsSync(skillPath), `eksik skill: ${skillPath}`).toBe(true);
      const content = readFileSync(skillPath, "utf8");
      expect(content.startsWith("---\n") || content.startsWith("---\r\n")).toBe(true);
      const closingIdx = content.indexOf("\n---", 3);
      expect(closingIdx).toBeGreaterThan(3);

      const frontmatter = content.slice(3, closingIdx);
      expect(new RegExp(`^name:\\s*${skillName}\\s*$`, "m").test(frontmatter)).toBe(true);
      expect(/^description:\s*\S+/m.test(frontmatter)).toBe(true);

      const referencedTools = [...content.matchAll(BACKTICK_CAUSORYN_TOOL)].map(
        (m) => m[1] ?? "",
      );
      expect(referencedTools.length).toBeGreaterThan(0);
      for (const tool of referencedTools) {
        expect(knownTools.has(tool), `${skillName}/SKILL.md sahte araç anıyor: ${tool}`).toBe(
          true,
        );
      }
    }
  });

  it("preserves full argument, envelope, L4, and error-code contract in skills/map-system/SKILL.md", () => {
    const mapSkill = readFileSync(
      path.join(REPO_ROOT, "skills", "map-system", "SKILL.md"),
      "utf8",
    );
    const requiredTokens = [
      "causoryn_map_system",
      "level",
      "filters",
      "maxNodes",
      "cursor",
      "L4",
      "nextCursor",
      "status",
      "WORKSPACE_NOT_AUTHORIZED",
      "INDEX_NOT_READY",
      "INVALID_ARGUMENT",
      "LIMIT_EXCEEDED",
    ];
    for (const required of requiredTokens) {
      expect(mapSkill, `map-system eksik terim: ${required}`).toContain(required);
    }
  });

  it("preserves Host-LLM visual architecture synthesis protocol in skills/architecture-blueprint/SKILL.md", () => {
    const blueprintSkill = readFileSync(
      path.join(REPO_ROOT, "skills", "architecture-blueprint", "SKILL.md"),
      "utf8",
    );
    const requiredTokens = [
      "causoryn_status",
      "causoryn_map_system",
      '"profile": "onboarding"',
      "causoryn_export_documentation",
      "architectureSummary.moduleIds",
      "annotations",
      "interactive",
      "EXPORT_NOT_ALLOWED",
      "INVALID_ARGUMENT",
    ];
    for (const required of requiredTokens) {
      expect(blueprintSkill, `architecture-blueprint eksik terim: ${required}`).toContain(required);
    }
  });

  it("exposes bilingual natural-language triggers and Host-LLM non-refusal guidance without requiring users to name skills (K-026)", () => {
    const blueprintSkill = readFileSync(
      path.join(REPO_ROOT, "skills", "architecture-blueprint", "SKILL.md"),
      "utf8",
    );
    const bpEnd = blueprintSkill.indexOf("\n---", 3);
    expect(bpEnd).toBeGreaterThan(3);
    const bpFrontmatter = blueprintSkill.slice(3, bpEnd);

    for (const trigger of [
      "architecture diagram",
      "interactive architecture portal",
      "system blueprint",
      "visual onboarding guide",
      "mimari diyagram",
      "görsel mimari harita",
      "etkileşimli mimari portal",
      "sistem haritası",
    ]) {
      expect(
        bpFrontmatter.toLowerCase(),
        `architecture-blueprint frontmatter eksik doğal dil tetikleyicisi: ${trigger}`,
      ).toContain(trigger.toLowerCase());
    }
    expect(blueprintSkill).toMatch(/Never refuse because Causoryn is LLM-free/i);
    expect(blueprintSkill).toMatch(/YOU are the host LLM/i);
    expect(blueprintSkill).toContain("causoryn-architecture-interactive.html");
    expect(blueprintSkill).toContain("<slug>-<hash12>/exports");
    expect(blueprintSkill).not.toMatch(/call `causoryn_get_capabilities` if unsure/i);
    expect(blueprintSkill).toMatch(/keyFiles[^\n]*belonging to that module/i);

    const causorynSkill = readFileSync(
      path.join(REPO_ROOT, "skills", "causoryn", "SKILL.md"),
      "utf8",
    );
    const cEnd = causorynSkill.indexOf("\n---", 3);
    expect(cEnd).toBeGreaterThan(3);
    const cFrontmatter = causorynSkill.slice(3, cEnd);
    expect(cFrontmatter).toMatch(/architecture diagram|interactive architecture portal|visual architecture/i);
    expect(causorynSkill).toContain("architecture-blueprint");
    expect(causorynSkill).toContain("causoryn-architecture-interactive.html");
    expect(causorynSkill).toContain("deferAutoIndex");
    expect(causorynSkill).toMatch(/tsconfig|jsconfig/i);
    expect(causorynSkill).toContain("nextCursor, error");

    const mapSkill = readFileSync(
      path.join(REPO_ROOT, "skills", "map-system", "SKILL.md"),
      "utf8",
    );
    expect(mapSkill).toMatch(/L3[^\n]*Test/);
    expect(mapSkill).toContain("nextCursor, error");

    const zcodeMapSkill = readFileSync(
      path.join(REPO_ROOT, "integrations", "zcode", "causoryn", "skills", "map-system", "SKILL.md"),
      "utf8",
    );
    expect(zcodeMapSkill).not.toContain("Faz A");
    expect(zcodeMapSkill).toContain("architecture-blueprint");
    expect(zcodeMapSkill).toContain("causoryn_trace");
    expect(zcodeMapSkill).not.toContain("causoryn_trace_execution");
    expect(zcodeMapSkill).toMatch(/L3[^\n]*Test/);
    expect(zcodeMapSkill).toContain("nextCursor, error");
  });
});

describe("2. Repo-root & packages/causoryn 4-host manifests (0.6.0 parity + zero credentials)", () => {
  it("validates ZCode, Claude Code, Codex, Antigravity, and MCP Registry root manifests", () => {
    expect(SERVER_VERSION).toBe("0.6.0");

    const pkgJson = readJsonObject(path.join(PKG_DIR, "package.json"));
    expect(pkgJson["version"]).toBe("0.6.0");

    const zcodeMkt = readJsonObject(path.join(REPO_ROOT, "marketplace.json"));
    expect(zcodeMkt["name"]).toBe("causoryn");
    const zcodePlugins = zcodeMkt["plugins"] as Array<Record<string, unknown>>;
    expect(zcodePlugins).toHaveLength(1);
    expect(zcodePlugins[0]?.["name"]).toBe("causoryn");
    expect(zcodePlugins[0]?.["version"]).toBe(SERVER_VERSION);
    expect(zcodePlugins[0]?.["category"]).toBe("developer-tools");
    expect(zcodePlugins[0]?.["license"]).toBe("MIT");
    expect(zcodePlugins[0]?.["source"]).toEqual({
      source: "npm",
      package: "causoryn",
      version: "0.6.0",
    });

    const claudeMkt = readJsonObject(
      path.join(REPO_ROOT, ".claude-plugin", "marketplace.json"),
    );
    expect(claudeMkt["$schema"]).toBe(
      "https://anthropic.com/claude-code/marketplace.schema.json",
    );
    const claudePlugins = claudeMkt["plugins"] as Array<Record<string, unknown>>;
    expect(claudePlugins[0]?.["source"]).toEqual({
      source: "npm",
      package: "causoryn",
      version: "0.6.0",
    });

    const codexMkt = readJsonObject(
      path.join(REPO_ROOT, ".agents", "plugins", "marketplace.json"),
    );
    expect(codexMkt["interface"]).toBeDefined();
    const codexPlugins = codexMkt["plugins"] as Array<Record<string, unknown>>;
    expect(codexPlugins[0]?.["source"]).toEqual({
      source: "npm",
      package: "causoryn",
      version: "0.6.0",
    });
    expect(codexPlugins[0]?.["policy"]).toEqual({
      installation: "AVAILABLE",
      authentication: "ON_INSTALL",
    });

    const rootAgyPlugin = readJsonObject(path.join(REPO_ROOT, "plugin.json"));
    expect(rootAgyPlugin["$schema"]).toBeUndefined();
    for (const key of Object.keys(rootAgyPlugin)) {
      expect(ALLOWED_ANTIGRAVITY_PLUGIN_KEYS.has(key), `yasak plugin.json alanı: ${key}`).toBe(
        true,
      );
    }
    expect(rootAgyPlugin["version"]).toBe(SERVER_VERSION);

    // The root launcher (joined to the plugin root by Antigravity; never a
    // PATH lookup from Antigravity's directory) enters the plugin root and
    // runs npx with --ignore-scripts and npm's prefix pinned to PLUGIN_DATA,
    // which it reads from the environment, so the analyzed project's .npmrc,
    // node_modules and node_modules/.bin never resolve the server
    // (tests/antigravity-root-launcher.test.ts,
    // tests/host-manifest-launch-safety.test.ts). Only constant arguments.
    const rootAgyMcp = readJsonObject(path.join(REPO_ROOT, "mcp_config.json"));
    const agyServers = rootAgyMcp["mcpServers"] as Record<string, Record<string, unknown>>;
    expect(agyServers["causoryn"]?.["command"]).toBe("scripts/causoryn-antigravity");
    expect(agyServers["causoryn"]?.["cwd"]).toBe(ANTIGRAVITY_PLUGIN_ROOT_TOKEN);
    expect(agyServers["causoryn"]?.["env"]).toBeUndefined();
    for (const launcher of ["causoryn-antigravity", "causoryn-antigravity.cmd"]) {
      const bytes = readFileSync(path.join(REPO_ROOT, "scripts", launcher));
      expect(bytes.includes(0x0d), `scripts/${launcher} contains CR bytes`).toBe(false);
      expect(bytes.toString("utf8")).toContain("--ignore-scripts --prefix");
    }
    expect(agyServers["causoryn"]?.["args"]).toEqual([
      "causoryn@0.6.0",
      "mcp",
      "--allow-cwd",
      "--auto-data-dir",
      "--client",
      "antigravity",
    ]);

    const rootMcp = readJsonObject(path.join(REPO_ROOT, "mcp.json"));
    const portableServers = rootMcp["mcpServers"] as Record<string, Record<string, unknown>>;
    expect(portableServers["causoryn"]?.["command"]).toBe("npx");
    expect(portableServers["causoryn"]?.["cwd"]).toBe(ANTIGRAVITY_PLUGIN_ROOT_TOKEN);
    expect(portableServers["causoryn"]?.["args"]).toEqual([
      "-y",
      "--ignore-scripts",
      "--prefix",
      ANTIGRAVITY_PLUGIN_DATA_TOKEN,
      "causoryn@0.6.0",
      "mcp",
      "--allow-cwd",
      "--auto-data-dir",
    ]);

    const serverJson = readJsonObject(path.join(REPO_ROOT, "server.json"));
    expect(serverJson["name"]).toBe("io.github.mrbekox/causoryn");
    expect(pkgJson["mcpName"]).toBe(serverJson["name"]);
    expect(serverJson["version"]).toBe("0.6.0");
    expect(serverJson["websiteUrl"]).toBe("https://github.com/MrBekoX/Causoryn");
    const serverPackages = serverJson["packages"] as Array<Record<string, unknown>>;
    expect(serverPackages).toHaveLength(1);
    expect(serverPackages[0]?.["version"]).toBe("0.6.0");
    expect(serverPackages[0]?.["registryBaseUrl"]).toBe("https://registry.npmjs.org");
    // F20: npm's prefix is pinned to the home directory, so the project's
    // .npmrc and node_modules are not read (tests/registry-npx-context.test.ts).
    expect(serverPackages[0]?.["runtimeArguments"]).toEqual([
      { type: "positional", value: "--ignore-scripts" },
      { type: "positional", value: "--prefix=~/" },
    ]);
    // F20: cmd.exe on Windows must not search the project directory for causoryn or node.
    expect(
      (serverPackages[0]?.["environmentVariables"] as Array<Record<string, unknown>> | undefined)?.map(
        ({ name, value }) => ({ name, value }),
      ),
    ).toEqual([{ name: "NoDefaultCurrentDirectoryInExePath", value: "1" }]);
    const pkgArgs = serverPackages[0]?.["packageArguments"] as Array<Record<string, unknown>>;
    expect(pkgArgs).toEqual([
      { type: "positional", value: "mcp" },
      { type: "positional", value: "--allow-cwd" },
      { type: "positional", value: "--auto-data-dir" },
    ]);
  });

  it("validates all 6 package-internal manifests in packages/causoryn/", () => {
    const zcodePlugin = readJsonObject(path.join(PKG_DIR, ".zcode-plugin", "plugin.json"));
    expect(zcodePlugin["version"]).toBe("0.6.0");
    expect(zcodePlugin["skills"]).toBe("skills");
    const zcodeServers = zcodePlugin["mcpServers"] as Record<string, Record<string, unknown>>;
    expect(zcodeServers["causoryn"]?.["command"]).toBe("node");
    // node starts in the plugin root; the launcher enters the project directory
    // itself, after which --allow-cwd applies its safety check to it.
    expect(zcodeServers["causoryn"]?.["cwd"]).toBe(ZCODE_PLUGIN_ROOT_TOKEN);
    expect(zcodeServers["causoryn"]?.["args"]).toEqual([
      `${ZCODE_PLUGIN_ROOT_TOKEN}/scripts/plugin-mcp-launcher.mjs`,
      "--expected-version",
      "0.6.0",
      "--project-dir",
      ZCODE_PROJECT_DIR_TOKEN,
      "--allow-cwd",
      "--auto-data-dir",
      "--client",
      "zcode",
    ]);

    const claudePlugin = readJsonObject(path.join(PKG_DIR, ".claude-plugin", "plugin.json"));
    expect(claudePlugin["version"]).toBe("0.6.0");
    const claudeServers = claudePlugin["mcpServers"] as Record<string, Record<string, unknown>>;
    expect(claudeServers["causoryn"]?.["command"]).toBe("node");
    expect(claudeServers["causoryn"]?.["args"]).toEqual([
      `${CLAUDE_PLUGIN_ROOT_TOKEN}/scripts/plugin-mcp-launcher.mjs`,
      "--expected-version",
      "0.6.0",
      "--project-dir",
      "${CLAUDE_PROJECT_DIR}",
      "--allow-cwd",
      "--auto-data-dir",
      "--client",
      "claude-code",
    ]);

    const codexPlugin = readJsonObject(path.join(PKG_DIR, ".codex-plugin", "plugin.json"));
    expect(codexPlugin["version"]).toBe("0.6.0");
    expect(codexPlugin["mcpServers"]).toBe("./.codex-plugin/mcp.json");
    expect(codexPlugin["skills"]).toBe("./skills");

    const codexMcp = readJsonObject(path.join(PKG_DIR, ".codex-plugin", "mcp.json"));
    const codexServers = codexMcp["mcpServers"] as Record<string, Record<string, unknown>>;
    // Codex expands no variables and resolves a bare command through PATH from
    // its own cwd, so the manifest runs the plugin-root launcher relative to
    // the plugin root ("cwd": "."; Windows picks the sibling .cmd through
    // PATHEXT). The server runs in the plugin root and takes the project from
    // the tool-call sandbox state, not from its cwd; no npx, no project npm
    // context (tests/host-manifest-launch-safety.test.ts pins the form).
    expect(codexServers["causoryn"]?.["command"]).toBe("./scripts/causoryn-plugin");
    expect(codexServers["causoryn"]?.["cwd"]).toBe(".");
    for (const launcher of ["causoryn-plugin", "causoryn-plugin.cmd"]) {
      expect(existsSync(path.join(PKG_DIR, "scripts", launcher)), `scripts/${launcher}`).toBe(true);
    }
    expect(codexServers["causoryn"]?.["env_vars"]).toEqual(["CODEX_HOME"]);
    // Keeps cmd.exe and libuv in the server from searching the current directory for a command.
    expect(codexServers["causoryn"]?.["env"]).toEqual({ NoDefaultCurrentDirectoryInExePath: "1" });
    expect(codexServers["causoryn"]?.["startup_timeout_sec"]).toBe(30);
    expect(codexServers["causoryn"]?.["args"]).toEqual([
      "--expected-version",
      "0.6.0",
      "--auto-data-dir",
      "--client",
      "codex",
      "--bind-codex-sandbox-cwd",
    ]);

    const pkgAgyPlugin = readJsonObject(path.join(PKG_DIR, "plugin.json"));
    expect(pkgAgyPlugin["$schema"]).toBeUndefined();
    for (const key of Object.keys(pkgAgyPlugin)) {
      expect(ALLOWED_ANTIGRAVITY_PLUGIN_KEYS.has(key)).toBe(true);
    }
    expect(pkgAgyPlugin["version"]).toBe("0.6.0");

    const pkgAgyMcp = readJsonObject(path.join(PKG_DIR, "mcp_config.json"));
    const pkgAgyServers = pkgAgyMcp["mcpServers"] as Record<string, Record<string, unknown>>;
    // Antigravity joins a relative command to the plugin root (no PATH
    // lookup; on Windows PATHEXT selects the sibling .cmd), and the launcher
    // enters the plugin root before it looks node up. Only constant
    // arguments: the .cmd launcher's %* is parsed by cmd.exe again.
    expect(pkgAgyServers["causoryn"]?.["command"]).toBe("scripts/causoryn-plugin");
    expect(pkgAgyServers["causoryn"]?.["cwd"]).toBe(ANTIGRAVITY_PLUGIN_ROOT_TOKEN);
    expect(pkgAgyServers["causoryn"]?.["env"]).toBeUndefined();
    expect(pkgAgyServers["causoryn"]?.["args"]).toEqual([
      "--expected-version",
      "0.6.0",
      "--allow-cwd",
      "--auto-data-dir",
      "--client",
      "antigravity",
    ]);
  });
});

describe("3. packages/causoryn/README.md (ADR-010 29 tools + 21 error codes + 4 hosts)", () => {
  it("documents all 29 TOOL_NAMES in backticks, all 21 error codes, Node.js >= 24, read-only guarantee, and 4 hosts", () => {
    const readmePath = path.join(PKG_DIR, "README.md");
    expect(existsSync(readmePath)).toBe(true);
    const readme = readFileSync(readmePath, "utf8");

    const backtickTools = [
      ...new Set([...readme.matchAll(BACKTICK_CAUSORYN_TOOL)].map((m) => m[1] ?? "")),
    ].sort();
    // The README documents the 29 legacy tools plus the wiki-profile-only
    // tool(s) that are not part of the legacy `full` catalog (WP4:
    // causoryn_wiki_annotate); the set must still match exactly.
    expect(backtickTools).toEqual([...new Set([...TOOL_NAMES, ...WIKI_TOOL_NAMES])].sort());

    expect(ALL_21_ERROR_CODES).toHaveLength(21);
    for (const errCode of ALL_21_ERROR_CODES) {
      expect(readme, `README eksik hata kodu: ${errCode}`).toContain(errCode);
    }

    expect(readme).toContain("Node.js >= 24");
    expect(readme).toMatch(/read-only/i);
    expect(readme).toContain("npx causoryn setup");
    for (const hostLabel of ["Antigravity", "Claude Code", "Codex", "ZCode (GLM)"]) {
      expect(readme, `README eksik host: ${hostLabel}`).toContain(hostLabel);
    }
    expect(readme).not.toMatch(/single[- ]file (distribution|bundle)/i);
  });
});

describe("4. build-package.mjs + isolated npm pack end-to-end verification", () => {
  const bundlePresent = existsSync(MCP_SERVER_BUNDLE);

  it("rejects manifest version drift fail-closed in verifyManifestVersionParity", async () => {
    const mod = (await import(
      pathToFileURL(path.join(PKG_DIR, "scripts", "build-package.mjs")).href
    )) as {
      verifyManifestVersionParity: (repoRoot: string, pkgDir: string) => string;
    };
    const sandbox = createTempDir("version-parity");
    const fakePkgDir = path.join(sandbox, "pkg");
    mkdirSync(path.join(fakePkgDir, ".claude-plugin"), { recursive: true });
    mkdirSync(path.join(fakePkgDir, ".zcode-plugin"), { recursive: true });
    mkdirSync(path.join(fakePkgDir, ".codex-plugin"), { recursive: true });

    const writeDrifted = (rel: string, obj: Record<string, unknown>): void => {
      const target = path.join(fakePkgDir, rel);
      const raw = JSON.stringify(obj, null, 2);
      rmSync(target, { force: true });
      execFileSync(
        process.execPath,
        [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1], process.argv[2], 'utf8')",
          target,
          raw,
        ],
        { shell: false },
      );
    };

    writeDrifted("package.json", { name: "causoryn", version: "0.9.9" });
    expect(() => mod.verifyManifestVersionParity(REPO_ROOT, fakePkgDir)).toThrow(/0\.6\.0/);
  });

  it("verifies every file in bundle-manifest.json via SHA-256 and recovers from torn reads before failing closed", async () => {
    const mod = (await import(
      pathToFileURL(path.join(PKG_DIR, "scripts", "build-package.mjs")).href
    )) as {
      stageVerifiedBundleArtifacts?: (options: {
        readonly mcpDistDir: string;
        readonly pkgDistDir: string;
        readonly maxRetries?: number;
        readonly retryDelayMs?: number;
      }) => { readonly verifiedFileCount: number; readonly bundleSha256: string };
    };
    expect(typeof mod.stageVerifiedBundleArtifacts).toBe("function");
    const stageVerified = mod.stageVerifiedBundleArtifacts!;

    const sandbox = createTempDir("bundle-sha-retry");
    const mcpDistDir = path.join(sandbox, "mcp-dist");
    const pkgDistDir = path.join(sandbox, "pkg-dist");
    const sqliteDir = path.join(mcpDistDir, "node_modules", "better-sqlite3");
    mkdirSync(path.join(sqliteDir, "lib"), { recursive: true });
    mkdirSync(pkgDistDir, { recursive: true });
    writeFileSync(path.join(pkgDistDir, "index.js"), "// keep bundled CLI output\n", "utf8");

    const finalBundleBody = "// deterministic esbuild bundle\n";
    const sqlitePkgBody = JSON.stringify({ name: "better-sqlite3", version: "12.0.0" });
    const sqliteIndexBody = "module.exports = {};\n";

    writeFileSync(path.join(sqliteDir, "package.json"), sqlitePkgBody, "utf8");
    writeFileSync(path.join(sqliteDir, "lib", "index.js"), sqliteIndexBody, "utf8");
    // Start with torn partial bundle content in mcpDistDir
    const bundleSrcPath = path.join(mcpDistDir, "mcp-server.mjs");
    writeFileSync(bundleSrcPath, "// torn partial write", "utf8");

    const shaOf = (text: string): string =>
      createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

    const manifestObj = {
      files: {
        "mcp-server.mjs": shaOf(finalBundleBody),
        "node_modules/better-sqlite3/package.json": shaOf(sqlitePkgBody),
        "node_modules/better-sqlite3/lib/index.js": shaOf(sqliteIndexBody),
      },
    };
    writeFileSync(
      path.join(mcpDistDir, "bundle-manifest.json"),
      `${JSON.stringify(manifestObj, null, 2)}\n`,
      "utf8",
    );

    // Spawn a real concurrent writer that heals mcp-server.mjs at ~80ms while Atomics.wait(300ms) pauses
    const healer = spawn(
      process.execPath,
      [
        "-e",
        "setTimeout(() => { require('node:fs').writeFileSync(process.argv[1], process.argv[2], 'utf8'); }, 80);",
        bundleSrcPath,
        finalBundleBody,
      ],
      { shell: false, stdio: "ignore" },
    );
    const healerDone = new Promise<void>((resolve) => {
      healer.on("close", () => resolve());
    });

    const verified = stageVerified({ mcpDistDir, pkgDistDir });
    await healerDone;

    expect(verified.verifiedFileCount).toBe(3);
    expect(verified.bundleSha256).toBe(shaOf(finalBundleBody));
    expect(readFileSync(path.join(pkgDistDir, "mcp-server.mjs"), "utf8")).toBe(finalBundleBody);
    expect(readFileSync(path.join(pkgDistDir, "index.js"), "utf8")).toBe("// keep bundled CLI output\n");

    // Persistent SHA-256 mismatch fails closed after exhausting all 5 retries and preserves bundled CLI output
    writeFileSync(bundleSrcPath, "// permanently corrupted\n", "utf8");
    expect(() =>
      stageVerified({
        mcpDistDir,
        pkgDistDir,
        maxRetries: 5,
        retryDelayMs: 5,
      }),
    ).toThrow(/SHA-256/);
    expect(existsSync(path.join(pkgDistDir, "mcp-server.mjs"))).toBe(false);
    expect(existsSync(path.join(pkgDistDir, "index.js"))).toBe(true);
  });

  it("bundles packages/causoryn dist/index.js self-contained with zero @causoryn/* runtime specifiers and dependencies: {}", async () => {
    const pkgManifest = readJsonObject(path.join(PKG_DIR, "package.json"));
    expect(pkgManifest["dependencies"]).toEqual({});

    const mod = (await import(
      pathToFileURL(path.join(PKG_DIR, "scripts", "build-package.mjs")).href
    )) as {
      bundleCausorynCliEntry?: (
        pkgDir?: string,
        options?: { readonly outfile?: string },
      ) => string;
    };
    expect(typeof mod.bundleCausorynCliEntry).toBe("function");

    const sandbox = createTempDir("cli-bundle-self-contained");
    const outFile = path.join(sandbox, "index.js");
    const bundledPath = mod.bundleCausorynCliEntry!(PKG_DIR, { outfile: outFile });
    expect(bundledPath).toBe(outFile);
    expect(existsSync(outFile)).toBe(true);

    const bundledSource = readFileSync(outFile, "utf8");
    expect(bundledSource.length).toBeGreaterThan(1_000);
    expect(bundledSource).not.toMatch(/\bfrom\s+["']@causoryn\//);
    expect(bundledSource).not.toMatch(/\bimport\s+["']@causoryn\//);
    expect(bundledSource).not.toMatch(/\bimport\s*\(\s*["']@causoryn\//);
    expect(bundledSource).not.toMatch(/\brequire\s*\(\s*["']@causoryn\//);
  });

  it.runIf(bundlePresent)(
    "stages package assets cleanly, packs a real .tgz archive, and passes isolated setup, doctor, and stdio MCP handshake",
    { timeout: 60_000 },
    async () => {
      const sandbox = createTempDir("npm-pack-e2e");
      const fakeHome = path.join(sandbox, "fake-home");
      const fakeCodexHome = path.join(fakeHome, ".codex");
      mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
      mkdirSync(fakeCodexHome, { recursive: true });

      const unpackedPkg = packAndUnpackCausorynTarball(sandbox);
      const files = listAllFilesRelative(unpackedPkg);

      const unpackedManifest = readJsonObject(path.join(unpackedPkg, "package.json"));
      expect(unpackedManifest["dependencies"]).toEqual({});
      expect(files).toContain("dist/index.js");
      expect(files).toContain("dist/index.d.ts");
      const unpackedCliJs = readFileSync(path.join(unpackedPkg, "dist", "index.js"), "utf8");
      expect(unpackedCliJs).not.toMatch(/\b(?:from|import|require)\s*\(?\s*["']@causoryn\//);
      // No module of our own in the tarball needs the private workspace packages, which
      // are not published: 0.5.1 and 0.5.2 shipped dist/cli.js and its unbundled tsc
      // siblings, and `node dist/cli.js` failed on `@causoryn/workspace/exec`.
      const privateImports = files.filter(
        (rel) =>
          /\.(?:c|m)?js$/.test(rel) &&
          !rel.startsWith("dist/node_modules/") &&
          /\b(?:from|import|require)\s*\(?\s*["']@causoryn\//.test(readFileSync(path.join(unpackedPkg, rel), "utf8")),
      );
      expect(privateImports).toEqual([]);

      expect(files).toContain("dist/mcp-server.mjs");
      expect(files).toContain("dist/mcp-server.mjs.LEGAL.txt");
      expect(files).toContain("dist/bundle-manifest.json");
      expect(files).toContain("dist/node_modules/better-sqlite3/package.json");
      expect(files).toContain("dist/node_modules/better-sqlite3/LICENSE");
      expect(files).toContain("dist/typescript-lib/lib.es2022.full.d.ts");
      expect(files).toContain("dist/tree-sitter-worker.mjs");
      for (const asset of TREE_SITTER_ASSET_FILES) expect(files).toContain(`dist/tree-sitter/${asset}`);
      expect(files).toContain("scripts/lib/node-version-guard.mjs");
      expect(files).toContain("scripts/lib/asset-root.mjs");
      expect(files).toContain("scripts/causoryn-plugin");
      expect(files).toContain("scripts/causoryn-plugin.cmd");
      expect(files).toContain("native/python-worker/worker.py");
      expect(files).toContain("native/go-worker/cmd/worker/main.go");
      expect(files).toContain("native/rust-worker/Cargo.toml");
      expect(files).toContain("native/roslyn-worker/Causoryn.RoslynWorker.csproj");
      expect(files).toContain("native/roslyn-worker/Causoryn.RoslynWorker.dll");
      expect(files).toContain("native/roslyn-worker/Causoryn.RoslynWorker.deps.json");
      expect(files).toContain("native/roslyn-worker/Causoryn.RoslynWorker.runtimeconfig.json");
      // Security finding F29: the shipped worker gives Roslyn's parallel-compile
      // threads the same 256 MB stack as its main loop.
      const roslynRuntimeConfig = JSON.parse(
        readFileSync(path.join(unpackedPkg, "native", "roslyn-worker", "Causoryn.RoslynWorker.runtimeconfig.json"), "utf8"),
      ) as { runtimeOptions?: { configProperties?: Record<string, unknown> } };
      expect(roslynRuntimeConfig.runtimeOptions?.configProperties?.["System.Threading.DefaultStackSize"]).toBe(268_435_456);
      expect(files).toContain("native/roslyn-worker/Microsoft.CodeAnalysis.dll");
      expect(files).toContain("native/roslyn-worker/Microsoft.CodeAnalysis.CSharp.dll");
      expect(files).toContain("skills/causoryn/SKILL.md");
      expect(files).toContain("skills/map-system/SKILL.md");
      expect(files).toContain("skills/preflight-change/SKILL.md");
      expect(files).toContain("skills/verify-change/SKILL.md");
      expect(files).toContain("skills/architecture-blueprint/SKILL.md");
      expect(files).toContain("LICENSE");
      expect(files).toContain("THIRD-PARTY-NOTICES.md");
      expect(files).toContain("licenses/Apache-2.0.txt");
      expect(files).toContain("licenses/TypeScript-ThirdPartyNoticeText.txt");
      expect(files).toContain("licenses/better-sqlite3-LICENSE.txt");

      // Excluded build artifacts, localized satellite DLLs, and sourcemaps must never leak into the npm tarball
      for (const rel of files) {
        expect(rel.includes("/target/")).toBe(false);
        expect(rel.includes("/obj/")).toBe(false);
        expect(rel.startsWith("native/roslyn-worker/bin/")).toBe(false);
        expect(rel.toLowerCase().endsWith(".resources.dll")).toBe(false);
        expect(rel.endsWith("test-build.lock")).toBe(false);
        expect(rel.includes("__pycache__")).toBe(false);
        expect(rel.endsWith(".pdb")).toBe(false);
        expect(rel.startsWith("dist/") && rel.endsWith(".map")).toBe(false);
        // No dot-directory/dot-file (local tool caches, VCS metadata) is
        // staged from the native worker sources:
        if (rel.startsWith("native/")) {
          expect(
            rel.split("/").some((segment) => segment.startsWith(".")),
            `${rel} is a dot-entry under native/`,
          ).toBe(false);
        }
      }

      // Pure LF line endings on executable scripts in the packed tarball
      for (const relScript of [
        "scripts/causoryn.cmd",
        "scripts/lib/windows-argv.mjs",
        "scripts/causoryn.mjs",
        "scripts/plugin-mcp-launcher.mjs",
        "scripts/lib/node-version-guard.mjs",
        "scripts/lib/asset-root.mjs",
        "scripts/causoryn-plugin",
        "scripts/causoryn-plugin.cmd",
      ]) {
        const scriptBytes = readFileSync(path.join(unpackedPkg, relScript));
        expect(scriptBytes.includes(0x0d), `${relScript} contains CR bytes in tarball`).toBe(false);
      }

      // The Codex plugin runs scripts/causoryn-plugin directly on POSIX, so its
      // tar header must carry the exec bit. npm keeps the file's mode, which
      // only a POSIX checkout has (git mode 100755); release packs on Linux.
      const packedModes = tarEntryModes(
        path.join(
          sandbox,
          "pack-out",
          readdirSync(path.join(sandbox, "pack-out")).find((name) => name.endsWith(".tgz")) ?? "",
        ),
      );
      expect(packedModes.has("package/scripts/causoryn-plugin")).toBe(true);
      if (process.platform !== "win32") {
        expect((packedModes.get("package/scripts/causoryn-plugin") ?? 0) & 0o111).toBe(0o111);
      }

      // Deterministic Release Roslyn DLL binary scan: zero local user paths or .pdb references
      const roslynDllBytes = readFileSync(
        path.join(unpackedPkg, "native", "roslyn-worker", "Causoryn.RoslynWorker.dll"),
      );
      const roslynLatin1 = roslynDllBytes.toString("latin1");
      const roslynUtf16 = roslynDllBytes.toString("utf16le");
      for (const forbiddenPattern of [/[A-Za-z]:\\Users\\/i, /\/Users\//, /\/home\//, /\.pdb\b/i]) {
        expect(forbiddenPattern.test(roslynLatin1)).toBe(false);
        expect(forbiddenPattern.test(roslynUtf16)).toBe(false);
      }

      // Third-party license notices verification
      const noticesContent = readFileSync(path.join(unpackedPkg, "THIRD-PARTY-NOTICES.md"), "utf8");
      for (const requiredAttribution of [
        "Apache License",
        "Gary Court",
        "Colin McDonnell",
        "Evgeny Poberezkin",
        "Joshua Wise",
        "Microsoft Corporation",
        "Eemeli Aro",
        "SQLite",
        "web-tree-sitter",
        "tree-sitter-java",
        "tree-sitter-kotlin",
        "tree-sitter-php",
        "Max Brunsfeld",
        "Ayman Nadeem",
        "Amaan Qureshi",
        "Josh Vera",
        // The MCP SDK v2 license file (Apache-2.0 with the MIT-licensed contributions) and the
        // copyright holder of the content-type module the SDK inlines.
        "Model Context Protocol",
        "Douglas Christopher Wilson",
      ]) {
        expect(noticesContent).toContain(requiredAttribution);
      }
      // The SDK packages are Apache-2.0 (v1 was MIT) and ship no NOTICE file, so the full
      // license text in the notices satisfies section 4; the code the SDK inlines is listed too.
      for (const heading of [
        /^### @modelcontextprotocol\/server \(\d+\.\d+\.\d+\) — Apache-2\.0$/m,
        /^### @modelcontextprotocol\/core \(\d+\.\d+\.\d+\) — Apache-2\.0$/m,
        /^### ajv \(\d+\.\d+\.\d+\) — MIT$/m,
        /^### fast-uri \(\d+\.\d+\.\d+\) — BSD-3-Clause$/m,
      ]) {
        expect(noticesContent).toMatch(heading);
      }
      expect(noticesContent).not.toMatch(/^### @modelcontextprotocol\/sdk /m);

      const isolatedEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CODEX_HOME: fakeCodexHome,
        CAUSORYN_CONFIG: '{"allowRoots":[]}',
      };
      delete isolatedEnv["CLAUDE_CONFIG_DIR"];

      // 1. CLI setup in isolated fake home
      execFileSync(
        process.execPath,
        [path.join(unpackedPkg, "scripts", "causoryn.mjs"), "setup", "--all-detected", "--yes"],
        {
          cwd: unpackedPkg,
          env: isolatedEnv,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      expect(existsSync(path.join(fakeHome, ".claude.json"))).toBe(true);
      expect(existsSync(path.join(fakeCodexHome, "config.toml"))).toBe(true);
      expect(existsSync(path.join(fakeHome, ".causoryn", "runtime", "scripts", "causoryn.mjs"))).toBe(
        true,
      );

      // 2. CLI doctor --json in isolated fake home
      const doctorOut = execFileSync(
        process.execPath,
        [path.join(unpackedPkg, "scripts", "causoryn.mjs"), "doctor", "--json"],
        {
          cwd: unpackedPkg,
          env: isolatedEnv,
          shell: false,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const doctorJson = JSON.parse(doctorOut) as { healthy: boolean };
      expect(doctorJson.healthy).toBe(true);

      // 3. Unpacked plugin-mcp-launcher.mjs over pure JSON-RPC stdio (with --expected-version)
      const launcherHandshake = await runStdioHandshake(
        process.execPath,
        [
          path.join(unpackedPkg, "scripts", "plugin-mcp-launcher.mjs"),
          "--expected-version",
          SERVER_VERSION,
        ],
        unpackedPkg,
        isolatedEnv,
      );
      expect(launcherHandshake.stdoutLines.length).toBe(3);
      const initMsg = launcherHandshake.responses.get(1)?.result as {
        serverInfo?: { name?: string; version?: string };
      };
      expect(initMsg.serverInfo?.name).toBe(SERVER_NAME);
      expect(initMsg.serverInfo?.version).toBe(SERVER_VERSION);

      const listMsg = launcherHandshake.responses.get(2)?.result as {
        tools?: Array<{ name?: string }>;
      };
      expect(listMsg.tools?.map((t) => t.name)).toEqual([...CORE_TOOL_NAMES]);
      expect(JSON.stringify(listMsg).length).toBeLessThanOrEqual(15_000);

      // 4. Unpacked causoryn.mjs mcp over pure JSON-RPC stdio
      const cliHandshake = await runStdioHandshake(
        process.execPath,
        [path.join(unpackedPkg, "scripts", "causoryn.mjs"), "mcp"],
        unpackedPkg,
        isolatedEnv,
      );
      expect(cliHandshake.stdoutLines.length).toBe(3);
      const cliInitMsg = cliHandshake.responses.get(1)?.result as {
        serverInfo?: { name?: string; version?: string };
      };
      expect(cliInitMsg.serverInfo?.name).toBe(SERVER_NAME);
      expect(cliInitMsg.serverInfo?.version).toBe(SERVER_VERSION);
    },
  );

  /**
   * The Java, Kotlin and PHP worker travels in the tarball: the packed server, started from the
   * unpacked package, indexes a small workspace of the three languages with symbols and CALLS
   * edges (without the worker every file would be a bare File node at tier L0), and the tarball
   * grew by no more than the worker bundle and its four wasm files.
   */
  it.runIf(bundlePresent)(
    "the packed tarball ships the tree-sitter worker: sizes stay within the budget and Java, Kotlin and PHP are analysed",
    { timeout: 240_000 },
    async () => {
      const sandbox = createTempDir("tgz-tree-sitter");
      const unpackedPkg = packAndUnpackCausorynTarball(sandbox);
      const packOut = path.join(sandbox, "pack-out");
      const tgz = readdirSync(packOut)
        .filter((name) => name.endsWith(".tgz"))
        .map((name) => path.join(packOut, name))[0];
      expect(tgz).toBeDefined();

      const manifest = readJsonObject(path.join(unpackedPkg, "package.json"));
      expect(manifest["dependencies"]).toEqual({});

      const files = listAllFilesRelative(unpackedPkg);
      expect(files).toContain("dist/tree-sitter-worker.mjs");
      for (const asset of TREE_SITTER_ASSET_FILES) expect(files).toContain(`dist/tree-sitter/${asset}`);
      const packedBytes = statSync(tgz ?? "").size;
      const unpackedBytes = files.reduce((sum, rel) => sum + statSync(path.join(unpackedPkg, rel)).size, 0);
      // The files this feature adds, measured on their own: raw size and gzip -9 size (the packed cost).
      const addedFiles = ["dist/tree-sitter-worker.mjs", ...TREE_SITTER_ASSET_FILES.map((asset) => `dist/tree-sitter/${asset}`)];
      let addedUnpacked = 0;
      let addedPacked = 0;
      for (const rel of addedFiles) {
        const bytes = readFileSync(path.join(unpackedPkg, rel));
        addedUnpacked += bytes.length;
        addedPacked += gzipSync(bytes, { level: 9 }).length;
      }
      // The measured sizes go to the run log so a release can be compared with the 0.5.3 reference.
      console.info(
        `[tarball size] total packed=${String(packedBytes)} (${String(packedBytes - BASELINE_PACKED_BYTES)} over the 0.5.3 reference) unpacked=${String(unpackedBytes)} (${String(unpackedBytes - BASELINE_UNPACKED_BYTES)} over) files=${String(files.length)}; added by the worker: unpacked=${String(addedUnpacked)} gzip=${String(addedPacked)}`,
      );
      expect(addedPacked).toBeLessThan(MAX_PACKED_GROWTH_BYTES);
      expect(addedUnpacked).toBeLessThan(MAX_UNPACKED_GROWTH_BYTES);

      const fakeHome = path.join(sandbox, "fake-home");
      mkdirSync(fakeHome, { recursive: true });
      const workspace = createProbeWorkspace();
      tempDirs.push(workspace);
      try {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          CODEX_HOME: path.join(fakeHome, ".codex"),
        };
        delete env["CLAUDE_CONFIG_DIR"];
        delete env["CAUSORYN_CONFIG"];
        const outcome = await probeWorkspace({
          command: process.execPath,
          args: [path.join(unpackedPkg, "scripts", "causoryn.mjs"), "mcp", ...probeRootArgs(workspace)],
          cwd: unpackedPkg,
          env,
        });
        for (const language of Object.keys(PROBE_SYMBOLS) as ProbeLanguage[]) {
          const names = PROBE_SYMBOLS[language];
          expect(outcome.tiers[language], `${language} tier`).toBeDefined();
          expect(outcome.tiers[language], `${language} tier`).not.toBe("L0");
          for (const query of [names.type, names.member]) {
            expect(
              (outcome.hits[query] ?? []).some((hit) => hit.language === language && hit.kind !== "File"),
              `${language} symbol ${query}: ${JSON.stringify(outcome.hits[query])}`,
            ).toBe(true);
          }
        }
        expect(outcome.callsEdges).toBeGreaterThanOrEqual(3);
      } finally {
        removeProbeWorkspace(workspace);
      }
    },
  );

  /**
   * F20: the packed bin is the launcher (scripts/causoryn.cmd). The MCP Registry
   * entry, run as a client runs it (npx with its runtimeArguments,
   * packageArguments and environmentVariables, in a project directory),
   * starts a server that indexes the project: causoryn_find_symbols finds a
   * symbol and causoryn_status reports a ready snapshot (review round 4: the
   * index runs in worker threads, which inherit the launcher's node flags;
   * a handshake alone did not show that they failed). A global install runs
   * `causoryn --version` from a shell (cmd.exe on Windows, sh on POSIX).
   */
  it.runIf(bundlePresent)(
    "F20: the packed launcher serves and indexes the registry entry over npx and runs from a global install",
    { timeout: 180_000 },
    async () => {
      const sandbox = createTempDir("tgz-bin-e2e");
      const unpackedPkg = packAndUnpackCausorynTarball(sandbox);
      const packOut = path.join(sandbox, "pack-out");
      const tgz = readdirSync(packOut)
        .filter((name) => name.endsWith(".tgz"))
        .map((name) => path.join(packOut, name))[0];
      expect(tgz).toBeDefined();
      const packedPkgJson = JSON.parse(readFileSync(path.join(unpackedPkg, "package.json"), "utf8")) as {
        bin?: Record<string, string>;
      };
      expect(packedPkgJson.bin).toEqual({ causoryn: "scripts/causoryn.cmd" });
      expect(existsSync(path.join(unpackedPkg, "scripts", "lib", "windows-argv.mjs"))).toBe(true);

      const npmCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
      const npmCliPosix = path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
      const cli = existsSync(npmCli) ? npmCli : npmCliPosix;
      expect(existsSync(cli), `npm-cli.js next to ${process.execPath}`).toBe(true);

      const fakeHome = path.join(sandbox, "fake-home");
      const project = path.join(sandbox, "project");
      const prefix = path.join(sandbox, "global-prefix");
      for (const dir of [fakeHome, project, prefix]) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "f20-project", version: "1.0.0" }));
      mkdirSync(path.join(project, "src"), { recursive: true });
      writeFileSync(path.join(project, "src", "launcher-probe.ts"), "export function launcherIndexProbe(): number {\n  return 20;\n}\n");
      const env: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (/^npm_/i.test(key) || /^NoDefaultCurrentDirectoryInExePath$/i.test(key) || key === "CLAUDE_CONFIG_DIR") continue;
        env[key] = value;
      }
      Object.assign(env, {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CODEX_HOME: path.join(fakeHome, ".codex"),
        CAUSORYN_CONFIG: '{"allowRoots":[]}',
        npm_config_cache: path.join(sandbox, "npm-cache"),
        npm_config_update_notifier: "false",
        npm_config_fund: "false",
        npm_config_audit: "false",
        npm_config_yes: "true",
      });

      const serverJson = readJsonObject(path.join(REPO_ROOT, "server.json"));
      const pkgEntry = (serverJson["packages"] as Array<Record<string, unknown>>)[0] ?? {};
      const values = (key: string): string[] =>
        ((pkgEntry[key] as Array<{ value?: string }> | undefined) ?? []).map((arg) => arg.value ?? "");
      const registryEnv: NodeJS.ProcessEnv = { ...env };
      for (const variable of (pkgEntry["environmentVariables"] as Array<{ name: string; value?: string }> | undefined) ?? []) {
        if (variable.value !== undefined) registryEnv[variable.name] = variable.value;
      }

      // 1. The registry entry: npx <runtimeArguments> causoryn@<tgz> <packageArguments>, in the project.
      const viaNpx = await runStdioSequence(
        process.execPath,
        [cli, "exec", ...values("runtimeArguments"), "--offline", `--package=${tgz ?? ""}`, "--", "causoryn", ...values("packageArguments")],
        project,
        registryEnv,
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "causoryn-dist-test", version: "0.1.0" } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "causoryn_find_symbols", arguments: { query: "launcherIndexProbe" } } },
          { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "causoryn_status", arguments: {} } },
        ],
        // find_symbols waits for the first index; on a loaded CI runner that can exceed 30 s.
        120_000,
      );
      const npxInit = viaNpx.responses.get(1)?.result as { serverInfo?: { name?: string; version?: string } };
      expect(npxInit.serverInfo?.name).toBe(SERVER_NAME);
      expect(npxInit.serverInfo?.version).toBe(SERVER_VERSION);
      const found = viaNpx.responses.get(2)?.result as {
        structuredContent?: { status?: string; data?: { hits?: Array<{ qualifiedName?: string; relativePath?: string }> } };
      };
      expect(found.structuredContent?.status, JSON.stringify(found)).toBe("ok");
      expect(
        found.structuredContent?.data?.hits?.some(
          (hit) => hit.qualifiedName?.includes("launcherIndexProbe") === true && hit.relativePath === "src/launcher-probe.ts",
        ),
      ).toBe(true);
      const status = viaNpx.responses.get(3)?.result as {
        structuredContent?: { status?: string; data?: { summary?: { snapshotState?: string } } };
      };
      expect(status.structuredContent?.status, JSON.stringify(status)).toBe("ok");
      expect(status.structuredContent?.data?.summary?.snapshotState).toBe("ready");

      // 2. A global install, run from a shell (npm is not involved: node comes from PATH).
      execFileSync(process.execPath, [cli, "install", "-g", "--offline", "--ignore-scripts", "--prefix", prefix, tgz ?? ""], {
        cwd: project,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const globalRun =
        process.platform === "win32"
          ? spawnSync(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/s", "/c", `""${path.join(prefix, "causoryn.cmd")}" --version"`], {
              cwd: project,
              env,
              encoding: "utf8",
              windowsVerbatimArguments: true,
            })
          : spawnSync("/bin/sh", ["-c", '"$0" --version', path.join(prefix, "bin", "causoryn")], {
              cwd: project,
              env,
              encoding: "utf8",
            });
      expect(globalRun.status, globalRun.stderr).toBe(0);
      expect(globalRun.stdout).toContain(SERVER_VERSION);
    },
  );

  /**
   * The Codex plugin: the packed package installed in Codex's plugin cache
   * layout under CODEX_HOME, its manifest command resolved and started the
   * way Codex does it (cwd "." against the plugin root; on Windows the
   * sibling `.cmd` through PATHEXT, run by cmd.exe), must serve the project
   * Codex reports in each tool call's `codex/sandbox-state` metadata and
   * index it (the first tool call starts indexing). The server's worker
   * threads inherit node's options (an earlier `--input-type=module` form
   * passed the handshake but the index never became ready), so this indexes
   * for real.
   *
   * Depends on the server flag `--bind-codex-sandbox-cwd`; until the server
   * implements it, the server refuses the unknown flag and this test fails.
   */
  it.runIf(bundlePresent)(
    "Codex plugin: the packed manifest's plugin-root launcher serves and indexes the project from the tool-call sandbox state",
    { timeout: 180_000 },
    async () => {
      const sandbox = createTempDir("tgz-codex-e2e");
      const unpackedPkg = packAndUnpackCausorynTarball(sandbox);
      const manifest = readJsonObject(path.join(unpackedPkg, ".codex-plugin", "mcp.json")) as {
        mcpServers: Record<string, CodexManifestEntry>;
      };
      const entry = manifest.mcpServers["causoryn"];
      if (entry === undefined) throw new Error("no causoryn server in the packed Codex manifest");
      const version = entry.args[entry.args.indexOf("--expected-version") + 1] ?? "";
      const codexHome = path.join(sandbox, "codex-home");
      const installRoot = path.join(codexHome, "plugins", "cache", "causoryn", "causoryn", version);
      mkdirSync(path.dirname(installRoot), { recursive: true });
      cpSync(unpackedPkg, installRoot, { recursive: true });

      const fakeHome = path.join(sandbox, "fake-home");
      const project = path.join(sandbox, "project");
      for (const dir of [fakeHome, path.join(project, "src")]) mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "codex-project", version: "1.0.0" }));
      writeFileSync(path.join(project, "src", "codex-probe.ts"), "export function codexIndexProbe(): number {\n  return 1;\n}\n");
      const codexProcess: NodeJS.ProcessEnv = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (/^npm_/i.test(key) || /^NoDefaultCurrentDirectoryInExePath$/i.test(key) || key === "CLAUDE_CONFIG_DIR") continue;
        if (/^(HOME|USERPROFILE|CODEX_HOME)$/i.test(key)) continue;
        codexProcess[key] = value;
      }
      Object.assign(codexProcess, { HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: codexHome });
      const env = codexServerEnv(codexProcess, entry);

      const resolved = resolveCodexPluginCommand(installRoot, entry, env);
      // PATHEXT spells extensions in upper case; Windows paths ignore case.
      const launcherRel = path.relative(installRoot, resolved.file).split(path.sep).join("/");
      expect(process.platform === "win32" ? launcherRel.toLowerCase() : launcherRel).toBe(
        process.platform === "win32" ? "scripts/causoryn-plugin.cmd" : "scripts/causoryn-plugin",
      );
      const session = openStdioSession(codexSpawnForm(resolved.file, entry.args), resolved.cwd, env);
      try {
        const init = await session.request("initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "causoryn-codex-test", version: "0.1.0" },
        });
        const initResult = init.result as
          | { serverInfo?: { name?: string }; capabilities?: { experimental?: Record<string, unknown> } }
          | undefined;
        expect(initResult?.serverInfo?.name, JSON.stringify(init)).toBe(SERVER_NAME);
        expect(initResult?.capabilities?.experimental?.["codex/sandbox-state"], JSON.stringify(init)).toBeDefined();
        session.notify("notifications/initialized");

        const meta = { "codex/sandbox-state": { sandboxCwd: pathToFileURL(project).href } };
        type FoundResult = {
          structuredContent?: { status?: string; data?: { hits?: Array<{ qualifiedName?: string; relativePath?: string }> } };
        };
        let found: FoundResult | undefined;
        const hasProbe = (result: FoundResult | undefined): boolean =>
          result?.structuredContent?.status === "ok" &&
          result.structuredContent.data?.hits?.some(
            (hit) => hit.qualifiedName?.includes("codexIndexProbe") === true && hit.relativePath === "src/codex-probe.ts",
          ) === true;
        // The first tool call binds the project and starts indexing; retry
        // (bounded) until the index answers.
        const deadline = Date.now() + 150_000;
        while (!hasProbe(found) && Date.now() < deadline) {
          const response = await session.request(
            "tools/call",
            { name: "causoryn_find_symbols", arguments: { query: "codexIndexProbe" }, _meta: meta },
            60_000,
          );
          found = response.result as FoundResult | undefined;
          if (!hasProbe(found)) await new Promise((resolve) => setTimeout(resolve, 1_000));
        }
        expect(hasProbe(found), JSON.stringify(found)).toBe(true);
        const status = await session.request("tools/call", { name: "causoryn_status", arguments: {}, _meta: meta });
        const statusResult = status.result as
          | { structuredContent?: { data?: { summary?: { snapshotState?: string } } } }
          | undefined;
        expect(statusResult?.structuredContent?.data?.summary?.snapshotState, JSON.stringify(status)).toBe("ready");
        await session.close();
      } finally {
        session.kill();
      }
      // stdout carried only JSON-RPC frames.
      for (const line of session.stdoutLines) expect(JSON.parse(line)).toHaveProperty("jsonrpc", "2.0");
    },
  );

  it.runIf(bundlePresent)(
    "indexes a TypeScript project zero-config from unpacked .tgz (--allow-cwd --auto-data-dir) with zero TS2318 errors, omitted outputSchema, read-only workspace, and external SQLite + exports",
    { timeout: 60_000 },
    async () => {
      const sandbox = createTempDir("tgz-zeroconf-ts-e2e");
      const unpackedPkg = packAndUnpackCausorynTarball(sandbox);

      const fakeHome = path.join(sandbox, "fake-home");
      const fakeCodexHome = path.join(fakeHome, ".codex");
      const dataDir = path.join(fakeHome, ".causoryn");
      mkdirSync(fakeHome, { recursive: true });

      // (a) Create sample TypeScript project using Promise<Record<string, ReadonlyArray<Map<string, Set<number>>>>>
      const sampleProjectDir = path.join(sandbox, "sample-ts-project");
      mkdirSync(path.join(sampleProjectDir, "src"), { recursive: true });
      writeFileSync(
        path.join(sampleProjectDir, "package.json"),
        JSON.stringify({ name: "sample-ts-project", version: "1.0.0", type: "module" }, null, 2),
        "utf8",
      );
      writeFileSync(
        path.join(sampleProjectDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              strict: true,
            },
            include: ["src"],
          },
          null,
          2,
        ),
        "utf8",
      );
      writeFileSync(
        path.join(sampleProjectDir, "src", "order-service.ts"),
        [
          "export async function aggregateOrderBuckets(",
          "  tenantId: string,",
          "): Promise<Record<string, ReadonlyArray<Map<string, Set<number>>>>> {",
          "  const bucket = new Map<string, Set<number>>();",
          "  bucket.set(tenantId, new Set<number>([101, 202]));",
          "  return { [tenantId]: [bucket] };",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      // (b) Snapshot all files and directories inside sample-ts-project BEFORE running Causoryn
      const beforeProjectSnapshot = snapshotDirectoryState(sampleProjectDir);

      // (c) Build env with CAUSORYN_CONFIG explicitly UNSET
      const zeroConfigEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        CODEX_HOME: fakeCodexHome,
      };
      delete zeroConfigEnv["CAUSORYN_CONFIG"];
      delete zeroConfigEnv["CAUSORYN_ASSET_ROOT"];
      delete zeroConfigEnv["CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE"];

      // (d) Spawn unpacked .tgz CLI in zero-config mode with cwd = sampleProjectDir
      const session = await runStdioSequence(
        process.execPath,
        [
          path.join(unpackedPkg, "scripts", "causoryn.mjs"),
          "mcp",
          "--allow-cwd",
          "--auto-data-dir",
          "--data-dir",
          dataDir,
          "--client",
          "claude-code",
        ],
        sampleProjectDir,
        zeroConfigEnv,
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-11-25",
              capabilities: {},
              clientInfo: { name: "claude-code", version: "1.0.0" },
            },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "causoryn_find_symbols",
              arguments: { query: "aggregateOrderBuckets" },
            },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "causoryn_status", arguments: {} },
          },
        ],
      );

      // Pure JSON-RPC stdout discipline (4 responses, zero log noise)
      expect(session.stdoutLines).toHaveLength(4);

      // tools/list: 11 lean core tools, <= 15,000 chars, AND outputSchema omitted on wire
      const listResult = session.responses.get(2)?.result as {
        tools?: Array<Record<string, unknown>>;
      };
      expect(listResult.tools).toBeDefined();
      expect(listResult.tools?.map((t) => t["name"])).toEqual([...CORE_TOOL_NAMES]);
      expect(JSON.stringify(listResult).length).toBeLessThanOrEqual(15_000);
      for (const toolDef of listResult.tools ?? []) {
        expect("outputSchema" in toolDef).toBe(false);
      }

      // causoryn_find_symbols (id 3): triggers wait for initial index and locates aggregateOrderBuckets in src/order-service.ts
      const findCallResult = session.responses.get(3)?.result as {
        structuredContent?: {
          status?: string;
          data?: {
            returned?: number;
            hits?: Array<{
              qualifiedName?: string;
              kind?: string;
              language?: string;
              relativePath?: string;
            }>;
          };
        };
      };
      expect(findCallResult.structuredContent?.status).toBe("ok");
      expect(findCallResult.structuredContent?.data?.returned).toBeGreaterThanOrEqual(1);
      expect(
        findCallResult.structuredContent?.data?.hits?.some(
          (hit) =>
            hit.qualifiedName?.includes("aggregateOrderBuckets") === true &&
            hit.language === "typescript" &&
            hit.relativePath === "src/order-service.ts",
        ),
      ).toBe(true);

      // causoryn_status (id 4): status === "ok" and snapshotState === "ready" (zero TS2318 errors!)
      const summaryCallResult = session.responses.get(4)?.result as {
        structuredContent?: {
          status?: string;
          data?: {
            summary?: {
              snapshotState?: string;
              fileCount?: number;
              languages?: Array<{ language: string; files: number }>;
            };
          };
        };
      };
      expect(summaryCallResult.structuredContent?.status).toBe("ok");
      expect(summaryCallResult.structuredContent?.data?.summary?.snapshotState).toBe("ready");
      expect(summaryCallResult.structuredContent?.data?.summary?.languages).toContainEqual({
        language: "typescript",
        files: 1,
      });

      // (e) Assert 100% read-only workspace + external shared graph.sqlite & exports/
      expect(snapshotDirectoryState(sampleProjectDir)).toEqual(beforeProjectSnapshot);

      const workspacesRoot = path.join(dataDir, "workspaces");
      expect(existsSync(workspacesRoot)).toBe(true);
      const workspaceDirs = readdirSync(workspacesRoot, { withFileTypes: true }).filter((d) =>
        d.isDirectory(),
      );
      expect(workspaceDirs).toHaveLength(1);
      const createdWsDir = path.join(workspacesRoot, workspaceDirs[0]!.name);
      expect(existsSync(path.join(createdWsDir, "graph.sqlite"))).toBe(true);
      expect(existsSync(path.join(createdWsDir, "exports"))).toBe(true);
      expect(statSync(path.join(createdWsDir, "exports")).isDirectory()).toBe(true);
    },
  );
});
