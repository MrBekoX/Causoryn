/**
 * Test-file naming heuristics (WP8 / A5, wiki G6) — pure string functions.
 *
 * `testAffinityBase(path)` maps a test file path to the base name of the code it
 * conventionally tests ("tests/test_orders.py" -> "orders") or null. Recognising a
 * marker is deliberately strict (the marker must sit on a real name boundary, per
 * language convention) so that "latest.py", "contest.go" or "attestation.rs" are not
 * mistaken for test files. Comparing the base with changed names is lenient: use
 * `affinityKey` (case- and separator-insensitive). A naming match is a heuristic and
 * is never evidence by itself (see test-plan-signals.ts).
 */

export function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

/** Drops the last extension; keeps dot-files (".rc") intact. */
export function stripLastExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return name;
  return name.slice(0, idx);
}

function extensionOf(name: string): string {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1) return "";
  return name.slice(idx).toLowerCase();
}

/** "orders_test" -> "orders" for the given suffix; null when the name is only the suffix or lacks it. */
function stripSuffix(stem: string, suffix: string): string | null {
  return stem.length > suffix.length && stem.endsWith(suffix) ? stem.slice(0, stem.length - suffix.length) : null;
}

function stripPrefix(stem: string, prefix: string): string | null {
  return stem.length > prefix.length && stem.startsWith(prefix) ? stem.slice(prefix.length) : null;
}

/** Dot markers ("X.test.ts") and PascalCase suffixes ("XTests.cs"): JS/TS, C#, Java, Kotlin, ... */
function genericBase(stem: string): string | null {
  for (const marker of [".test", ".spec", ".tests"]) {
    const base = stripSuffix(stem, marker);
    if (base !== null) return base;
  }
  for (const suffix of ["Tests", "Test", "Spec"]) {
    const base = stripSuffix(stem, suffix);
    if (base !== null) return base;
  }
  return null;
}

/** pytest/unittest discovery: test_*.py and *_test.py. */
function pythonBase(stem: string): string | null {
  return stripPrefix(stem, "test_") ?? stripSuffix(stem, "_test");
}

/** Go: the toolchain only compiles *_test.go as tests. */
function goBase(stem: string): string | null {
  return stripSuffix(stem, "_test");
}

const RUST_HELPER_STEMS: ReadonlySet<string> = new Set(["mod", "main", "lib"]);

/**
 * Rust integration tests live directly in a `tests/` directory (each file is its own
 * crate). Unit tests share the source file, so there is nothing to match for them.
 * `tests/<name>/main.rs` is the multi-file form of one integration test crate.
 */
function rustBase(stem: string, segments: readonly string[]): string | null {
  const parent = segments[segments.length - 2];
  if (parent === undefined) return null;
  if (parent === "tests") {
    if (RUST_HELPER_STEMS.has(stem)) return null;
    return stripSuffix(stem, "_tests") ?? stripSuffix(stem, "_test") ?? stripPrefix(stem, "test_") ?? stem;
  }
  if (stem === "main" && segments[segments.length - 3] === "tests") return parent;
  return null;
}

/**
 * Snapshot file path -> test-affinity base name ("X.test.ts" -> "X", "test_x.py" -> "x",
 * "x_test.go" -> "x", "tests/x.rs" -> "x", "XTests.cs" -> "X"); null when the file does
 * not follow a test-file convention.
 */
export function testAffinityBase(filePath: string): string | null {
  const segments = filePath.replace(/\\/g, "/").split("/");
  const name = segments[segments.length - 1] ?? "";
  const stem = stripLastExtension(name);
  switch (extensionOf(name)) {
    case ".go":
      return goBase(stem);
    case ".rs":
      return rustBase(stem, segments);
    case ".py":
      return pythonBase(stem) ?? genericBase(stem);
    default:
      return genericBase(stem);
  }
}

/**
 * Comparison key for names across naming styles: lower-cased, `_` and `-` removed
 * ("OrdersService" == "orders_service" == "orders-service"). Empty for separator-only names.
 */
export function affinityKey(name: string): string {
  let key = "";
  for (const char of name.toLowerCase()) {
    if (char !== "_" && char !== "-") key += char;
  }
  return key;
}
