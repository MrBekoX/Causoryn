#!/usr/bin/env node
/**
 * Plugin pazaryeri başlatıcısı (`plugin-mcp-launcher.mjs`, K-021).
 *
 * İç içe `npx` alt-süreci açmadan kurulu plugin dizinindeki `package.json`
 * sürüm bütünlüğünü doğrular, `CAUSORYN_ASSET_ROOT` ortamını bağlar ve saf
 * `stdout` disipliniyle doğrudan `dist/mcp-server.mjs` modülünü yükler.
 *
 * `CAUSORYN_ASSET_ROOT`, sunucunun sidecar worker kaynaklarını (`native/`)
 * yüklediği kökü seçer. Tanımsız/boşsa doğrulanmış paket köküne bağlanır;
 * miras alınan bir değer (geliştirme override'ı) yalnızca mutlak, var olan ve
 * aynı doğrulanmış sürümdeki `causoryn` paketini (`native/` ile) gösteriyorsa
 * kabul edilir, aksi halde başlatıcı `2` ile fail-closed çıkar.
 *
 * Where `node` is looked up depends on the host (Windows searches the current
 * directory before PATH; an empty, `.` or other relative PATH entry resolves
 * against the current directory everywhere):
 * - ZCode starts this launcher with a plugin-root `cwd`, so the bare `node`
 *   is never resolved against the analyzed repository.
 * - Claude Code has no `cwd` field and starts the server in the project. On
 *   Windows its own check rewrites a bare `node` that the start folder or a
 *   relative PATH entry would supply to the copy on an absolute PATH entry, or
 *   refuses to start (measured on Claude Code 2.1.332). On POSIX nothing does:
 *   an empty, `.` or other relative PATH entry lets a `node` in the repository
 *   run (documented residual, derived from the PATH search rules, not measured
 *   on POSIX).
 * - Codex and Antigravity run the plugin-root launcher `scripts/causoryn-plugin`
 *   (the `.cmd` sibling on Windows), which enters the plugin root before
 *   `node` is looked up, and pass no `--project-dir`. Antigravity looks a bare
 *   `node` up from its own process directory and refuses to start the server
 *   when that reaches a planted executable (measured on agy 1.5.16).
 *
 * `--project-dir <dir>` (ZCode, Claude Code): the project directory, passed
 * explicitly instead of being left to the spawn directory. A usable value
 * (fully qualified, not UNC/device, an existing directory) becomes the
 * server's working directory just before the bundle loads, so `--allow-cwd`
 * applies its usual project-root safety check to it. Any other value is
 * ignored with a stderr note; the server then stays in the directory the host
 * started it in (the plugin root for ZCode, which `--allow-cwd` refuses, so the
 * server waits for MCP `roots/list`; the project for Claude Code). The flag is
 * never forwarded to the server.
 *
 * Refusals are visible to the host: a host shows why an MCP server did not
 * start only when the server answers its `initialize` request with a JSON-RPC
 * error (a process that just exits shows "connection closed"). Every refusal
 * (Node.js version, arguments, package.json, server bundle, CAUSORYN_ASSET_ROOT,
 * a bundle that fails to load) goes through `failStartup`: the reason goes to
 * stderr, every JSON-RPC request on stdin (whatever its method; Claude Code
 * sends `server/discover` before `initialize`) is answered with error -32000
 * "Causoryn could not start: <reason>" on stdout, and the launcher exits 2 once
 * the `initialize` answer is written. It also exits 2 when stdin ends, or no
 * `initialize` arrives within STARTUP_ERROR_WAIT_MS. Nothing else is written to
 * stdout.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveAssetRootOverride } from "./lib/asset-root.mjs";
import { checkSupportedNodeVersion } from "./lib/node-version-guard.mjs";

/** How long a refused start waits for the host's `initialize` request before it exits. */
const STARTUP_ERROR_WAIT_MS = 10_000;

/** JSON-RPC server error code of a refused start (implementation-defined range). */
const STARTUP_ERROR_CODE = -32000;

/**
 * The id and method of a JSON-RPC request line, or undefined for a
 * notification, an `id: null` request, a response, a batch or anything else.
 */
function requestOf(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined;
  if (typeof message.method !== "string") return undefined;
  if (typeof message.id !== "string" && typeof message.id !== "number") return undefined;
  return { id: message.id, method: message.method };
}

/**
 * Refuses the start visibly and never resolves: logs `reason` to stderr and
 * answers every JSON-RPC request with error -32000 until the host's
 * `initialize` request is answered, then exits 2. Hosts differ in what they
 * send first (Claude Code's default runtime sends `server/discover` before
 * `initialize`), so answering only the first request would leave `initialize`
 * to a dead process. Also exits 2 when stdin ends (after the answers already
 * written are flushed) or when no `initialize` arrives in time.
 */
function failStartup(reason) {
  console.error(`[causoryn-launcher] ${reason}`);
  return new Promise(() => {
    const message = `Causoryn could not start: ${reason}`;
    let finished = false;
    let pendingWrites = 0;
    const exit = () => process.exit(2);
    const timer = setTimeout(exit, STARTUP_ERROR_WAIT_MS);
    // No more requests are answered; exit once the answers in flight are written.
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (pendingWrites === 0) exit();
    };
    // A host that already closed stdout cannot read the answers either.
    process.stdout.on("error", exit);
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (finished) return;
      const request = requestOf(line);
      if (request === undefined) return;
      const response = { jsonrpc: "2.0", id: request.id, error: { code: STARTUP_ERROR_CODE, message } };
      pendingWrites += 1;
      process.stdout.write(`${JSON.stringify(response)}\n`, () => {
        pendingWrites -= 1;
        if (finished && pendingWrites === 0) exit();
      });
      if (request.method === "initialize") finish();
    });
    lines.on("close", finish);
  });
}

const nodeVersionCheck = checkSupportedNodeVersion();
if (!nodeVersionCheck.ok) await failStartup(nodeVersionCheck.message);

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PKG_JSON_PATH = path.join(PKG_ROOT, "package.json");
const MCP_BUNDLE_PATH = path.join(PKG_ROOT, "dist", "mcp-server.mjs");

/** Splits the launcher's own flags from the server's; `error` names the first invalid one. */
function parseLauncherArgs(argv) {
  let cliExpectedVersion;
  /** undefined: flag absent; { value: undefined }: flag without a value. */
  let projectDirArg;
  const forwardedArgs = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--project-dir") {
      const next = argv[i + 1];
      // A host that drops an empty substitution leaves the next flag here.
      if (next === undefined || next.startsWith("-")) {
        projectDirArg = { value: undefined };
      } else {
        projectDirArg = { value: next };
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--project-dir=")) {
      projectDirArg = { value: token.slice("--project-dir=".length) };
      continue;
    }
    if (token === "--expected-version") {
      const next = argv[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith("-")) {
        return { error: "--expected-version requires a valid version value" };
      }
      cliExpectedVersion = next.trim();
      i += 1;
      continue;
    }
    if (token.startsWith("--expected-version=")) {
      const inlineVal = token.slice("--expected-version=".length).trim();
      if (inlineVal.length === 0 || inlineVal.startsWith("-")) {
        return { error: "--expected-version does not accept an empty or invalid value" };
      }
      cliExpectedVersion = inlineVal;
      continue;
    }
    forwardedArgs.push(token);
  }

  return { cliExpectedVersion, projectDirArg, forwardedArgs };
}

/** `C:\...` / `C:/...` on win32, `/...` elsewhere; never UNC (`\\host`, `//host`) or device paths. */
function isFullyQualifiedLocalPath(value) {
  if (/^(?:\\\\|\/\/|\\\/|\/\\)/.test(value)) return false;
  if (process.platform === "win32") return /^[A-Za-z]:[\\/]/.test(value);
  return value.startsWith("/");
}

/**
 * Checks a `--project-dir` value lexically first (so a UNC value never reaches
 * the filesystem, which would open an SMB connection), then on disk.
 */
function checkProjectDir(value) {
  if (value === undefined) return { ok: false, reason: "no value" };
  if (value.trim().length === 0) return { ok: false, reason: "empty value" };
  if (value.includes("\0")) return { ok: false, reason: "NUL byte" };
  if (value.includes("${")) return { ok: false, reason: "unexpanded host variable" };
  if (!isFullyQualifiedLocalPath(value)) {
    return { ok: false, reason: "not a fully qualified local path" };
  }
  try {
    if (!statSync(value).isDirectory()) return { ok: false, reason: "not a directory" };
  } catch {
    return { ok: false, reason: "directory not found" };
  }
  return { ok: true, dir: value };
}

function enterProjectDir(projectDirArg) {
  if (projectDirArg === undefined) return;
  const check = checkProjectDir(projectDirArg.value);
  let reason = check.ok ? undefined : check.reason;
  if (check.ok) {
    try {
      process.chdir(check.dir);
    } catch (error) {
      reason = `cannot enter it: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (reason !== undefined) {
    console.error(
      `[causoryn-launcher] --project-dir ignored (${reason}); the server starts in ${process.cwd()}`,
    );
  }
}

/**
 * Reads this package's version and checks it against the pins
 * (`--expected-version`, CAUSORYN_EXPECTED_VERSION); `error` says why not.
 */
function verifyPackageVersion(cliExpectedVersion) {
  let pkgRaw;
  try {
    pkgRaw = JSON.parse(readFileSync(PKG_JSON_PATH, "utf8"));
  } catch (error) {
    return { error: `could not read package.json: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (
    typeof pkgRaw !== "object" ||
    pkgRaw === null ||
    pkgRaw.name !== "causoryn" ||
    typeof pkgRaw.version !== "string"
  ) {
    return { error: `invalid plugin package.json: ${PKG_JSON_PATH}` };
  }

  const envExpectedVersion = process.env["CAUSORYN_EXPECTED_VERSION"]?.trim();
  if (
    cliExpectedVersion !== undefined &&
    envExpectedVersion !== undefined &&
    envExpectedVersion.length > 0 &&
    cliExpectedVersion !== envExpectedVersion
  ) {
    return {
      error: `conflicting version pins: --expected-version=${cliExpectedVersion}, CAUSORYN_EXPECTED_VERSION=${envExpectedVersion}`,
    };
  }

  const expectedVersion =
    cliExpectedVersion ??
    (envExpectedVersion !== undefined && envExpectedVersion.length > 0
      ? envExpectedVersion
      : undefined);

  if (expectedVersion !== undefined && pkgRaw.version !== expectedVersion) {
    return { error: `version mismatch: expected ${expectedVersion}, found ${pkgRaw.version}` };
  }
  return { version: pkgRaw.version };
}

const parsedArgs = parseLauncherArgs(process.argv.slice(2));
if (parsedArgs.error !== undefined) await failStartup(parsedArgs.error);
const { cliExpectedVersion, projectDirArg, forwardedArgs } = parsedArgs;

const packageCheck = verifyPackageVersion(cliExpectedVersion);
if (packageCheck.error !== undefined) await failStartup(packageCheck.error);
const verifiedVersion = packageCheck.version;

if (!existsSync(MCP_BUNDLE_PATH)) {
  await failStartup(`MCP server bundle not found: ${MCP_BUNDLE_PATH}`);
}

// The asset root the server must use (see lib/asset-root.mjs): this verified
// package when CAUSORYN_ASSET_ROOT is unset or blank, otherwise the realpath
// of a valid same-version override.
const rawAssetRoot = process.env["CAUSORYN_ASSET_ROOT"];
const assetRoot = resolveAssetRootOverride(rawAssetRoot, PKG_ROOT, verifiedVersion);
if (!assetRoot.ok) {
  await failStartup(`CAUSORYN_ASSET_ROOT rejected (${assetRoot.reason}): ${rawAssetRoot?.trim()}`);
}
process.env["CAUSORYN_ASSET_ROOT"] = assetRoot.root;

const mcpArgs =
  forwardedArgs.length === 0 || forwardedArgs[0] === "mcp"
    ? forwardedArgs
    : ["mcp", ...forwardedArgs];
process.argv = [process.argv[0] ?? process.execPath, MCP_BUNDLE_PATH, ...mcpArgs];

// Last step before the bundle loads: every path above is absolute or derived
// from this file's location, so the directory change affects only the server.
enterProjectDir(projectDirArg);

try {
  await import(pathToFileURL(MCP_BUNDLE_PATH).href);
} catch (error) {
  // The stack stays in the host's log; the host's answer carries the message.
  if (error instanceof Error && error.stack !== undefined) console.error(error.stack);
  await failStartup(
    `the MCP server bundle could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
  );
}
