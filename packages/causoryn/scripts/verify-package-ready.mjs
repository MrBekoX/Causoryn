#!/usr/bin/env node
/**
 * Fail-closed `prepack` readiness gate for `packages/causoryn` (K-021 / F-P0-02 / F-P1-01).
 *
 * Verifies every release artifact BEFORE `npm pack` or `npm publish`:
 * 1. `dist/mcp-server.mjs`, `dist/bundle-manifest.json`, `dist/node_modules/better-sqlite3/LICENSE`,
 *    and `dist/typescript-lib/lib.es2022.full.d.ts` exist and every `bundle-manifest.json` entry
 *    matches its recorded SHA-256.
 * 2. `THIRD-PARTY-NOTICES.md` and `licenses/{Apache-2.0.txt,TypeScript-ThirdPartyNoticeText.txt,better-sqlite3-LICENSE.txt}`
 *    exist and preserve all required copyright/license notices.
 * 3. `native/roslyn-worker/{Causoryn.RoslynWorker.dll,Microsoft.CodeAnalysis.CSharp.dll}` exist,
 *    ZERO localized `*.resources.dll` files exist under `native/roslyn-worker`, and binary scan
 *    of `Causoryn.RoslynWorker.dll` finds ZERO leaked user paths (`Users\`, `/Users/`, `/home/`)
 *    or `.pdb` references.
 * 3b. `native/python-worker/worker.py`, `native/python-worker/causoryn_pyworker/__init__.py`, and
 *    non-empty staged `causoryn_pyworker/*.py` package modules exist with ZERO `.pyc`/`.pyo` files.
 * 4. `package.json#mcpName === "io.github.mrbekox/causoryn"` and `package.json#bin.causoryn`
 *    is the launcher `scripts/causoryn.cmd` (F20).
 * 5. Published entry scripts (`scripts/causoryn.cmd`, `lib/windows-argv.mjs`, `causoryn.mjs`,
 *    `plugin-mcp-launcher.mjs`, `lib/node-version-guard.mjs`, `lib/asset-root.mjs`, and the
 *    plugin-root launchers `causoryn-plugin` / `causoryn-plugin.cmd`)
 *    exist and contain ZERO `\r` (0x0d) bytes (pure LF).
 * 6. On POSIX, `scripts/causoryn-plugin` (run directly by a host) is executable (mode 0755),
 *    so the packed tarball carries the exec bit.
 * 7. `dist/index.js` and every published `dist/**\/*.d.ts` (outside `dist/typescript-lib` and
 *    `dist/node_modules`) name ZERO private `@causoryn/*` packages.
 * 8. The Java/Kotlin/PHP worker is complete: `dist/tree-sitter-worker.mjs` and the four wasm files in
 *    `dist/tree-sitter/` exist, `bundle-manifest.json` lists all five with the hash of the file on
 *    disk, and every wasm is the one the lock embedded in the worker bundle names.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PKG_DIR = path.dirname(SCRIPT_DIR);

const EXPECTED_MCP_NAME = "io.github.mrbekox/causoryn";
const EXPECTED_BIN = "scripts/causoryn.cmd";

const REQUIRED_NOTICE_STRINGS = [
  "Apache License",
  "Gary Court",
  "Model Context Protocol",
  "Colin McDonnell",
  "Evgeny Poberezkin",
  "Joshua Wise",
  "Microsoft Corporation",
  "Max Brunsfeld",
  "Ayman Nadeem",
  "Amaan Qureshi",
  "Josh Vera",
];

const REQUIRED_LICENSE_FILES = [
  path.join("licenses", "Apache-2.0.txt"),
  path.join("licenses", "TypeScript-ThirdPartyNoticeText.txt"),
  path.join("licenses", "better-sqlite3-LICENSE.txt"),
];

const PURE_LF_SCRIPTS = [
  // The npm bin (F20): one file read by POSIX sh and by cmd.exe; a CR would
  // end up in sh's last argument.
  path.join("scripts", "causoryn.cmd"),
  path.join("scripts", "lib", "windows-argv.mjs"),
  path.join("scripts", "causoryn.mjs"),
  path.join("scripts", "plugin-mcp-launcher.mjs"),
  path.join("scripts", "lib", "node-version-guard.mjs"),
  path.join("scripts", "lib", "asset-root.mjs"),
  // The plugin-root launchers a host manifest runs (Codex): POSIX sh reads
  // the extensionless one, where a CR would end up in the last argument; the
  // .cmd one stays LF like every other shipped script (.gitattributes).
  path.join("scripts", "causoryn-plugin"),
  path.join("scripts", "causoryn-plugin.cmd"),
];

/** Scripts a host runs directly on POSIX; they must keep the exec bit (mode 0755). */
const POSIX_EXECUTABLE_SCRIPTS = [path.join("scripts", "causoryn-plugin")];

const LEAKED_BINARY_PATTERNS = [
  { label: "Windows user path", pattern: /[A-Za-z]:\\Users\\/i },
  { label: "macOS user path", pattern: /\/Users\// },
  { label: "Linux home path", pattern: /\/home\// },
  { label: "PDB reference", pattern: /\.pdb\b/i },
];

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/** The tree-sitter worker bundle, relative to `dist/`. */
const TREE_SITTER_WORKER_FILE = "tree-sitter-worker.mjs";

/** The wasm files the worker loads from `dist/tree-sitter/` (the runtime and the three grammars). */
const TREE_SITTER_ASSET_FILES = [
  "tree-sitter/web-tree-sitter.wasm",
  "tree-sitter/tree-sitter-java.wasm",
  "tree-sitter/tree-sitter-kotlin.wasm",
  "tree-sitter/tree-sitter-php.wasm",
];

/** Every file the package must carry for the Java, Kotlin and PHP worker, relative to `dist/`. */
export const TREE_SITTER_DIST_FILES = [TREE_SITTER_WORKER_FILE, ...TREE_SITTER_ASSET_FILES];

/** The lock the worker bundle embeds, as esbuild writes it: one `var define_TREE_SITTER_LOCK_default = {...};` line. */
const EMBEDDED_LOCK_LINE = /^var define_TREE_SITTER_LOCK_default = (\{.*\});\s*$/mu;

/**
 * Reads the pins out of the grammar lock that the worker bundle embeds: a map from each wasm file
 * name to its `{ sha256, bytes }`. The literal is turned into JSON and parsed; nothing from the bundle
 * is evaluated.
 */
export function readEmbeddedTreeSitterPins(bundleText) {
  const match = EMBEDDED_LOCK_LINE.exec(bundleText);
  if (match === null) {
    throw new Error(`[verify-package-ready] ${TREE_SITTER_WORKER_FILE} embeds no grammar lock that can be read`);
  }
  let lock;
  try {
    lock = JSON.parse(match[1].replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_]*)\s*:/gu, '$1"$2":'));
  } catch {
    throw new Error(`[verify-package-ready] the grammar lock embedded in ${TREE_SITTER_WORKER_FILE} is not readable`);
  }
  const pins = new Map();
  const add = (name, entry) => {
    if (typeof name === "string" && typeof entry?.sha256 === "string" && Number.isInteger(entry?.bytes)) {
      pins.set(name, { sha256: entry.sha256.toLowerCase(), bytes: entry.bytes });
    }
  };
  for (const [name, entry] of Object.entries(lock?.runtime ?? {})) add(name, entry);
  for (const entry of Object.values(lock?.grammars ?? {})) add(entry?.file, entry);
  return pins;
}

/**
 * Checks the tree-sitter worker files of a staged `dist/`: each one exists, the manifest lists it with
 * the hash of the file on disk, and each wasm equals ITS OWN pin in the grammar lock that the worker
 * bundle embeds, keyed by file name (the worker refuses a wasm that differs from that lock when it
 * starts, so a package whose wasm and bundle disagree would parse nothing). `dist/tree-sitter/` holds
 * nothing but the four pinned files: a leftover temporary file or an obsolete grammar would be
 * published without any hash covering it.
 */
export function verifyTreeSitterWorkerArtifacts(distDir, manifestFiles) {
  const distBoundary = distDir.endsWith(path.sep) ? distDir : `${distDir}${path.sep}`;
  const hashes = new Map();
  for (const relPath of TREE_SITTER_DIST_FILES) {
    const file = path.resolve(distDir, ...relPath.split("/"));
    if (!file.startsWith(distBoundary) || !existsSync(file) || !statSync(file).isFile()) {
      throw new Error(`[verify-package-ready] missing tree-sitter worker artifact: dist/${relPath}`);
    }
    const actual = sha256File(file);
    const recorded = manifestFiles[relPath];
    if (typeof recorded !== "string") {
      throw new Error(`[verify-package-ready] bundle-manifest.json does not list dist/${relPath}`);
    }
    if (recorded.toLowerCase() !== actual) {
      throw new Error(
        `[verify-package-ready] SHA-256 mismatch for ${relPath}: manifest ${recorded}, file ${actual}`,
      );
    }
    hashes.set(relPath, { sha256: actual, bytes: statSync(file).size });
  }
  const pins = readEmbeddedTreeSitterPins(readFileSync(path.join(distDir, TREE_SITTER_WORKER_FILE), "utf8"));
  for (const relPath of TREE_SITTER_ASSET_FILES) {
    const pin = pins.get(path.posix.basename(relPath));
    const actual = hashes.get(relPath);
    if (pin === undefined || pin.sha256 !== actual.sha256 || pin.bytes !== actual.bytes) {
      throw new Error(
        `[verify-package-ready] ${relPath} is not the file the lock embedded in ${TREE_SITTER_WORKER_FILE} pins for it (SHA-256 ${actual.sha256})`,
      );
    }
  }
  const pinned = new Set(TREE_SITTER_ASSET_FILES.map((relPath) => path.posix.basename(relPath)));
  for (const entry of readdirSync(path.join(distDir, "tree-sitter"), { withFileTypes: true })) {
    if (!entry.isFile() || !pinned.has(entry.name)) {
      throw new Error(
        `[verify-package-ready] dist/tree-sitter/${entry.name} is not one of the four pinned assets; no hash covers it`,
      );
    }
  }
}

function collectFilesRecursive(rootDir) {
  const results = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  };
  walk(rootDir);
  return results;
}

export function scanRoslynBinaryClean(dllPath) {
  const raw = readFileSync(dllPath);
  const latin1 = raw.toString("latin1");
  const utf16 = raw.toString("utf16le");
  for (const check of LEAKED_BINARY_PATTERNS) {
    if (check.pattern.test(latin1) || check.pattern.test(utf16)) {
      throw new Error(
        `[verify-package-ready] Roslyn binary contains leaked ${check.label} (${dllPath}) — rebuild with Release + -p:DebugType=none -p:ContinuousIntegrationBuild=true`,
      );
    }
  }
}

export function verifyPackageReady(pkgDir = DEFAULT_PKG_DIR) {
  const resolvedPkgDir = path.resolve(pkgDir);

  // 1) package.json#mcpName check
  const pkgJsonPath = path.join(resolvedPkgDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    throw new Error(`[verify-package-ready] missing package.json: ${pkgJsonPath}`);
  }
  const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  if (pkgJson?.mcpName !== EXPECTED_MCP_NAME) {
    throw new Error(
      `[verify-package-ready] package.json#mcpName mismatch: expected "${EXPECTED_MCP_NAME}", found "${String(pkgJson?.mcpName)}"`,
    );
  }
  // F20: the npm bin is the launcher that starts the CLI with npm's own node,
  // not a `#!/usr/bin/env node` script that looks node up on PATH.
  if (pkgJson?.bin?.causoryn !== EXPECTED_BIN) {
    throw new Error(
      `[verify-package-ready] package.json#bin.causoryn mismatch: expected "${EXPECTED_BIN}", found "${String(pkgJson?.bin?.causoryn)}"`,
    );
  }

  const rootLicensePath = path.join(resolvedPkgDir, "LICENSE");
  if (!existsSync(rootLicensePath)) {
    throw new Error(`[verify-package-ready] missing package LICENSE: ${rootLicensePath}`);
  }

  // 2) Required dist files + bundle-manifest.json SHA-256 verification
  const distDir = path.join(resolvedPkgDir, "dist");
  const requiredDistPaths = [
    path.join(distDir, "index.js"),
    path.join(distDir, "mcp-server.mjs"),
    path.join(distDir, "mcp-server.mjs.LEGAL.txt"),
    path.join(distDir, "index-worker.mjs"),
    path.join(distDir, "bundle-manifest.json"),
    path.join(distDir, "node_modules", "better-sqlite3", "LICENSE"),
    path.join(distDir, "typescript-lib", "lib.es2022.full.d.ts"),
  ];
  for (const reqPath of requiredDistPaths) {
    if (!existsSync(reqPath)) {
      throw new Error(`[verify-package-ready] missing required dist artifact: ${reqPath}`);
    }
  }

  // 2b) Published dist/index.js must be self-contained (zero @causoryn/* runtime imports)
  const cliEntryText = readFileSync(path.join(distDir, "index.js"), "utf8");
  for (const pattern of [
    /\bfrom\s+["']@causoryn\//,
    /\bimport\s+["']@causoryn\//,
    /\bimport\s*\(\s*["']@causoryn\//,
    /\brequire\s*\(\s*["']@causoryn\//,
  ]) {
    if (pattern.test(cliEntryText)) {
      throw new Error(
        "[verify-package-ready] dist/index.js contains a @causoryn/* runtime import specifier (run build:package to bundle CLI)",
      );
    }
  }

  // 2c) Published type declarations must not name a private @causoryn/* workspace package either:
  //     those packages are not on npm, so a TypeScript consumer would get TS2307 (or silent `any`
  //     under skipLibCheck). dist/typescript-lib (TypeScript's own lib) and the vendored
  //     dist/node_modules are third-party files and are not scanned.
  const declarationSpecifier = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*|\brequire\s*\(\s*)["']@causoryn\//;
  const skippedDistDirs = new Set([path.join(distDir, "typescript-lib"), path.join(distDir, "node_modules")]);
  const declarationFiles = collectFilesRecursive(distDir).filter(
    (file) =>
      file.endsWith(".d.ts") &&
      ![...skippedDistDirs].some((skipped) => file === skipped || file.startsWith(skipped + path.sep)),
  );
  for (const declarationFile of declarationFiles) {
    if (declarationSpecifier.test(readFileSync(declarationFile, "utf8"))) {
      const relative = path.relative(pkgDir, declarationFile).split(path.sep).join("/");
      throw new Error(
        `[verify-package-ready] ${relative} .d.ts names a private @causoryn/* package (declare the public types inside packages/causoryn)`,
      );
    }
  }

  const manifestPath = path.join(distDir, "bundle-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const filesMap = manifest?.files;
  if (typeof filesMap !== "object" || filesMap === null || Array.isArray(filesMap)) {
    throw new Error("[verify-package-ready] bundle-manifest.json files field must be an object");
  }
  const entries = Object.entries(filesMap);
  if (
    entries.length === 0 ||
    typeof filesMap["mcp-server.mjs"] !== "string" ||
    typeof filesMap["node_modules/better-sqlite3/LICENSE"] !== "string"
  ) {
    throw new Error(
      "[verify-package-ready] bundle-manifest.json must record mcp-server.mjs and node_modules/better-sqlite3/LICENSE",
    );
  }

  const distBoundary = distDir.endsWith(path.sep) ? distDir : `${distDir}${path.sep}`;
  for (const [relPath, expectedSha] of entries) {
    if (typeof expectedSha !== "string" || !/^[0-9a-f]{64}$/i.test(expectedSha)) {
      throw new Error(
        `[verify-package-ready] invalid SHA-256 digest in bundle-manifest.json (${relPath}): ${String(expectedSha)}`,
      );
    }
    const targetFile = path.resolve(distDir, ...relPath.split("/"));
    if (!targetFile.startsWith(distBoundary)) {
      throw new Error(`[verify-package-ready] unsafe bundle-manifest path: ${relPath}`);
    }
    if (!existsSync(targetFile)) {
      throw new Error(`[verify-package-ready] bundle-manifest entry missing on disk: ${relPath}`);
    }
    const actualSha = sha256File(targetFile);
    if (actualSha !== expectedSha.toLowerCase()) {
      throw new Error(
        `[verify-package-ready] SHA-256 mismatch for ${relPath}: expected ${expectedSha}, found ${actualSha}`,
      );
    }
  }

  // 2d) The Java/Kotlin/PHP worker bundle and its wasm files
  verifyTreeSitterWorkerArtifacts(distDir, filesMap);

  // 3) Third-party notices and standalone license texts
  const noticesPath = path.join(resolvedPkgDir, "THIRD-PARTY-NOTICES.md");
  if (!existsSync(noticesPath)) {
    throw new Error(`[verify-package-ready] missing THIRD-PARTY-NOTICES.md: ${noticesPath}`);
  }
  const noticesText = readFileSync(noticesPath, "utf8");
  for (const requiredNotice of REQUIRED_NOTICE_STRINGS) {
    if (!noticesText.includes(requiredNotice)) {
      throw new Error(
        `[verify-package-ready] THIRD-PARTY-NOTICES.md missing required attribution: "${requiredNotice}"`,
      );
    }
  }
  for (const relLic of REQUIRED_LICENSE_FILES) {
    const licPath = path.join(resolvedPkgDir, relLic);
    if (!existsSync(licPath)) {
      throw new Error(`[verify-package-ready] missing required license file: ${licPath}`);
    }
  }

  // 4) Flat Roslyn worker DLL staging, zero localized *.resources.dll, zero leaked user paths / .pdb
  const roslynDir = path.join(resolvedPkgDir, "native", "roslyn-worker");
  const roslynWorkerDll = path.join(roslynDir, "Causoryn.RoslynWorker.dll");
  const requiredRoslynFiles = [
    "Causoryn.RoslynWorker.dll",
    "Causoryn.RoslynWorker.deps.json",
    "Causoryn.RoslynWorker.runtimeconfig.json",
    "Microsoft.CodeAnalysis.dll",
    "Microsoft.CodeAnalysis.CSharp.dll",
  ];
  for (const fileName of requiredRoslynFiles) {
    const filePath = path.join(roslynDir, fileName);
    if (!existsSync(filePath)) {
      throw new Error(`[verify-package-ready] missing Roslyn runtime artifact: ${filePath}`);
    }
  }
  const roslynFiles = collectFilesRecursive(roslynDir);
  for (const rf of roslynFiles) {
    const lower = rf.toLowerCase();
    if (lower.endsWith(".resources.dll")) {
      throw new Error(
        `[verify-package-ready] localized satellite assembly (*.resources.dll) must not be packaged: ${rf}`,
      );
    }
    if (lower.endsWith(".pdb")) {
      throw new Error(`[verify-package-ready] PDB debug symbols must not be packaged: ${rf}`);
    }
  }
  scanRoslynBinaryClean(roslynWorkerDll);

  // 4b) Python worker entrypoint + causoryn_pyworker package staging (non-empty .py files, zero bytecode)
  const pythonWorkerDir = path.join(resolvedPkgDir, "native", "python-worker");
  const pythonEntryPath = path.join(pythonWorkerDir, "worker.py");
  if (!existsSync(pythonEntryPath) || !statSync(pythonEntryPath).isFile()) {
    throw new Error(`[verify-package-ready] missing Python worker entrypoint: ${pythonEntryPath}`);
  }
  if (statSync(pythonEntryPath).size === 0) {
    throw new Error(`[verify-package-ready] empty Python worker entrypoint: ${pythonEntryPath}`);
  }
  const pyPkgDir = path.join(pythonWorkerDir, "causoryn_pyworker");
  if (!existsSync(pyPkgDir) || !statSync(pyPkgDir).isDirectory()) {
    throw new Error(`[verify-package-ready] missing Python worker package directory: ${pyPkgDir}`);
  }
  const pyPkgInitPath = path.join(pyPkgDir, "__init__.py");
  if (!existsSync(pyPkgInitPath) || !statSync(pyPkgInitPath).isFile()) {
    throw new Error(
      `[verify-package-ready] missing Python worker package marker: ${pyPkgInitPath}`,
    );
  }
  if (statSync(pyPkgInitPath).size === 0) {
    throw new Error(
      `[verify-package-ready] empty Python worker package marker: ${pyPkgInitPath}`,
    );
  }
  const pythonWorkerFiles = collectFilesRecursive(pythonWorkerDir);
  for (const pf of pythonWorkerFiles) {
    const lower = pf.toLowerCase();
    if (lower.endsWith(".pyc") || lower.endsWith(".pyo")) {
      throw new Error(
        `[verify-package-ready] Python bytecode (*.pyc/*.pyo) must not be packaged: ${pf}`,
      );
    }
  }
  const pyPkgPyFiles = collectFilesRecursive(pyPkgDir).filter((filePath) =>
    filePath.toLowerCase().endsWith(".py"),
  );
  if (pyPkgPyFiles.length < 2) {
    throw new Error(
      `[verify-package-ready] incomplete Python worker package staging under ${pyPkgDir} (expected __init__.py plus staged submodule .py files, found ${String(pyPkgPyFiles.length)})`,
    );
  }
  for (const pyFile of pyPkgPyFiles) {
    if (statSync(pyFile).size === 0) {
      throw new Error(`[verify-package-ready] empty Python worker package file: ${pyFile}`);
    }
  }

  // 5) Pure LF (zero 0x0d CR bytes) on executable CLI & launcher scripts
  for (const relScript of PURE_LF_SCRIPTS) {
    const scriptPath = path.join(resolvedPkgDir, relScript);
    if (!existsSync(scriptPath)) {
      throw new Error(`[verify-package-ready] missing entry script: ${scriptPath}`);
    }
    const rawBytes = readFileSync(scriptPath);
    if (rawBytes.includes(0x0d)) {
      throw new Error(
        `[verify-package-ready] ${relScript} contains CRLF (\\r) line endings; pure LF is required for POSIX shebangs`,
      );
    }
  }

  // 6) The sh plugin launcher is run directly (shebang), so npm must pack it
  // with its exec bit, which it takes from the file mode. Windows has no file
  // modes, so the check is meaningful (and runs) only on POSIX, where releases
  // are packed.
  if (process.platform !== "win32") {
    for (const relScript of POSIX_EXECUTABLE_SCRIPTS) {
      if ((statSync(path.join(resolvedPkgDir, relScript)).mode & 0o111) !== 0o111) {
        throw new Error(
          `[verify-package-ready] ${relScript} is not executable; git must store it with mode 100755 (git update-index --chmod=+x)`,
        );
      }
    }
  }

  return {
    ok: true,
    verifiedFiles: entries.length,
  };
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  try {
    const result = verifyPackageReady();
    console.error(
      `[verify-package-ready] ok — package ready (${String(result.verifiedFiles)} manifest files verified, licenses/NOTICE present, Roslyn DLL clean, scripts LF)`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
