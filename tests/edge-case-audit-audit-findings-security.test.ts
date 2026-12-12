import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { afterEach, describe, expect, it } from "vitest";

import { resolveCompileItems } from "../adapters/csharp-roslyn/src/compile-items.js";
import { targetFrameworkSymbols } from "../adapters/csharp-roslyn/src/preprocessor-symbols.js";
import { MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT } from "../adapters/csharp-roslyn/src/types.js";
import { runTreeSitterWorker } from "../adapters/jvm-php/src/worker-process.js";
import { readRunnerConfig } from "../adapters/python/src/runner-config.js";
import { globToRegExp } from "../adapters/typescript/src/glob-match.js";
import { inspectBuiltInLanguages } from "../packages/causoryn/src/doctor-tree-sitter.js";
import { detectPackageManifests } from "../packages/indexing/src/package-manifests.js";
import {
  REPO_ROOT,
  createTempWorkspace,
} from "./fixtures/edge-case-audit/polyglot/workspace-builder.js";

/**
 * Focused regression tests for Audit Findings — Security, DoS, Integrity & Build Hardening:
 * A-01, A-02, A-03, A-04, A-10, A-13, A-15(1..4), S-04.
 *
 * Every test asserts the spec-correct safe behavior; confirmed defects are prefixed `GAP:`
 * and expected to fail RED until remediated in production code.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

describe("Audit Findings — Host-Process DoS & Safe Reader (A-01..A-04)", () => {
  // Finding A-01 [HIGH]: adapters/typescript/src/glob-match.ts:76-89, 146-150
  it("GAP: [A-01] TS globToRegExp must reject nested extglobs or complete in linear time (<20 ms)", () => {
    const evilInputs = ["*(*)b", "+(+(a))b", "*(a|aa)b"];
    const probe = `${"a".repeat(23)}c`;
    for (const glob of evilInputs) {
      const compiled = globToRegExp(glob);
      if (compiled !== undefined) {
        const start = performance.now();
        compiled.test(probe);
        const elapsedMs = performance.now() - start;
        expect(elapsedMs, `ReDoS backtracking in globToRegExp("${glob}"): ${elapsedMs.toFixed(1)} ms`).toBeLessThan(20);
      }
    }
  });

  // Finding A-02 [HIGH]: adapters/csharp-roslyn/src/compile-items.ts:56-72, 128-137
  it("GAP: [A-02] C# resolveCompileItems glob matcher must reject or match repeated **/ globs in bounded time (<50 ms)", () => {
    const evilGlob = `${"**/".repeat(12)}x.cs`;
    const targetFile = `${"a/".repeat(14)}y.cs`;
    const warnings: string[] = [];
    const start = performance.now();
    resolveCompileItems(
      ".",
      [targetFile],
      new Map(),
      [],
      [{ kind: "include", specs: [evilGlob], excludes: [] }],
      [],
      [],
      [],
      "Evil.csproj",
      warnings,
    );
    const elapsedMs = performance.now() - start;
    expect(elapsedMs, `ReDoS backtracking in C# globRegExp: ${elapsedMs.toFixed(1)} ms`).toBeLessThan(50);
  });

  // Finding A-03 [HIGH]: adapters/csharp-roslyn/src/preprocessor-symbols.ts:83-90
  it("GAP: [A-03] C# targetFrameworkSymbols must bound loop allocation before slice (net100000.0)", () => {
    const symbols = targetFrameworkSymbols("net100000.0");
    expect(
      symbols.length,
      `targetFrameworkSymbols("net100000.0") allocated ${String(symbols.length)} symbols`,
    ).toBeLessThanOrEqual(MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT);
  });

  // Finding A-04(a) [HIGH]: adapters/python/src/runner-config.ts:30-31 vs native/python-worker/causoryn_pyworker/validation.py:21
  it("GAP: [A-04] Python readRunnerConfig must cap emitted config files at worker MAX_CONFIG_FILES (<= 1,000)", async () => {
    const files: Record<string, string> = {};
    const sourcePaths: string[] = [];
    for (let i = 0; i < 1005; i += 1) {
      const dir = `pkg_${String(i).padStart(4, "0")}`;
      files[`${dir}/pytest.ini`] = "[pytest]\n";
      sourcePaths.push(`${dir}/test_x.py`);
    }
    const ws = createTempWorkspace("causoryn-audit-a04-cap-", files);
    cleanups.push(ws.cleanup);

    const res = await readRunnerConfig(ws.root, sourcePaths);
    expect(
      res.request.files.length,
      `Host sent ${String(res.request.files.length)} configs > worker MAX_CONFIG_FILES=1000`,
    ).toBeLessThanOrEqual(1000);
  }, 60_000);

  // Finding A-04(b) [HIGH]: adapters/python/src/runner-config.ts:84-99 (missing parent-dir realpath confinement)
  it("GAP: [A-04] Python readRunnerConfig must refuse config files reached through a symlinked/junction ancestor escaping workspaceRoot", async () => {
    const outer = createTempWorkspace("causoryn-audit-a04-outer-", {
      "outside/pytest.ini": "[pytest]\npython_files = secret_*.py\n",
    });
    const ws = createTempWorkspace("causoryn-audit-a04-ws-", {
      "src/app.py": "def ok(): return 1\n",
    });
    cleanups.push(outer.cleanup, ws.cleanup);

    // Directory junction works on Windows without admin elevation; symlink on POSIX.
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(path.join(outer.root, "outside"), path.join(ws.root, "linked_sub"), linkType);

    const res = await readRunnerConfig(ws.root, ["linked_sub/test_mod.py"]);
    expect(
      res.request.files.some((f) => f.path === "linked_sub/pytest.ini"),
      "readRunnerConfig read pytest.ini through an escaping ancestor directory link",
    ).toBe(false);
  });
});

describe("Audit Findings — Doctor Integrity, Node Permission Comma, Build Hardening & S-04 (A-10, A-13, A-15, S-04)", () => {
  // Finding A-10 [MEDIUM]: packages/causoryn/src/doctor-tree-sitter.ts:207-213, 228-229, 273
  it("GAP: [A-10] causoryn doctor inspectBuiltInLanguages must reject a truncated/tampered dist/tree-sitter-worker.mjs", () => {
    const staged = createTempWorkspace("causoryn-audit-a10-doctor-", {});
    cleanups.push(staged.cleanup);

    const distDest = path.join(staged.root, "dist");
    mkdirSync(path.join(distDest, "tree-sitter"), { recursive: true });
    cpSync(
      path.join(REPO_ROOT, "packages", "causoryn", "dist", "tree-sitter"),
      path.join(distDest, "tree-sitter"),
      { recursive: true },
    );
    // Truncate tree-sitter-worker.mjs to 0 bytes (tampered / empty).
    writeFileSync(path.join(distDest, "tree-sitter-worker.mjs"), "", "utf8");

    const status = inspectBuiltInLanguages(staged.root, null);
    expect(status.java.status, `doctor reported "${status.java.detail}" for 0-byte worker bundle`).not.toBe("ok");
  });

  // Finding A-13 [LOW]: adapters/jvm-php/src/worker-process.ts:101
  // Note: On Node 24.16.0, Node removed comma-splitting for --allow-fs-read (emitting only a
  // stderr change warning while still granting fs.read to paths containing ',').
  it("[A-13] tree-sitter worker still runs on Node 24.16.0 when staged in an install directory containing a comma", async () => {
    const parent = createTempWorkspace("causoryn-audit-a13-parent-", {});
    cleanups.push(parent.cleanup);

    const commaDir = path.join(parent.root, "ts,worker");
    mkdirSync(path.join(commaDir, "tree-sitter"), { recursive: true });
    cpSync(
      path.join(REPO_ROOT, "packages", "causoryn", "dist", "tree-sitter-worker.mjs"),
      path.join(commaDir, "tree-sitter-worker.mjs"),
    );
    cpSync(
      path.join(REPO_ROOT, "packages", "causoryn", "dist", "tree-sitter"),
      path.join(commaDir, "tree-sitter"),
      { recursive: true },
    );

    const outcome = await runTreeSitterWorker({
      language: "java",
      workerPath: path.join(commaDir, "tree-sitter-worker.mjs"),
      requestPayload: {
        id: "comma-test",
        type: "analyze",
        protocolVersion: "1",
        language: "java",
        files: [{ path: "App.java", content: "class App { void run() {} }\n" }],
      },
      requestTimeoutMs: 15_000,
    });
    expect(outcome.status, `worker failed in comma directory: ${JSON.stringify(outcome)}`).toBe("ok");
  }, 30_000);

  // Finding A-15(1) [LOW]: tests/bundle-transport-absence.test.ts:259
  it("GAP: [A-15(1)] WORKER_BANNED_IMPORT regex in bundle-transport-absence.test.ts must catch bare side-effect `import \"node:dns\";`", () => {
    const src = readFileSync(path.join(REPO_ROOT, "tests", "bundle-transport-absence.test.ts"), "utf8");
    const match = /const WORKER_BANNED_IMPORT\s*=\s*\n?\s*(\/[^\n]+\/)/.exec(src);
    expect(match?.[1]).toBeDefined();
    const pattern = new RegExp((match?.[1] ?? "").slice(1, -1));
    expect(pattern.test('import "node:dns";'), "WORKER_BANNED_IMPORT misses bare side-effect import").toBe(true);
  });

  // Finding A-15(2) [LOW]: packages/causoryn/scripts/build-package.mjs:390
  it("GAP: [A-15(2)] build-package.mjs SDK dist matcher must match nested dist/<subdir>/*.mjs files", () => {
    const src = readFileSync(path.join(REPO_ROOT, "packages", "causoryn", "scripts", "build-package.mjs"), "utf8");
    const line = src.split(/\r?\n/).find((l) => l.includes("node_modules\\/@modelcontextprotocol"));
    expect(line).toBeDefined();
    const match = /if \(!\/(.+)\/\.test\(inputKey\)\)/.exec(line ?? "");
    expect(match?.[1]).toBeDefined();
    const pattern = new RegExp(match?.[1] ?? "");
    expect(
      pattern.test("node_modules/@modelcontextprotocol/server/dist/esm/server.mjs"),
      "SDK dist regex misses nested dist/<subdir>/*.mjs",
    ).toBe(true);
  });

  // Finding A-15(3) [LOW]: scripts/build-tree-sitter-worker.mjs:83-99
  it("GAP: [A-15(3)] build-tree-sitter-worker.mjs loadLock must verify web-tree-sitter.js SHA-256 pinned in grammars.lock.json", () => {
    const lock = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json"), "utf8"),
    ) as { runtime: { files: Record<string, { sha256: string }> } };
    expect(lock.runtime.files["web-tree-sitter.js"]?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const script = readFileSync(path.join(REPO_ROOT, "scripts", "build-tree-sitter-worker.mjs"), "utf8");
    const loadLockBody = script.slice(script.indexOf("function loadLock()"), script.indexOf("function inputsOf("));
    expect(
      loadLockBody.includes("web-tree-sitter.js"),
      "loadLock() never verifies web-tree-sitter.js against grammars.lock.json",
    ).toBe(true);
  });

  // Finding A-15(4) [LOW]: packages/indexing/src/package-manifests.ts:201-202
  it("GAP: [A-15(4)] package-manifests.ts must ignore rootProject.name inside build.gradle(.kts) (only settings.gradle defines it)", () => {
    const manifests = detectPackageManifests([
      {
        relativePath: "sub/build.gradle.kts",
        contentHash: "h1",
        content: 'rootProject.name = "wrong-from-build-gradle"\n',
      },
      {
        relativePath: "sub/settings.gradle.kts",
        contentHash: "h2",
        content: 'rootProject.name = "right-from-settings"\n',
      },
    ]);
    const buildGradle = manifests.find((m) => m.relativePath === "sub/build.gradle.kts");
    expect(buildGradle?.name, "build.gradle.kts should not supply rootProject.name").toBeUndefined();
  });

  // Finding S-04 [LOW]: tests/tree-sitter-worker-standard-{jvm,php}.test.ts:43, 59
  it("GAP: [S-04] tree-sitter standard test harnesses should avoid statSync -> readFileSync TOCTOU pattern", () => {
    for (const rel of ["tests/tree-sitter-worker-standard-jvm.test.ts", "tests/tree-sitter-worker-standard-php.test.ts"]) {
      const content = readFileSync(path.join(REPO_ROOT, ...rel.split("/")), "utf8");
      const hasToctou = /statSync\([^)]+\)\.isDirectory\(\)[\s\S]{0,220}readFileSync\(/u.test(content);
      expect(hasToctou, `${rel} uses statSync -> readFileSync pattern`).toBe(false);
    }
  });
});
