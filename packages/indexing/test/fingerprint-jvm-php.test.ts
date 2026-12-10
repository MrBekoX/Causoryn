import { describe, expect, it } from "vitest";

import {
  DERIVED_LAYER_TOKENS,
  buildAnalyzerFingerprint,
  derivedLayersSegment,
  isFingerprintCurrent,
  type AnalyzerFingerprintInput,
  type TreeSitterIndexSettings,
} from "../src/fingerprint.js";

/**
 * The fingerprint of the tree-sitter languages: one block per language, written only when the
 * workspace holds files of that language, so a workspace without them keeps every byte of its
 * fingerprint except the derived-layer token (`modules1` became `modules2` because the Package
 * layer reads Maven, Gradle and Composer manifests).
 */

/** The fingerprint a Python + TypeScript workspace had before the three languages existed. */
const PYTHON_TS_BEFORE =
  "fp4|ts-adapter@0.1.0|python-worker@0.1.0|pystate=ready|pyopts=aac37f7aa4e43f2c|derive=contracts2+modules1";
/** The same workspace, with Go and Rust, before the three languages existed. */
const FIVE_SIDECARS_BEFORE =
  "fp4|ts-adapter@0.1.0|python-worker@0.1.0|pystate=ready|pyopts=aac37f7aa4e43f2c|go-worker@0.1.0|gostate=ready|goopts=bddf2f651b05a69a|rust-worker@0.1.0|ruststate=ready|rustopts=74b256d6c60ecf6e|derive=contracts2+modules1";

const PYTHON = {
  analyzerId: "python-worker",
  version: "0.1.0",
  status: "ready",
  settings: {
    pythonCommand: "python",
    requestTimeoutMs: 30000,
    workerScriptPath: "native/python-worker/worker.py",
    responseMaxChars: 64000000,
  },
} as const;

const GO = {
  analyzerId: "go-worker",
  version: "0.1.0",
  status: "ready",
  settings: { goBinaryPath: "go", goWorkerBinaryPath: "", workerDir: "native/go-worker", requestTimeoutMs: 30000 },
} as const;

const RUST = {
  analyzerId: "rust-worker",
  version: "0.1.0",
  status: "ready",
  settings: {
    workerDir: "native/rust-worker",
    workerBinaryName: "causoryn-rust-worker",
    cargoHomeDir: "",
    requestTimeoutMs: 30000,
    responseMaxChars: 64000000,
    cargoBuildTimeoutMs: 600000,
  },
} as const;

const TREE_SITTER_SETTINGS: TreeSitterIndexSettings = {
  workerPath: "",
  assetsDir: "",
  requestTimeoutMs: 30000,
  responseMaxChars: 64000000,
};

function treeSitter(analyzerId: string, status: "ready" | "worker-unavailable" | "sync-run-degraded" = "ready") {
  return { analyzerId, version: "0.1.0", status, settings: TREE_SITTER_SETTINGS } as const;
}

const TS = { analyzerId: "ts-adapter", version: "0.1.0" } as const;

function withoutDerive(fingerprint: string): string {
  return fingerprint.slice(0, fingerprint.lastIndexOf("|derive="));
}

describe("fingerprint of a workspace without Java, Kotlin or PHP files", () => {
  it("is the string it had before, except for the derived-layer token", () => {
    const fingerprint = buildAnalyzerFingerprint({ typescript: TS, csharp: null, python: PYTHON });
    expect(withoutDerive(fingerprint)).toBe(withoutDerive(PYTHON_TS_BEFORE));
    expect(fingerprint).toBe(PYTHON_TS_BEFORE.replace("modules1", "modules2"));
  });

  it("keeps the blocks of Go and Rust byte for byte", () => {
    const fingerprint = buildAnalyzerFingerprint({ typescript: TS, csharp: null, python: PYTHON, go: GO, rust: RUST });
    expect(fingerprint).toBe(FIVE_SIDECARS_BEFORE.replace("modules1", "modules2"));
  });

  it("writes no block for a language that is null or undefined", () => {
    const base: AnalyzerFingerprintInput = { typescript: TS, csharp: null };
    const explicitNull = buildAnalyzerFingerprint({ ...base, java: null, kotlin: null, php: null });
    expect(explicitNull).toBe(buildAnalyzerFingerprint(base));
    expect(explicitNull).not.toMatch(/java|kotlin|php/u);
  });
});

describe("language blocks of the tree-sitter languages", () => {
  it("writes the Java block as analyzer id and version, state and a 16-hex options hash", () => {
    const fingerprint = buildAnalyzerFingerprint({ typescript: TS, csharp: null, java: treeSitter("java-worker") });
    const segments = fingerprint.split("|");
    const at = segments.indexOf("java-worker@0.1.0");
    expect(at).toBeGreaterThan(0);
    expect(segments[at + 1]).toBe("javastate=ready");
    expect(segments[at + 2]).toMatch(/^javaopts=[0-9a-f]{16}$/u);
    expect(segments[at + 3]).toBe("derive=contracts2+modules2");
    expect(segments.at(-1)).toBe("derive=contracts2+modules2");
  });

  it("writes the Kotlin and PHP blocks the same way, in the order Java, Kotlin, PHP after Rust", () => {
    const fingerprint = buildAnalyzerFingerprint({
      typescript: TS,
      csharp: null,
      python: PYTHON,
      go: GO,
      rust: RUST,
      php: treeSitter("php-worker"),
      java: treeSitter("java-worker"),
      kotlin: treeSitter("kotlin-worker"),
    });
    const segments = fingerprint.split("|");
    const names = segments.map((segment) => segment.split(/[@=]/u)[0]);
    expect(names).toEqual([
      "fp4",
      "ts-adapter",
      "python-worker",
      "pystate",
      "pyopts",
      "go-worker",
      "gostate",
      "goopts",
      "rust-worker",
      "ruststate",
      "rustopts",
      "java-worker",
      "javastate",
      "javaopts",
      "kotlin-worker",
      "kotlinstate",
      "kotlinopts",
      "php-worker",
      "phpstate",
      "phpopts",
      "derive",
    ]);
    expect(fingerprint).toMatch(/\|kotlin-worker@0\.1\.0\|kotlinstate=ready\|kotlinopts=[0-9a-f]{16}\|/u);
    expect(fingerprint).toMatch(/\|php-worker@0\.1\.0\|phpstate=ready\|phpopts=[0-9a-f]{16}\|/u);
  });

  it("carries the honest worker state of each language", () => {
    const fingerprint = buildAnalyzerFingerprint({
      typescript: null,
      csharp: null,
      java: treeSitter("java-worker", "worker-unavailable"),
      kotlin: treeSitter("kotlin-worker", "sync-run-degraded"),
      php: treeSitter("php-worker", "ready"),
    });
    expect(fingerprint).toContain("|javastate=worker-unavailable|");
    expect(fingerprint).toContain("|kotlinstate=sync-run-degraded|");
    expect(fingerprint).toContain("|phpstate=ready|");
  });

  it("changes the options hash with every effective setting and keeps it stable otherwise", () => {
    const optsOf = (settings: TreeSitterIndexSettings): string => {
      const fingerprint = buildAnalyzerFingerprint({
        typescript: null,
        csharp: null,
        java: { ...treeSitter("java-worker"), settings },
      });
      return fingerprint.split("|").find((segment) => segment.startsWith("javaopts=")) as string;
    };
    const base = optsOf(TREE_SITTER_SETTINGS);
    expect(optsOf({ ...TREE_SITTER_SETTINGS })).toBe(base);
    expect(optsOf({ ...TREE_SITTER_SETTINGS, workerPath: "/x/worker.mjs" })).not.toBe(base);
    expect(optsOf({ ...TREE_SITTER_SETTINGS, assetsDir: "/x/assets" })).not.toBe(base);
    expect(optsOf({ ...TREE_SITTER_SETTINGS, requestTimeoutMs: 1 })).not.toBe(base);
    expect(optsOf({ ...TREE_SITTER_SETTINGS, responseMaxChars: 1 })).not.toBe(base);
  });
});

describe("modules2 and the currency check", () => {
  it("names modules2 and no longer modules1 among the derived layers", () => {
    expect(DERIVED_LAYER_TOKENS).toEqual(["contracts2", "modules2"]);
    expect(derivedLayersSegment()).toBe("derive=contracts2+modules2");
  });

  it("rejects a snapshot written with modules1", () => {
    const expected = buildAnalyzerFingerprint({ typescript: TS, csharp: null, python: PYTHON });
    expect(isFingerprintCurrent(PYTHON_TS_BEFORE, expected)).toBe(false);
    expect(isFingerprintCurrent(expected, expected)).toBe(true);
  });

  it("ignores the run-state segment of the new languages and nothing else of them", () => {
    const build = (status: "ready" | "worker-unavailable" | "sync-run-degraded", version = "0.1.0", settings = TREE_SITTER_SETTINGS) =>
      buildAnalyzerFingerprint({
        typescript: TS,
        csharp: null,
        java: { analyzerId: "java-worker", version, status, settings },
        kotlin: { analyzerId: "kotlin-worker", version: "0.1.0", status, settings: TREE_SITTER_SETTINGS },
        php: { analyzerId: "php-worker", version: "0.1.0", status, settings: TREE_SITTER_SETTINGS },
      });
    expect(isFingerprintCurrent(build("ready"), build("sync-run-degraded"))).toBe(true);
    expect(isFingerprintCurrent(build("worker-unavailable"), build("ready"))).toBe(true);
    expect(isFingerprintCurrent(build("ready", "0.2.0"), build("ready"))).toBe(false);
    expect(isFingerprintCurrent(build("ready", "0.1.0", { ...TREE_SITTER_SETTINGS, requestTimeoutMs: 5 }), build("ready"))).toBe(false);
  });

  it("treats a workspace that gained its first Java file as another fingerprint", () => {
    const without = buildAnalyzerFingerprint({ typescript: TS, csharp: null });
    const withJava = buildAnalyzerFingerprint({ typescript: TS, csharp: null, java: treeSitter("java-worker") });
    expect(isFingerprintCurrent(without, withJava)).toBe(false);
  });
});
