/**
 * Builds the tree-sitter worker.
 *
 *   node scripts/build-tree-sitter-worker.mjs [--with-test-entry] [--force]
 *
 * Output (native/tree-sitter-worker/dist/, ignored by git):
 *
 *   worker.mjs                  esbuild bundle of adapters/jvm-php/src/worker/main.ts with web-tree-sitter
 *                               bundled in and grammars.lock.json embedded (the SHA-256 and size of the
 *                               runtime wasm and of each grammar)
 *   tree-sitter/                the assets directory the bundle reads at run time, next to the bundle:
 *     web-tree-sitter.wasm      the runtime wasm (from the installed web-tree-sitter package)
 *     tree-sitter-<lang>.wasm   the three vendored grammars
 *   test-worker.mjs             only with --with-test-entry: the test-only entry (parse-only language
 *                               supports and explicit limits); never shipped
 *
 * Every source wasm is hashed against the lock before it is copied, so a tampered or mismatching file
 * stops the build. Files are written atomically, and the build is skipped when every output is newer
 * than every input (unless --force). Bundles are byte-identical for identical inputs.
 */
import { build } from "esbuild";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER_DIR = path.join(ROOT, "native", "tree-sitter-worker");
const OUT_DIR = path.join(WORKER_DIR, "dist");
const ASSETS_DIR = path.join(OUT_DIR, "tree-sitter");
const LOCK_PATH = path.join(WORKER_DIR, "grammars.lock.json");
const SOURCE_DIR = path.join(ROOT, "adapters", "jvm-php", "src", "worker");
const RUNTIME_WASM_SOURCE = path.join(ROOT, "node_modules", "web-tree-sitter", "web-tree-sitter.wasm");
const RUNTIME_WASM_NAME = "web-tree-sitter.wasm";
const RUNTIME_JS_SOURCE = path.join(ROOT, "node_modules", "web-tree-sitter", "web-tree-sitter.js");
const LANGUAGE_IDS = ["java", "kotlin", "php"];

const BUNDLES = {
  production: { file: "worker.mjs", entry: path.join(SOURCE_DIR, "main.ts") },
  test: {
    file: "test-worker.mjs",
    entry: path.join(ROOT, "tests", "helpers", "tree-sitter-worker-test-entry.ts"),
    extraInputs: [
      path.join(ROOT, "tests", "helpers", "parse-only-language.ts"),
      path.join(ROOT, "tests", "helpers", "tree-sitter-worker-process.ts"),
    ],
  },
};

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function listFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files.sort();
}

/** Reads a source wasm and refuses it unless its size and SHA-256 equal the lock. */
function readLocked(file, expected, label) {
  const bytes = readFileSync(file);
  if (bytes.length !== expected.bytes || sha256(bytes) !== expected.sha256) {
    throw new Error(`${label} does not match grammars.lock.json (size or SHA-256 differs); refusing to build`);
  }
  return bytes;
}

/** The lock the bundle embeds, and the verified bytes of every asset. */
function loadLock() {
  const lock = JSON.parse(readFileSync(LOCK_PATH, "utf8"));
  const runtimeLock = lock.runtime.files[RUNTIME_WASM_NAME];
  const runtimeJsLock = lock.runtime.files["web-tree-sitter.js"];
  if (runtimeJsLock === undefined) {
    throw new Error("web-tree-sitter.js entry is missing from grammars.lock.json; refusing to build");
  }
  readLocked(RUNTIME_JS_SOURCE, runtimeJsLock, "web-tree-sitter.js");
  const assets = new Map();
  assets.set(RUNTIME_WASM_NAME, readLocked(RUNTIME_WASM_SOURCE, runtimeLock, RUNTIME_WASM_NAME));
  const embedded = {
    runtime: { [RUNTIME_WASM_NAME]: { sha256: runtimeLock.sha256, bytes: runtimeLock.bytes } },
    grammars: {},
  };
  for (const id of LANGUAGE_IDS) {
    const entry = lock.grammars[id];
    const name = path.basename(entry.file);
    assets.set(name, readLocked(path.join(WORKER_DIR, entry.file), entry, name));
    embedded.grammars[id] = { file: name, sha256: entry.sha256, bytes: entry.bytes };
  }
  return { embedded, assets };
}

function inputsOf(names) {
  const inputs = [
    fileURLToPath(import.meta.url),
    LOCK_PATH,
    RUNTIME_WASM_SOURCE,
    path.join(ROOT, "node_modules", "web-tree-sitter", "package.json"),
    path.join(ROOT, "node_modules", "web-tree-sitter", "web-tree-sitter.js"),
    ...listFiles(SOURCE_DIR),
    ...LANGUAGE_IDS.map((id) => path.join(WORKER_DIR, "grammars", `tree-sitter-${id}.wasm`)),
  ];
  for (const name of names) {
    inputs.push(BUNDLES[name].entry, ...(BUNDLES[name].extraInputs ?? []));
  }
  return inputs.filter((file) => existsSync(file));
}

function outputsOf(names) {
  return [
    ...names.map((name) => path.join(OUT_DIR, BUNDLES[name].file)),
    path.join(ASSETS_DIR, RUNTIME_WASM_NAME),
    ...LANGUAGE_IDS.map((id) => path.join(ASSETS_DIR, `tree-sitter-${id}.wasm`)),
  ];
}

function isUpToDate(names) {
  const outputs = outputsOf(names);
  if (!outputs.every((file) => existsSync(file))) return false;
  const oldestOutput = Math.min(...outputs.map((file) => statSync(file).mtimeMs));
  const newestInput = Math.max(...inputsOf(names).map((file) => statSync(file).mtimeMs));
  return oldestOutput >= newestInput;
}

/**
 * Writes `bytes` to `file` atomically (temporary file in the same directory, then rename). A file
 * that already holds the same bytes is left alone (a running worker may have it open on Windows);
 * its modification time is refreshed so the up-to-date check sees it as current.
 */
function writeAtomically(file, bytes) {
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file) && Buffer.compare(readFileSync(file), bytes) === 0) {
    const now = new Date();
    try {
      utimesSync(file, now, now);
    } catch {
      // The content is right; a stale timestamp only costs one more build next time.
    }
    return;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, bytes);
  try {
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

async function bundle(name, embedded) {
  const spec = BUNDLES[name];
  const outfile = path.join(OUT_DIR, spec.file);
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [spec.entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    write: false,
    define: { __TREE_SITTER_LOCK__: JSON.stringify(embedded) },
    // Dependencies carry their own lint directives; the bundle is generated and not linted.
    banner: { js: "/* eslint-disable */" },
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
  });
  const output = (result.outputFiles ?? []).find((item) => path.resolve(item.path) === path.resolve(outfile));
  if (output === undefined) throw new Error(`esbuild did not produce ${spec.file}`);
  const text = output.text.replace(/(\/\/|\/\*)\s*eslint-(disable|enable)\b/gu, (match, open, kind, offset) =>
    offset === 0 ? match : `${open} [bundled-lint-directive] ${kind}`,
  );
  writeAtomically(outfile, Buffer.from(text, "utf8"));
}

/**
 * Builds the worker bundle (and the test entry when asked) and its assets.
 * @param {{ withTestEntry?: boolean, force?: boolean }} [options]
 * @returns {Promise<{ built: boolean, outDir: string }>}
 */
export async function buildTreeSitterWorker(options = {}) {
  const names = options.withTestEntry === true ? ["production", "test"] : ["production"];
  if (options.force !== true && isUpToDate(names)) return { built: false, outDir: OUT_DIR };
  const { embedded, assets } = loadLock();
  for (const [name, bytes] of assets) writeAtomically(path.join(ASSETS_DIR, name), bytes);
  for (const name of names) await bundle(name, embedded);
  return { built: true, outDir: OUT_DIR };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = new Set(process.argv.slice(2));
  const result = await buildTreeSitterWorker({ withTestEntry: args.has("--with-test-entry"), force: args.has("--force") });
  console.error(`[build:tree-sitter-worker] ${result.built ? "built" : "up to date"}: ${path.relative(ROOT, result.outDir)}`);
}
