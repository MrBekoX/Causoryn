import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { CORE_TOOL_NAMES, TOOL_NAMES } from "../src/version.js";

/**
 * Sprint-7 F1 — esbuild bundle testleri (TŞ v2.1 §17.1/§17.2).
 *
 * Kanıt: TŞ §17.1 "Eklenti paketinde scripts/mcp-server.mjs gerçekten
 * derlenmiş olmalı; root'taki kaynak TS dosyasına işaret edilemez" +
 * §17.2 "./dist/mcp-server.mjs gerçekten mevcutsa geçerlidir" · TŞ §10.1
 * stdout disiplini · wiki/decisions.md ADR-010 (çalışmayan şey Done
 * yazılmaz; 'tek dosya' iddiası dürüst raporlanır).
 *
 * Paketleme gerçeği (görev sözleşmesi): better-sqlite3 NATİF modüldür;
 * esbuild native .node dosyasını tek dosyaya gömemez. Bundle onu EXTERNAL
 * bırakır; build script'i better-sqlite3'ün çalışma zamanı katmanını
 * (package.json + lib/** + prebuilds/**) dist/node_modules/ altına
 * deterministik kopyalar. Böylece dist/mcp-server.mjs, repo node_modules'ü
 * YOKKEN bile bare specifier'ı kendi yanındaki node_modules'ten çözer
 * (Node'un standart up-tree resolution'ı; ayrı bir loader shim gerekmez —
 * karar notu scripts/build-bundle.mjs başlığında).
 *
 * Testler üçlü kurala uyar:
 * - POZİTİF: bundle gerçek spawn (InMemoryTransport DEĞİL) ile stdio'dan
 *   initialize + tools/list (TAM OLARAK 29 araç) + bir tools/call yanıtlar;
 *   stdout yalnızca JSON-RPC taşır.
 * - NEGATİF: bundle dosyası yokken açık hata; vendored native eksikken
 *   (yalnızca mjs kopyalanır) anlaşılır hata (better-sqlite3 adı geçer).
 * - PARTIAL: klon-benzeri ortam (yalnızca mjs + node_modules kopyası,
 *   os.tmpdir altında — repo node_modules'üne up-tree erişim yok) tam
 *   protokol akışı çalışır; determinizm: iki build bit-bit aynı çıktı.
 */

const PKG_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = path.dirname(path.dirname(PKG_DIR));
const DIST_DIR = path.join(PKG_DIR, "dist");
const BUNDLE_PATH = path.join(DIST_DIR, "mcp-server.mjs");
const WORKER_BUNDLE_PATH = path.join(DIST_DIR, "index-worker.mjs");
const LEGAL_PATH = path.join(DIST_DIR, "mcp-server.mjs.LEGAL.txt");
const VENDOR_ROOT = path.join(DIST_DIR, "node_modules", "better-sqlite3");
const MANIFEST_PATH = path.join(DIST_DIR, "bundle-manifest.json");
const ANTIGRAVITY_SCRIPTS_DIR = path.join(
  REPO_ROOT,
  "integrations",
  "antigravity",
  "causoryn",
  "scripts",
);
const ANTIGRAVITY_BUNDLE_PATH = path.join(ANTIGRAVITY_SCRIPTS_DIR, "mcp-server.mjs");
const ANTIGRAVITY_WORKER_BUNDLE_PATH = path.join(ANTIGRAVITY_SCRIPTS_DIR, "index-worker.mjs");
const ANTIGRAVITY_LEGAL_PATH = path.join(ANTIGRAVITY_SCRIPTS_DIR, "mcp-server.mjs.LEGAL.txt");
const ANTIGRAVITY_VENDOR_ROOT = path.join(
  ANTIGRAVITY_SCRIPTS_DIR,
  "node_modules",
  "better-sqlite3",
);
const ANTIGRAVITY_MANIFEST_PATH = path.join(
  ANTIGRAVITY_SCRIPTS_DIR,
  "bundle-manifest.json",
);
const BUILD_SCRIPT = path.join(PKG_DIR, "scripts", "build-bundle.mjs");
const FIXTURE_ROOT = path.join(REPO_ROOT, "examples", "fixture-ts-orders");

const CONFIG = {
  workspaceId: "default",
  allowRoots: [FIXTURE_ROOT],
  results: { maxNodes: 250, maxSymbols: 100 },
  autoIndex: true,
};

const READY_MARKER = "causoryn mcp server ready";

interface JsonRpcMessage {
  readonly jsonrpc?: unknown;
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

interface SpawnResult {
  readonly exitCode: number | null;
  readonly stdoutLines: readonly string[];
  readonly stderrLines: readonly string[];
  readonly responseOf: (id: number) => JsonRpcMessage;
}

/** sha256 of a file (determinizm kanıtı için). */
function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** build-bundle script'ini koşturur (npm run build:bundle ile aynı giriş). */
function runBuild(): void {
  execFileSync(process.execPath, [BUILD_SCRIPT], {
    cwd: PKG_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Verilen bundle yolunu GERÇEK child process olarak spawn eder ve NDJSON
 * JSON-RPC el sıkışması yürütür (stdio-stdout.test.ts deseni: satır
 * tamponu — tools/list yanıtı tek satırlık dev JSON'dur ve chunk
 * sınırında parçalanabilir).
 */
async function runBundleSession(
  bundlePath: string,
  cwd: string,
  requestCount = 3,
): Promise<SpawnResult> {
  const session = startBundleProcess(bundlePath, cwd, {
    ...process.env,
    CAUSORYN_CONFIG: JSON.stringify(CONFIG),
  });
  try {
    await session.waitFor(
      () => session.stderrLines.find((line) => line.includes(READY_MARKER)),
      "ready marker",
      30_000,
    );
    for (const message of initializeMessages("bundle-smoke-test")) session.send(message);
    session.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    session.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "causoryn_status", arguments: {} },
    });
    for (let id = 1; id <= requestCount; id += 1) {
      await session.waitFor(() => session.responses.get(id), `id=${String(id)} response`, 30_000);
    }
    session.endInput();
    const exitCode = await session.exited;
    return {
      exitCode,
      stdoutLines: session.stdoutLines,
      stderrLines: session.stderrLines,
      responseOf: (id: number): JsonRpcMessage => {
        const message = session.responses.get(id);
        if (message === undefined) {
          throw new Error(`id=${String(id)} yanıtı yok; stdout=${JSON.stringify(session.stdoutLines)}`);
        }
        return message;
      },
    };
  } catch (error: unknown) {
    session.kill();
    throw error;
  }
}

/** The two messages every MCP session starts with. */
function initializeMessages(clientName: string): readonly unknown[] {
  return [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: clientName, version: "0.0.0" },
      },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
  ];
}

/** A spawned bundle with line-buffered stdout/stderr (stdio-stdout.test.ts pattern: responses can be split at chunk boundaries). */
interface BundleProcess {
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
  /** JSON-RPC responses by numeric id (non-JSON stdout lines are left to the caller's purity assertion). */
  readonly responses: Map<number, JsonRpcMessage>;
  readonly exited: Promise<number | null>;
  send(message: unknown): void;
  endInput(): void;
  kill(): void;
  /** Polls `probe` until it returns a value; rejects on timeout or when the process ended first. */
  waitFor<T>(probe: () => T | undefined, label: string, timeoutMs: number): Promise<T>;
}

function startBundleProcess(bundlePath: string, cwd: string, env: NodeJS.ProcessEnv): BundleProcess {
  const child: ChildProcess = spawn(process.execPath, [bundlePath], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const responses = new Map<number, JsonRpcMessage>();
  let ended = false;
  let spawnError: Error | undefined;
  const exited = new Promise<number | null>((resolve) => {
    child.on("close", (code) => {
      ended = true;
      resolve(code);
    });
  });
  child.on("error", (error: Error) => {
    spawnError = error;
  });

  const collect = (stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void => {
    let buffer = "";
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        const line = part.trim();
        if (line.length > 0) onLine(line);
      }
    });
  };
  collect(child.stderr, (line) => stderrLines.push(line));
  collect(child.stdout, (line) => {
    stdoutLines.push(line);
    try {
      const message = JSON.parse(line) as JsonRpcMessage;
      if (typeof message.id === "number") responses.set(message.id, message);
    } catch {
      // not JSON: the caller's stdout-purity assertion reports it
    }
  });

  const waitFor = <T>(probe: () => T | undefined, label: string, timeoutMs: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        const value = probe();
        if (value !== undefined) {
          clearInterval(timer);
          resolve(value);
          return;
        }
        const failure =
          spawnError !== undefined
            ? spawnError.message
            : ended
              ? "process exited first"
              : Date.now() - startedAt > timeoutMs
                ? `not seen within ${String(timeoutMs)} ms`
                : undefined;
        if (failure !== undefined) {
          clearInterval(timer);
          reject(new Error(`${label}: ${failure}; stderr=${JSON.stringify(stderrLines)}`));
        }
      }, 50);
    });

  return {
    stdoutLines,
    stderrLines,
    responses,
    exited,
    send: (message) => {
      child.stdin?.write(`${JSON.stringify(message)}\n`);
    },
    endInput: () => {
      child.stdin?.end();
    },
    kill: () => {
      child.kill("SIGKILL");
    },
    waitFor,
  };
}

/** tmp altında temizlenen geçici dizin (kırmızı çizgi 2: workspace'e yazım yok). */
function makeTempCloneDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

const tempDirs: string[] = [];

beforeAll(() => {
  // Test kendi artefaktını üretir: dist commit edilmediği için (kök
  // .gitignore satır 3: dist/) her ortamda önce bundle kurulur.
  runBuild();
}, 180_000);

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("F1 bundle — build artefaktı", () => {
  it("POZİTİF: dist/mcp-server.mjs + vendored better-sqlite3 + deterministik manifest üretilir", () => {
    expect(existsSync(BUNDLE_PATH), "bundle üretilmedi").toBe(true);
    expect(
      existsSync(path.join(VENDOR_ROOT, "package.json")),
      "vendored better-sqlite3 package.json yok",
    ).toBe(true);
    expect(
      existsSync(path.join(VENDOR_ROOT, "LICENSE")),
      "vendored better-sqlite3 LICENSE yok",
    ).toBe(true);
    expect(
      existsSync(LEGAL_PATH),
      "esbuild linked legal comments dosyası (mcp-server.mjs.LEGAL.txt) yok",
    ).toBe(true);
    expect(
      existsSync(path.join(VENDOR_ROOT, "lib", "index.js")),
      "vendored better-sqlite3 lib katmanı yok",
    ).toBe(true);
    expect(
      existsSync(
        path.join(VENDOR_ROOT, "prebuilds", `win32-${process.arch}.node`),
      ),
      "bu platformun prebuild'i vendored dizinde yok",
    ).toBe(true);
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      files?: Record<string, string>;
    };
    expect(manifest.files?.["mcp-server.mjs"], "manifest bundle hash'i yok").toMatch(
      /^[0-9a-f]{64}$/,
    );
    expect(
      manifest.files?.["mcp-server.mjs.LEGAL.txt"],
      "manifest LEGAL.txt hash'i yok",
    ).toMatch(/^[0-9a-f]{64}$/);
    expect(
      manifest.files?.[["node_modules", "better-sqlite3", "LICENSE"].join("/")],
      "manifest better-sqlite3 LICENSE hash'i yok",
    ).toMatch(/^[0-9a-f]{64}$/);
    expect(
      manifest.files?.[
        ["node_modules", "better-sqlite3", "lib", "index.js"].join("/")
      ],
      "manifest vendor hash'i yok",
    ).toMatch(/^[0-9a-f]{64}$/);
    expect(
      manifest.files?.[
        ["node_modules", "better-sqlite3", "prebuilds", `win32-${process.arch}.node`].join("/")
      ],
    ).toMatch(/^[0-9a-f]{64}$/);
  }, 60_000);
});

describe("F1 bundle — gerçek spawn smoke testi (stdio, InMemoryTransport değil)", () => {
  it("POZİTİF: initialize + tools/list (29 araç) + tools/call; stdout yalnızca JSON-RPC", async () => {
    const result = await runBundleSession(BUNDLE_PATH, PKG_DIR);

    // stdout saflığı (TŞ §10.1): her satır geçerli JSON-RPC 2.0 mesajı.
    expect(result.stdoutLines.length).toBe(3);
    for (const line of result.stdoutLines) {
      let message: JsonRpcMessage | undefined;
      expect(() => {
        message = JSON.parse(line) as JsonRpcMessage;
      }).not.toThrow();
      expect(message?.jsonrpc, `stdout satırı protokol dışı: ${line}`).toBe("2.0");
    }

    const initMsg = result.responseOf(1);
    const initResult = initMsg.result as {
      serverInfo?: { name?: string; version?: string };
    };
    expect(initResult.serverInfo?.name).toBe("causoryn");
    expect(typeof initResult.serverInfo?.version).toBe("string");

    const listMsg = result.responseOf(2);
    const listResult = listMsg.result as { tools?: Array<{ name?: string }> };
    const listedNames = listResult.tools?.map((tool) => tool.name).sort();
    // Default core profile exposes exact 11 CORE_TOOL_NAMES (legacy TOOL_NAMES stays 29).
    expect(TOOL_NAMES.length).toBe(29);
    expect(CORE_TOOL_NAMES.length).toBe(11);
    expect(listedNames).toEqual([...CORE_TOOL_NAMES].sort());

    const callMsg = result.responseOf(3);
    const callResult = callMsg.result as {
      structuredContent?: { status?: string; schemaVersion?: string };
      isError?: boolean;
    };
    expect(callResult.isError).toBeFalsy();
    expect(callResult.structuredContent?.schemaVersion).toBe("2.0");
    expect(callResult.structuredContent?.status).toBe("ok");

    expect(result.stderrLines.some((line) => line.includes(READY_MARKER))).toBe(true);
    expect(result.exitCode).toBe(0);
  }, 120_000);

  it("POZİTİF: ham server/discover probe'u 2026-07-28 dönemini seçer; discover + tools/list + tools/call, stdout yalnızca JSON-RPC", async () => {
    const modernVersion = "2026-07-28";
    const envelope = {
      "io.modelcontextprotocol/protocolVersion": modernVersion,
      "io.modelcontextprotocol/clientInfo": { name: "bundle-discover-probe", version: "0.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const session = startBundleProcess(BUNDLE_PATH, PKG_DIR, {
      ...process.env,
      CAUSORYN_CONFIG: JSON.stringify(CONFIG),
    });
    try {
      await session.waitFor(
        () => session.stderrLines.find((line) => line.includes(READY_MARKER)),
        "ready marker",
        30_000,
      );
      session.send({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: envelope } });
      session.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: envelope } });
      session.send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "causoryn_status", arguments: {}, _meta: envelope },
      });
      for (const id of [1, 2, 3]) {
        await session.waitFor(() => session.responses.get(id), `id=${String(id)} response`, 30_000);
      }
      session.endInput();
      expect(await session.exited).toBe(0);
    } catch (error: unknown) {
      session.kill();
      throw error;
    }

    expect(session.stdoutLines.length).toBe(3);
    for (const line of session.stdoutLines) {
      expect((JSON.parse(line) as JsonRpcMessage).jsonrpc, `stdout line is not protocol: ${line}`).toBe("2.0");
    }

    const discovered = session.responses.get(1);
    expect(discovered?.error).toBeUndefined();
    const discoverResult = discovered?.result as { supportedVersions?: string[]; capabilities?: unknown };
    expect(discoverResult.supportedVersions).toEqual([modernVersion]);
    expect(discoverResult.capabilities).toMatchObject({ tools: {} });

    const listResult = session.responses.get(2)?.result as { tools?: Array<{ name?: string }> };
    expect(listResult.tools?.map((tool) => tool.name).sort()).toEqual([...CORE_TOOL_NAMES].sort());

    const callResult = session.responses.get(3)?.result as {
      structuredContent?: { status?: string; schemaVersion?: string };
      isError?: boolean;
    };
    expect(callResult.isError).toBeFalsy();
    expect(callResult.structuredContent?.schemaVersion).toBe("2.0");
    expect(callResult.structuredContent?.status).toBe("ok");
    expect(session.stderrLines.some((line) => line.includes(READY_MARKER))).toBe(true);
  }, 120_000);
});

describe("F1 bundle — negatif durumlar", () => {
  it("NEGATİF: bundle dosyası yokken spawn açık hata verir (EXIT 1, ERR_MODULE_NOT_FOUND)", async () => {
    const missing = path.join(DIST_DIR, "yok-boyle-bir-bundle.mjs");
    const child = spawn(process.execPath, [missing], {
      cwd: PKG_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stderrChunks: string[] = [];
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => stderrChunks.push(chunk));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });
    const stderrText = stderrChunks.join("");
    expect(exitCode).not.toBe(0);
    expect(stderrText).toContain("Cannot find module");
    expect(stderrText).toContain("yok-boyle-bir-bundle.mjs");
  }, 30_000);

  it("NEGATİF: vendored native eksikken (yalnızca mjs) anlaşılır hata — better-sqlite3 adlandırılır", async () => {
    const cloneDir = makeTempCloneDir("causoryn-bundle-nonative-");
    tempDirs.push(cloneDir);
    // Kısmi kopya: SADECE mjs — node_modules YOK (external native eksik senaryosu).
    cpSync(BUNDLE_PATH, path.join(cloneDir, "mcp-server.mjs"));

    const child = spawn(process.execPath, [path.join(cloneDir, "mcp-server.mjs")], {
      cwd: cloneDir,
      env: { ...process.env, CAUSORYN_CONFIG: JSON.stringify(CONFIG) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stderrChunks: string[] = [];
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => stderrChunks.push(chunk));
    const stdoutChunks: string[] = [];
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdoutChunks.push(chunk));
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve(code));
    });

    expect(exitCode, "native eksikken süreç sessiz başlamamalı").not.toBe(0);
    const stderrText = stderrChunks.join("");
    expect(stderrText).toContain("better-sqlite3");
    // stdout saflığı bozulmadı: hata stderr'de, stdout boş.
    expect(stdoutChunks.join("")).toBe("");
  }, 60_000);
});

describe("F1 bundle — klon-benzeri ortam (partial)", () => {
  it("PARTIAL: yalnızca mjs + node_modules kopyası ile tam protokol akışı (repo node_modules'e bağımlılık yok)", async () => {
    const cloneDir = makeTempCloneDir("causoryn-bundle-clone-");
    tempDirs.push(cloneDir);
    cpSync(BUNDLE_PATH, path.join(cloneDir, "mcp-server.mjs"));
    // Vendored runtime: dist/node_modules → clone/node_modules (deterministik kopya).
    cpSync(path.join(DIST_DIR, "node_modules"), path.join(cloneDir, "node_modules"), {
      recursive: true,
    });

    // os.tmpdir altında up-tree'de repo node_modules yoktur: bare specifier
    // yalnızca clone/node_modules/better-sqlite3'ten çözülebilir.
    const result = await runBundleSession(path.join(cloneDir, "mcp-server.mjs"), cloneDir);

    const listMsg = result.responseOf(2);
    const listResult = listMsg.result as { tools?: Array<{ name?: string }> };
    expect(listResult.tools?.map((tool) => tool.name).sort()).toEqual(
      [...CORE_TOOL_NAMES].sort(),
    );
    const callMsg = result.responseOf(3);
    const callResult = callMsg.result as { isError?: boolean };
    expect(callResult.isError).toBeFalsy();
    expect(result.stdoutLines.length).toBe(3);
    expect(result.exitCode).toBe(0);
  }, 120_000);
});

describe("F1 bundle — determinizm", () => {
  it("DETERMİNİZM: iki ardışık build bit-bit aynı çıktı üretir (bundle + LEGAL.txt + vendor manifest hash)", () => {
    const hashBefore = sha256(BUNDLE_PATH);
    const legalHashBefore = sha256(LEGAL_PATH);
    const licenseHashBefore = sha256(path.join(VENDOR_ROOT, "LICENSE"));
    const manifestBefore = readFileSync(MANIFEST_PATH, "utf8");
    runBuild();
    const hashAfter = sha256(BUNDLE_PATH);
    const legalHashAfter = sha256(LEGAL_PATH);
    const licenseHashAfter = sha256(path.join(VENDOR_ROOT, "LICENSE"));
    const manifestAfter = readFileSync(MANIFEST_PATH, "utf8");
    expect(hashAfter).toBe(hashBefore);
    expect(legalHashAfter).toBe(legalHashBefore);
    expect(licenseHashAfter).toBe(licenseHashBefore);
    expect(manifestAfter).toBe(manifestBefore);
  }, 180_000);
});

describe("F1 bundle — Antigravity eklenti sahnelemesi (integrations/antigravity/causoryn/scripts)", () => {
  it("POZİTİF: build-bundle çıktıları integrations/antigravity/causoryn/scripts/ altına dist/ ile bit-bit aynı sha256 ile sahnelenir", () => {
    expect(
      existsSync(ANTIGRAVITY_BUNDLE_PATH),
      "integrations/antigravity/causoryn/scripts/mcp-server.mjs sahnelenmedi",
    ).toBe(true);
    expect(
      existsSync(ANTIGRAVITY_LEGAL_PATH),
      "integrations/antigravity/causoryn/scripts/mcp-server.mjs.LEGAL.txt sahnelenmedi",
    ).toBe(true);
    expect(
      existsSync(WORKER_BUNDLE_PATH),
      "dist/index-worker.mjs üretilmedi",
    ).toBe(true);
    expect(
      existsSync(ANTIGRAVITY_WORKER_BUNDLE_PATH),
      "integrations/antigravity/causoryn/scripts/index-worker.mjs sahnelenmedi",
    ).toBe(true);
    expect(
      existsSync(ANTIGRAVITY_MANIFEST_PATH),
      "integrations/antigravity/causoryn/scripts/bundle-manifest.json sahnelenmedi",
    ).toBe(true);
    expect(
      existsSync(path.join(ANTIGRAVITY_VENDOR_ROOT, "package.json")),
      "sahnelenmiş better-sqlite3 package.json yok",
    ).toBe(true);
    expect(
      existsSync(path.join(ANTIGRAVITY_VENDOR_ROOT, "LICENSE")),
      "sahnelenmiş better-sqlite3 LICENSE yok",
    ).toBe(true);
    expect(
      existsSync(path.join(ANTIGRAVITY_VENDOR_ROOT, "lib", "index.js")),
      "sahnelenmiş better-sqlite3 lib/index.js yok",
    ).toBe(true);
    expect(
      existsSync(
        path.join(ANTIGRAVITY_VENDOR_ROOT, "prebuilds", `win32-${process.arch}.node`),
      ),
      "sahnelenmiş better-sqlite3 win32 prebuild yok",
    ).toBe(true);

    expect(sha256(ANTIGRAVITY_BUNDLE_PATH)).toBe(sha256(BUNDLE_PATH));
    expect(sha256(ANTIGRAVITY_WORKER_BUNDLE_PATH)).toBe(sha256(WORKER_BUNDLE_PATH));
    expect(sha256(ANTIGRAVITY_LEGAL_PATH)).toBe(sha256(LEGAL_PATH));
    expect(sha256(ANTIGRAVITY_MANIFEST_PATH)).toBe(sha256(MANIFEST_PATH));
    expect(sha256(path.join(ANTIGRAVITY_VENDOR_ROOT, "package.json"))).toBe(
      sha256(path.join(VENDOR_ROOT, "package.json")),
    );
    expect(sha256(path.join(ANTIGRAVITY_VENDOR_ROOT, "LICENSE"))).toBe(
      sha256(path.join(VENDOR_ROOT, "LICENSE")),
    );
    expect(sha256(path.join(ANTIGRAVITY_VENDOR_ROOT, "lib", "index.js"))).toBe(
      sha256(path.join(VENDOR_ROOT, "lib", "index.js")),
    );
    expect(
      sha256(
        path.join(ANTIGRAVITY_VENDOR_ROOT, "prebuilds", `win32-${process.arch}.node`),
      ),
    ).toBe(sha256(path.join(VENDOR_ROOT, "prebuilds", `win32-${process.arch}.node`)));

    const distManifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      files?: Record<string, string>;
    };
    // mcp-server.mjs + mcp-server.mjs.LEGAL.txt + index-worker.mjs + 33 better-sqlite3 dosyası (LICENSE dahil)
    // + tree-sitter-worker.mjs + 4 wasm dosyası (tree-sitter/)
    expect(Object.keys(distManifest.files ?? {}).length).toBe(41);
    expect(distManifest.files?.["index-worker.mjs"]).toMatch(/^[0-9a-f]{64}$/);
    const workerBundleText = readFileSync(WORKER_BUNDLE_PATH, "utf8");
    expect(workerBundleText).toContain("SqliteGraphRepository");
    expect(/\bimport\s*\(\s*specifier\s*\)/.test(workerBundleText)).toBe(false);
    expect(/\bimport\s*\(\s*["']@causoryn\/storage-sqlite["']\s*\)/.test(workerBundleText)).toBe(
      false,
    );
    const stagedBundleText = readFileSync(ANTIGRAVITY_BUNDLE_PATH, "utf8");
    expect(stagedBundleText.startsWith("/* eslint-disable */")).toBe(true);
    const bundleBodyAfterBanner = stagedBundleText.slice(stagedBundleText.indexOf("\n") + 1);
    expect(
      /(\/\/|\/\*)\s*eslint-(disable|enable)\b/.test(bundleBodyAfterBanner),
      "sahnelenmiş bundle gövdesinde eslint --fix bozulmasına veya uyarıya yol açacak iç eslint-disable direktifi kalmamalı",
    ).toBe(false);
    const buildScriptSource = readFileSync(BUILD_SCRIPT, "utf8");
    expect(buildScriptSource).toContain("DÖRT çıktı");
    expect(buildScriptSource).toContain("integrations/antigravity/causoryn/scripts/");
    // The single-writer lock records its owner and is released only by that owner (build-lock.test.ts).
    expect(buildScriptSource).toContain("acquireBuildLock");
    expect(buildScriptSource).not.toMatch(/rmSync\(BUILD_LOCK_DIR/);
  }, 60_000);
});

/* ------------------------------------------------------------------ */
/* Gate 11 — bare bundle default-lib coverage                          */
/* ------------------------------------------------------------------ */

const TS_LIB_STAGED_DIR = path.join(DIST_DIR, "typescript-lib");
const ANTIGRAVITY_TS_LIB_DIR = path.join(ANTIGRAVITY_SCRIPTS_DIR, "typescript-lib");
const PINNED_TS_LIB_SOURCE_DIR = path.join(REPO_ROOT, "node_modules", "typescript", "lib");
const TS_LIB_FILE_PATTERN = /^lib(\..+)?\.d\.ts$/;

function listDefaultLibFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => TS_LIB_FILE_PATTERN.test(name))
    .sort();
}

interface IndexedStatus {
  /** `state=` value of the server's own "index ready:" stderr line. */
  readonly indexRunState: string;
  /** `data.index.latestSnapshot.state` read back through causoryn_status. */
  readonly snapshotState: string;
  readonly coverageRatio: number;
}

/**
 * Spawns a staged bundle outside the monorepo against a small TypeScript
 * workspace whose only external type information is the TypeScript default
 * library (Map, Array#map, ...), waits for the background index run to
 * finish and reads the snapshot state back through causoryn_status.
 */
async function indexWorkspaceWithBundle(
  cloneDir: string,
  workspaceDir: string,
): Promise<IndexedStatus> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CAUSORYN_CONFIG: JSON.stringify({
      workspaceId: "default",
      allowRoots: [workspaceDir],
      results: { maxNodes: 250, maxSymbols: 100 },
      autoIndex: true,
    }),
  };
  // A developer override would mask a missing staged lib directory.
  delete env["CAUSORYN_TS_LIB_DIR"];
  const session = startBundleProcess(path.join(cloneDir, "mcp-server.mjs"), cloneDir, env);
  try {
    const indexRunState = await session.waitFor(
      () => {
        for (const line of session.stderrLines) {
          const match = /index ready: .* state=(\w+)/.exec(line);
          if (match?.[1] !== undefined) return match[1];
        }
        return undefined;
      },
      "index ready line",
      90_000,
    );
    for (const message of initializeMessages("bundle-default-lib-test")) session.send(message);
    session.send({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "causoryn_status", arguments: {} },
    });
    const statusMessage = await session.waitFor(
      () => session.responses.get(2),
      "causoryn_status response",
      30_000,
    );
    const structured = (
      statusMessage.result as {
        structuredContent?: {
          coverage?: { coverageRatio?: number };
          data?: { index?: { latestSnapshot?: { state?: string } } };
        };
      }
    ).structuredContent;
    return {
      indexRunState,
      snapshotState: structured?.data?.index?.latestSnapshot?.state ?? "missing",
      coverageRatio: structured?.coverage?.coverageRatio ?? -1,
    };
  } finally {
    session.endInput();
    session.kill();
    await session.exited;
  }
}

/** Clone-like layout outside the monorepo; `withDefaultLib` copies dist/typescript-lib too. */
function stageBundleClone(withDefaultLib: boolean): { cloneDir: string; workspaceDir: string } {
  const root = makeTempCloneDir("causoryn-bundle-lib-");
  tempDirs.push(root);
  const cloneDir = path.join(root, "clone");
  const workspaceDir = path.join(root, "workspace");
  mkdirSync(cloneDir, { recursive: true });
  mkdirSync(path.join(workspaceDir, "src"), { recursive: true });
  cpSync(BUNDLE_PATH, path.join(cloneDir, "mcp-server.mjs"));
  cpSync(WORKER_BUNDLE_PATH, path.join(cloneDir, "index-worker.mjs"));
  cpSync(path.join(DIST_DIR, "node_modules"), path.join(cloneDir, "node_modules"), {
    recursive: true,
  });
  if (withDefaultLib) {
    cpSync(TS_LIB_STAGED_DIR, path.join(cloneDir, "typescript-lib"), { recursive: true });
  }
  writeFileSync(path.join(workspaceDir, "package.json"), '{"name":"lib-fixture","version":"1.0.0"}\n');
  writeFileSync(
    path.join(workspaceDir, "src", "inventory.ts"),
    [
      "export function countDistinct(values: number[]): number {",
      "  const seen = new Map<string, number>();",
      "  for (const label of values.map(String)) seen.set(label, (seen.get(label) ?? 0) + 1);",
      "  return seen.size + Object.keys({}).length;",
      "}",
      "",
    ].join("\n"),
  );
  return { cloneDir, workspaceDir };
}

describe("Gate 11 — bare bundle stages the TypeScript default lib", () => {
  it("POZİTİF: dist/typescript-lib and the Antigravity copy hold exactly the pinned lib*.d.ts set, byte for byte", () => {
    const expected = listDefaultLibFiles(PINNED_TS_LIB_SOURCE_DIR);
    expect(expected).toContain("lib.es2022.full.d.ts");
    for (const stagedDir of [TS_LIB_STAGED_DIR, ANTIGRAVITY_TS_LIB_DIR]) {
      expect(existsSync(stagedDir), `${stagedDir} was not staged`).toBe(true);
      expect(listDefaultLibFiles(stagedDir)).toEqual(expected);
      // Nothing but lib*.d.ts is staged next to them.
      expect(readdirSync(stagedDir).sort()).toEqual(expected);
    }
    for (const name of expected) {
      expect(sha256(path.join(TS_LIB_STAGED_DIR, name))).toBe(
        sha256(path.join(PINNED_TS_LIB_SOURCE_DIR, name)),
      );
      expect(sha256(path.join(ANTIGRAVITY_TS_LIB_DIR, name))).toBe(
        sha256(path.join(TS_LIB_STAGED_DIR, name)),
      );
    }
  }, 60_000);

  it("POZİTİF: a bundle clone outside the monorepo reaches state=ready with full TypeScript coverage", async () => {
    const { cloneDir, workspaceDir } = stageBundleClone(true);
    const status = await indexWorkspaceWithBundle(cloneDir, workspaceDir);
    expect(status).toEqual({ indexRunState: "ready", snapshotState: "ready", coverageRatio: 1 });
  }, 150_000);

  it("NEGATİF (control): the same clone without typescript-lib stays partial, so the ready assertion is meaningful", async () => {
    const { cloneDir, workspaceDir } = stageBundleClone(false);
    const status = await indexWorkspaceWithBundle(cloneDir, workspaceDir);
    expect(status.snapshotState).toBe("partial");
    expect(status.coverageRatio).toBeLessThan(1);
  }, 150_000);
});
