/**
 * Wave 0 native worker file-size guardrail (ADR-014).
 *
 * Scans production source files under `native/{roslyn-worker,python-worker,
 * rust-worker,go-worker}` (`*.cs`, `*.py`, `*.rs`, `*.go`; excluding
 * `*_test.go`, `bin/`, `obj/`, `target/`, `__pycache__/`, `node_modules/`).
 *
 * Counts non-blank, non-comment lines with linear-time character scanners per
 * language (no ReDoS regexes). Enforces <= 500 code lines, with an explicit
 * Wave-3 ratchet allowlist for legacy oversized files. Fails if any
 * non-allowlisted file exceeds 500 code lines OR if any allowlisted file is
 * missing or has already shrunk to <= 500 code lines.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export const MAX_CODE_LINES = 500;

export const NATIVE_WORKER_DIRS = [
  "native/roslyn-worker",
  "native/python-worker",
  "native/rust-worker",
  "native/go-worker",
];

// Wave 3 ratchet: native worker files exceeding 500 code lines at Wave 0.
// Wave 3 will split these files and delete this allowlist.
export const WAVE_3_ALLOWLIST = [
  "native/go-worker/internal/analyze/analyze.go",
  "native/python-worker/worker.py",
  "native/roslyn-worker/WorkerAnalyzer.cs",
  "native/rust-worker/src/analyzer.rs",
];

const IGNORED_DIRS = new Set([
  "bin",
  "obj",
  "target",
  "__pycache__",
  "node_modules",
]);

const ALLOWED_EXTENSIONS = new Set([".cs", ".py", ".rs", ".go"]);

function isIdentChar(ch) {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    (ch >= "0" && ch <= "9") ||
    ch === "_"
  );
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r";
}

/**
 * Counts non-blank, non-comment lines in C-family sources (.cs, .rs, .go).
 * Handles line comments, block comments (nested for .rs), standard strings,
 * C# verbatim/raw strings, Go backtick strings, and Rust raw strings/lifetimes.
 */
function countCFamilyCodeLines(content, ext) {
  const isRust = ext === ".rs";
  const isCs = ext === ".cs";
  const isGo = ext === ".go";
  const len = content.length;

  let codeLines = 0;
  let lineHasCode = false;
  let blockDepth = 0;
  let mode = "normal"; // normal | lineComment | double | char | csVerbatim | csRaw | goRaw | rustRaw
  let rawDelimLen = 0; // # count for rustRaw or " count for csRaw

  for (let i = 0; i < len; i++) {
    const ch = content[i];

    if (ch === "\n") {
      if (lineHasCode) {
        codeLines += 1;
        lineHasCode = false;
      }
      if (mode === "lineComment" || mode === "char" || (mode === "double" && !isRust)) {
        mode = "normal";
      }
      continue;
    }

    if (mode === "lineComment") {
      continue;
    }

    if (blockDepth > 0) {
      if (isRust && ch === "/" && i + 1 < len && content[i + 1] === "*") {
        blockDepth += 1;
        i += 1;
      } else if (ch === "*" && i + 1 < len && content[i + 1] === "/") {
        blockDepth -= 1;
        i += 1;
      }
      continue;
    }

    if (mode === "double") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (ch === "\\") {
        if (i + 1 < len && content[i + 1] !== "\n") i += 1;
      } else if (ch === '"') {
        mode = "normal";
      }
      continue;
    }

    if (mode === "char") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (ch === "\\") {
        if (i + 1 < len && content[i + 1] !== "\n") i += 1;
      } else if (ch === "'") {
        mode = "normal";
      }
      continue;
    }

    if (mode === "csVerbatim") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (ch === '"') {
        if (i + 1 < len && content[i + 1] === '"') {
          i += 1;
        } else {
          mode = "normal";
        }
      }
      continue;
    }

    if (mode === "csRaw") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (ch === '"') {
        let count = 1;
        while (i + count < len && content[i + count] === '"') count += 1;
        if (count >= rawDelimLen) {
          i += rawDelimLen - 1;
          mode = "normal";
        } else {
          i += count - 1;
        }
      }
      continue;
    }

    if (mode === "goRaw") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (ch === "`") mode = "normal";
      continue;
    }

    if (mode === "rustRaw") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (ch === '"') {
        let hashes = 0;
        while (hashes < rawDelimLen && i + 1 + hashes < len && content[i + 1 + hashes] === "#") {
          hashes += 1;
        }
        if (hashes === rawDelimLen) {
          i += hashes;
          mode = "normal";
        }
      }
      continue;
    }

    // Normal mode
    if (ch === "/" && i + 1 < len) {
      const next = content[i + 1];
      if (next === "/") {
        mode = "lineComment";
        i += 1;
        continue;
      }
      if (next === "*") {
        blockDepth = 1;
        i += 1;
        continue;
      }
    }

    if (!isWhitespace(ch)) lineHasCode = true;

    if (isGo && ch === "`") {
      mode = "goRaw";
      continue;
    }

    if (isCs && ch === "@" && i + 1 < len && content[i + 1] === '"') {
      mode = "csVerbatim";
      i += 1;
      continue;
    }

    if (isCs && ch === "$" && i + 2 < len && content[i + 1] === "@" && content[i + 2] === '"') {
      mode = "csVerbatim";
      i += 2;
      continue;
    }

    if (isCs && ch === '"') {
      let q = 1;
      while (i + q < len && content[i + q] === '"') q += 1;
      if (q >= 3) {
        mode = "csRaw";
        rawDelimLen = q;
        i += q - 1;
        continue;
      }
      mode = "double";
      continue;
    }

    if (isRust && ch === "r" && (i === 0 || !isIdentChar(content[i - 1]))) {
      let k = i + 1;
      while (k < len && content[k] === "#") k += 1;
      if (k < len && content[k] === '"') {
        mode = "rustRaw";
        rawDelimLen = k - (i + 1);
        i = k;
        continue;
      }
    }

    if (ch === '"') {
      mode = "double";
      continue;
    }

    if (ch === "'") {
      if (isRust) {
        // Distinguish char literal ('a', '\n', '\'') from lifetime ('a, 'static).
        if (i + 1 < len && content[i + 1] === "\\") {
          mode = "char";
        } else if (i + 2 < len && content[i + 2] === "'" && content[i + 1] !== "\n") {
          mode = "char";
        }
      } else {
        mode = "char";
      }
    }
  }

  if (lineHasCode) codeLines += 1;
  return codeLines;
}

function matchPythonStringPrefix(content, idx) {
  const prev = idx > 0 ? content[idx - 1] : "";
  if (idx > 0 && isIdentChar(prev)) return 0;
  for (const plen of [2, 1]) {
    if (idx + plen >= content.length) continue;
    const prefix = content.slice(idx, idx + plen).toLowerCase();
    const valid =
      prefix.length === 1
        ? "rubf".includes(prefix)
        : prefix === "rf" || prefix === "fr" || prefix === "rb" || prefix === "br";
    if (valid && (content[idx + plen] === '"' || content[idx + plen] === "'")) {
      return plen;
    }
  }
  return 0;
}

/**
 * Counts non-blank, non-comment lines in Python (.py) sources.
 * Skips `#` comments and standalone triple-quoted docstrings.
 */
function countPythonCodeLines(content) {
  const len = content.length;
  let codeLines = 0;
  let lineHasCode = false;
  let parenDepth = 0;
  let mode = "normal"; // normal | comment | string | docstring
  let quoteChar = '"';
  let triple = false;
  let isRaw = false;
  let prevLineEndedWithContinuation = false;
  let lastNonWsChar = "";

  for (let i = 0; i < len; i++) {
    const ch = content[i];

    if (ch === "\n") {
      if (lineHasCode) {
        codeLines += 1;
        lineHasCode = false;
      }
      prevLineEndedWithContinuation = lastNonWsChar === "\\";
      lastNonWsChar = "";
      if (mode === "comment") {
        mode = "normal";
      } else if (mode === "string" && !triple) {
        mode = "normal";
      }
      continue;
    }

    if (!isWhitespace(ch)) {
      lastNonWsChar = ch;
    }

    if (mode === "comment") {
      continue;
    }

    if (mode === "docstring") {
      if (!isRaw && ch === "\\") {
        if (i + 1 < len && content[i + 1] !== "\n") i += 1;
      } else if (
        ch === quoteChar &&
        i + 2 < len &&
        content[i + 1] === quoteChar &&
        content[i + 2] === quoteChar
      ) {
        i += 2;
        mode = "normal";
      }
      continue;
    }

    if (mode === "string") {
      if (!isWhitespace(ch)) lineHasCode = true;
      if (!isRaw && ch === "\\") {
        if (i + 1 < len && content[i + 1] !== "\n") i += 1;
      } else if (triple) {
        if (
          ch === quoteChar &&
          i + 2 < len &&
          content[i + 1] === quoteChar &&
          content[i + 2] === quoteChar
        ) {
          i += 2;
          mode = "normal";
        }
      } else if (ch === quoteChar) {
        mode = "normal";
      }
      continue;
    }

    // Normal mode
    if (isWhitespace(ch)) continue;

    if (ch === "#") {
      mode = "comment";
      continue;
    }

    const prefixLen = matchPythonStringPrefix(content, i);
    const quoteIdx = i + prefixLen;
    const candidateQuote = content[quoteIdx];
    if (
      (prefixLen > 0 || candidateQuote === '"' || candidateQuote === "'") &&
      (candidateQuote === '"' || candidateQuote === "'")
    ) {
      const prefixStr = prefixLen > 0 ? content.slice(i, i + prefixLen).toLowerCase() : "";
      isRaw = prefixStr.includes("r");
      quoteChar = candidateQuote;
      triple =
        quoteIdx + 2 < len &&
        content[quoteIdx + 1] === quoteChar &&
        content[quoteIdx + 2] === quoteChar;

      const isStandaloneDocstring =
        triple &&
        !lineHasCode &&
        parenDepth === 0 &&
        !prevLineEndedWithContinuation &&
        prefixLen === 0;

      if (isStandaloneDocstring) {
        mode = "docstring";
        i = quoteIdx + 2;
        continue;
      }

      lineHasCode = true;
      mode = "string";
      i = triple ? quoteIdx + 2 : quoteIdx;
      continue;
    }

    lineHasCode = true;
    if (ch === "(" || ch === "[" || ch === "{") parenDepth += 1;
    else if ((ch === ")" || ch === "]" || ch === "}") && parenDepth > 0) parenDepth -= 1;
  }

  if (lineHasCode) codeLines += 1;
  return codeLines;
}

/**
 * Counts non-blank, non-comment lines in a source file for its extension.
 */
export function countCodeLines(content, extension) {
  const ext = extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
  if (ext === ".py") return countPythonCodeLines(content);
  if (ext === ".cs" || ext === ".rs" || ext === ".go") return countCFamilyCodeLines(content, ext);
  throw new Error(`Unsupported extension for line counting: ${extension}`);
}

function toPosixRelative(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

function walkNativeFiles(dirPath, rootDir, outFiles) {
  if (!existsSync(dirPath)) return;
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!IGNORED_DIRS.has(entry.name)) {
        walkNativeFiles(path.join(dirPath, entry.name), rootDir, outFiles);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) continue;
    if (entry.name.endsWith("_test.go")) continue;
    const fullPath = path.join(dirPath, entry.name);
    outFiles.push({
      fullPath,
      relPath: toPosixRelative(rootDir, fullPath),
      ext,
    });
  }
}

/**
 * Checks production native worker source files under `rootDir` against `maxLines`.
 */
export function checkNativeFileSizes({
  rootDir = REPO_ROOT,
  maxLines = MAX_CODE_LINES,
  allowlist = WAVE_3_ALLOWLIST,
} = {}) {
  const allowSet = new Set(allowlist.map((entry) => entry.split("\\").join("/")));
  const files = [];
  for (const relDir of NATIVE_WORKER_DIRS) {
    walkNativeFiles(path.join(rootDir, ...relDir.split("/")), rootDir, files);
  }
  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  const seenAllowlisted = new Set();
  const scannedFiles = [];
  const violations = [];
  const staleAllowlist = [];

  for (const file of files) {
    const content = readFileSync(file.fullPath, "utf8");
    const codeLines = countCodeLines(content, file.ext);
    const allowlisted = allowSet.has(file.relPath);
    scannedFiles.push({ path: file.relPath, codeLines, allowlisted });

    if (allowlisted) {
      seenAllowlisted.add(file.relPath);
      if (codeLines <= maxLines) {
        staleAllowlist.push({ path: file.relPath, codeLines });
      }
    } else if (codeLines > maxLines) {
      violations.push({ path: file.relPath, codeLines, maxLines });
    }
  }

  const missingAllowlist = [...allowSet]
    .filter((entry) => !seenAllowlisted.has(entry))
    .sort();

  return {
    ok: violations.length === 0 && staleAllowlist.length === 0 && missingAllowlist.length === 0,
    scannedFiles,
    violations,
    staleAllowlist,
    missingAllowlist,
  };
}

function parseCliArgs(argv) {
  let rootDir = REPO_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a directory argument");
      rootDir = path.resolve(next);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      const val = arg.slice("--root=".length);
      if (!val) throw new Error("--root= requires a directory argument");
      rootDir = path.resolve(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rootDir };
}

function runCli() {
  const { rootDir } = parseCliArgs(process.argv.slice(2));
  if (!existsSync(rootDir) || !statSync(rootDir).isDirectory()) {
    console.error(`CHECK_FILE_SIZE FAIL — root directory not found: ${rootDir}`);
    return 1;
  }

  const result = checkNativeFileSizes({ rootDir });
  if (result.scannedFiles.length === 0) {
    console.error(`CHECK_FILE_SIZE FAIL — no native worker files found under ${rootDir}`);
    return 1;
  }

  if (!result.ok) {
    console.error("CHECK_FILE_SIZE FAIL:");
    for (const v of result.violations) {
      console.error(`  [over-limit] ${v.path}: ${v.codeLines} code lines (max ${v.maxLines})`);
    }
    for (const s of result.staleAllowlist) {
      console.error(
        `  [stale-allowlist] ${s.path}: ${s.codeLines} code lines <= ${MAX_CODE_LINES}; remove from WAVE_3_ALLOWLIST`,
      );
    }
    for (const m of result.missingAllowlist) {
      console.error(`  [missing-allowlist] ${m}: file not found; remove from WAVE_3_ALLOWLIST`);
    }
    return 1;
  }

  console.log(
    `CHECK_FILE_SIZE PASS — ${result.scannedFiles.length} native source files checked, ` +
      `${WAVE_3_ALLOWLIST.length} Wave-3 allowlisted, 0 violations.`,
  );
  return 0;
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    console.error(`CHECK_FILE_SIZE FAIL — ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
