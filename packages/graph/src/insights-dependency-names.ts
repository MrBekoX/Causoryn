import type { Ecosystem } from "./insights-graph-shared.js";

/**
 * Import specifier → dependency key classification for the manifest-vs-usage insight.
 * Everything here is table/string based and conservative: when a mapping cannot be proven the
 * import is classified as `unmapped` so the caller reports `unknown` instead of guessing.
 */

export type ImportClass =
  | { readonly kind: "skip"; readonly reason: string }
  /** `keys`: strings that may match a declared dependency key; `name`: how findings display it. */
  | { readonly kind: "external"; readonly name: string; readonly keys: readonly string[]; readonly mapped: boolean };

export interface ImportContext {
  /** Python top-level names defined by the workspace itself. */
  readonly pythonFirstParty: ReadonlySet<string>;
  /** Root namespaces of the workspace's own C# symbols. */
  readonly csharpRoots: ReadonlySet<string>;
  /** Own Go module paths (any go.mod seen). */
  readonly goModules: readonly string[];
  /** Rust roots that are the workspace itself: crate names from Cargo.toml plus module file/dir names. */
  readonly rustFirstParty: ReadonlySet<string>;
}

/** Longer import specifiers are never real package names; they are skipped instead of expanded. */
const MAX_SPECIFIER_LENGTH = 512;
/** Dotted/slashed prefixes kept per name (the last key is always the full name). */
const MAX_PREFIXES = 32;

const NODE_BUILTINS: ReadonlySet<string> = new Set(
  (
    "assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib test sea sqlite"
  ).split(" "),
);

/** Python 3.12 standard library top-level modules (documented subset: sys.stdlib_module_names). */
const PYTHON_STDLIB: ReadonlySet<string> = new Set(
  (
    "__future__ _thread abc aifc argparse array ast asynchat asyncio asyncore atexit audioop base64 bdb binascii bisect builtins bz2 calendar cgi cgitb chunk cmath cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg cProfile crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest email encodings ensurepip enum errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib grp gzip hashlib heapq hmac html http imaplib imghdr imp importlib inspect io ipaddress itertools json keyword lib2to3 linecache locale logging lzma mailbox mailcap marshal math mimetypes mmap modulefinder msilib msvcrt multiprocessing netrc nis nntplib ntpath nturl2path numbers opcode operator optparse os ossaudiodev pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty pwd py_compile pyclbr pydoc pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched secrets select selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver spwd sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sys sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap this threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing unicodedata unittest urllib uu uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zlib zoneinfo"
  ).split(" "),
);

/**
 * Documented import-name → distribution-name table (Python). Anything else is reported as
 * `unknown`: import names and distribution names are only equal by convention.
 */
const PYTHON_DISTRIBUTIONS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ["yaml", ["PyYAML"]],
  ["PIL", ["Pillow"]],
  ["cv2", ["opencv-python", "opencv-python-headless", "opencv-contrib-python"]],
  ["sklearn", ["scikit-learn"]],
  ["skimage", ["scikit-image"]],
  ["bs4", ["beautifulsoup4"]],
  ["dateutil", ["python-dateutil"]],
  ["dotenv", ["python-dotenv"]],
  ["attr", ["attrs"]],
  ["jwt", ["PyJWT"]],
  ["serial", ["pyserial"]],
  ["OpenSSL", ["pyOpenSSL"]],
  ["Crypto", ["pycryptodome", "pycryptodomex"]],
  ["git", ["GitPython"]],
  ["MySQLdb", ["mysqlclient"]],
  ["magic", ["python-magic"]],
  ["docx", ["python-docx"]],
  ["pptx", ["python-pptx"]],
  ["zmq", ["pyzmq"]],
  ["usb", ["pyusb"]],
]);

/** Normalized names of every distribution whose import name the table documents. */
const DOCUMENTED_DISTRIBUTIONS: ReadonlySet<string> = new Set(
  [...PYTHON_DISTRIBUTIONS.values()].flat().map((name) => normalizePythonName(name)),
);

/**
 * True when the table documents the import name of this PyPI distribution, so "no import of
 * that name" is real evidence. For every other distribution the import name may differ.
 */
export function isDocumentedPythonDistribution(distribution: string): boolean {
  return DOCUMENTED_DISTRIBUTIONS.has(normalizePythonName(distribution));
}

/** Bare specifiers that name a Node built-in and could also name an npm polyfill of the same name. */
export function bareBuiltinPackage(specifier: string): string | undefined {
  if (specifier.startsWith("node:") || !isNodeBuiltin(specifier)) return undefined;
  return npmPackageName(specifier);
}

const RUST_BUILTIN_ROOTS: ReadonlySet<string> = new Set([
  "std",
  "core",
  "alloc",
  "crate",
  "self",
  "super",
  "proc_macro",
  "test",
]);

/** PEP 503 name normalization. */
export function normalizePythonName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

export function normalizeCrateName(name: string): string {
  return name.replace(/-/g, "_");
}

export function isNodeBuiltin(specifier: string): boolean {
  if (specifier.startsWith("node:")) return true;
  const root = specifier.split("/")[0] ?? specifier;
  return NODE_BUILTINS.has(root);
}

/** `@scope/name/sub` → `@scope/name`; `name/sub` → `name`; undefined when it is not a package name. */
export function npmPackageName(specifier: string): string | undefined {
  const segments = specifier.split("/");
  const first = segments[0] ?? "";
  if (first.startsWith("@")) {
    const second = segments[1];
    if (first.length < 2 || second === undefined || second.length === 0) return undefined;
    return `${first}/${second}`;
  }
  return first.length > 0 ? first : undefined;
}

/** The package an `@types/*` package describes: `@types/foo` → `foo`, `@types/a__b` → `@a/b`. */
export function typesTarget(name: string): string | undefined {
  if (!name.startsWith("@types/")) return undefined;
  const rest = name.slice("@types/".length);
  if (rest.length === 0) return undefined;
  const scoped = /^([^_]+)__(.+)$/.exec(rest);
  return scoped === null ? rest : `@${scoped[1] ?? ""}/${scoped[2] ?? ""}`;
}

/**
 * `a.b.c` → `a`, `a.b`, `a.b.c`, cut at separator positions (O(n) total, no per-prefix join).
 * At most MAX_PREFIXES keys: the first MAX_PREFIXES - 1 proper prefixes and the full name.
 */
function prefixes(path: string, separator: string): string[] {
  const out: string[] = [];
  let index = path.indexOf(separator);
  while (index >= 0 && out.length < MAX_PREFIXES - 1) {
    out.push(path.slice(0, index));
    index = path.indexOf(separator, index + 1);
  }
  out.push(path);
  return out;
}

/** Keys under which a declared dependency can be matched by an import. */
export function dependencyKeys(ecosystem: Ecosystem, name: string): string[] {
  switch (ecosystem) {
    case "npm":
    case "go":
      return [name];
    case "pypi":
      return [normalizePythonName(name)];
    case "cargo":
      return [normalizeCrateName(name)];
    case "nuget": {
      const all = prefixes(name, ".");
      return all.length === 1 ? all : all.slice(1);
    }
  }
}

export function classifyImport(ecosystem: Ecosystem, rawSpecifier: string, context: ImportContext): ImportClass {
  const specifier = rawSpecifier.trim();
  if (specifier.length === 0) return { kind: "skip", reason: "empty specifier" };
  if (specifier.length > MAX_SPECIFIER_LENGTH) return { kind: "skip", reason: "specifier too long to be a package name" };
  switch (ecosystem) {
    case "npm": {
      if (/^(\.|\/|#)/.test(specifier)) return { kind: "skip", reason: "relative, absolute or package-internal import" };
      if (isNodeBuiltin(specifier)) return { kind: "skip", reason: "node built-in" };
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) return { kind: "skip", reason: "non-package scheme" };
      const name = npmPackageName(specifier);
      if (name === undefined) return { kind: "skip", reason: "not a package name (path alias)" };
      return { kind: "external", name, keys: [name], mapped: true };
    }
    case "pypi": {
      if (specifier.startsWith(".")) return { kind: "skip", reason: "relative import" };
      const top = specifier.split(".")[0] ?? specifier;
      if (PYTHON_STDLIB.has(top)) return { kind: "skip", reason: "standard library" };
      if (context.pythonFirstParty.has(top)) return { kind: "skip", reason: "first-party module" };
      const distributions = PYTHON_DISTRIBUTIONS.get(top);
      const keys = [normalizePythonName(top), ...(distributions ?? []).map(normalizePythonName)];
      return { kind: "external", name: top, keys, mapped: distributions !== undefined };
    }
    case "go": {
      const first = specifier.split("/")[0] ?? specifier;
      if (!first.includes(".")) return { kind: "skip", reason: "standard library" };
      if (context.goModules.some((module) => specifier === module || specifier.startsWith(`${module}/`))) {
        return { kind: "skip", reason: "own module" };
      }
      return { kind: "external", name: specifier, keys: prefixes(specifier, "/"), mapped: true };
    }
    case "cargo": {
      const root = (specifier.split("::")[0] ?? specifier).trim();
      if (root.length === 0 || RUST_BUILTIN_ROOTS.has(root)) return { kind: "skip", reason: "std, core or crate-relative path" };
      if (context.rustFirstParty.has(normalizeCrateName(root))) return { kind: "skip", reason: "own crate or first-party module" };
      return { kind: "external", name: root, keys: [normalizeCrateName(root)], mapped: true };
    }
    case "nuget": {
      const root = specifier.split(".")[0] ?? specifier;
      if (root === "System" || root === "global") return { kind: "skip", reason: "shared framework namespace" };
      if (context.csharpRoots.has(root)) return { kind: "skip", reason: "own namespace" };
      return { kind: "external", name: specifier, keys: prefixes(specifier, "."), mapped: false };
    }
  }
}
