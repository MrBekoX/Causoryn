/**
 * Wave 0 TS-Native Onion Architecture mechanical guardrail tests (ADR-014).
 *
 * Covers:
 * - `scripts/check-file-size.mjs`: per-language non-blank/non-comment line
 *   counting, 500-line enforcement across native workers, `*_test.go` and build
 *   directory exclusions, and Wave-3 ratchet stale/missing allowlist checks.
 * - `eslint.config.js`: deep-import bans, 4-ring `no-restricted-imports`
 *   boundaries, and `max-lines` enforcement via ESLint's `lintText` API.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

interface FileSizeEntry {
  readonly path: string;
  readonly codeLines: number;
  readonly allowlisted: boolean;
}

interface FileSizeViolation {
  readonly path: string;
  readonly codeLines: number;
  readonly maxLines: number;
}

interface CheckFileSizeResult {
  readonly ok: boolean;
  readonly scannedFiles: readonly FileSizeEntry[];
  readonly violations: readonly FileSizeViolation[];
  readonly staleAllowlist: readonly { readonly path: string; readonly codeLines: number }[];
  readonly missingAllowlist: readonly string[];
}

interface CheckFileSizeModule {
  readonly MAX_CODE_LINES: number;
  readonly WAVE_3_ALLOWLIST: readonly string[];
  readonly countCodeLines: (content: string, extension: string) => number;
  readonly checkNativeFileSizes: (options?: {
    readonly rootDir?: string;
    readonly maxLines?: number;
    readonly allowlist?: readonly string[];
  }) => CheckFileSizeResult;
}

async function loadCheckFileSize(): Promise<CheckFileSizeModule> {
  return (await import(
    new URL("../scripts/check-file-size.mjs", import.meta.url).href
  )) as CheckFileSizeModule;
}

function makeTempDirs(): { create: () => string; cleanup: () => void } {
  const created: string[] = [];
  return {
    create(): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), "causoryn-guardrails-"));
      created.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of created.splice(0, created.length)) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

function writeTempFile(rootDir: string, relPath: string, content: string): void {
  const fullPath = path.join(rootDir, ...relPath.split("/"));
  mkdirSync(path.dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function repeatLine(line: string, count: number): string {
  return Array.from({ length: count }, (_, idx) => line.replace("{i}", String(idx))).join("\n");
}

describe("scripts/check-file-size.mjs — native 500-line guardrail", () => {
  const temps = makeTempDirs();
  afterEach(() => {
    temps.cleanup();
  });

  it("passes on the real repository with exact Wave-3 allowlist and zero violations", async () => {
    const mod = await loadCheckFileSize();
    const result = mod.checkNativeFileSizes({ rootDir: REPO_ROOT });
    expect(result.violations).toEqual([]);
    expect(result.staleAllowlist).toEqual([]);
    expect(result.missingAllowlist).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scannedFiles.length).toBeGreaterThanOrEqual(4);
    expect(mod.WAVE_3_ALLOWLIST).toEqual([
      "native/go-worker/internal/analyze/analyze.go",
      "native/python-worker/worker.py",
      "native/roslyn-worker/WorkerAnalyzer.cs",
      "native/rust-worker/src/analyzer.rs",
    ]);
  });

  it("fails on a synthetic temp dir when any .py, .rs, .cs, or .go file exceeds 500 code lines", async () => {
    const mod = await loadCheckFileSize();
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["native/python-worker/over.py", repeatLine("x_{i} = {i}", 501)],
      ["native/rust-worker/src/over.rs", repeatLine("fn f_{i}() -> usize { {i} }", 501)],
      ["native/roslyn-worker/Over.cs", repeatLine("public static class C_{i} { }", 501)],
      ["native/go-worker/internal/analyze/over.go", repeatLine("var v{i} = {i}", 501)],
    ];

    for (const [relPath, content] of cases) {
      const dir = temps.create();
      writeTempFile(dir, relPath, content + "\n");
      const result = mod.checkNativeFileSizes({ rootDir: dir, allowlist: [] });
      expect(result.ok, `${relPath} should fail`).toBe(false);
      expect(result.violations).toEqual([
        { path: relPath, codeLines: 501, maxLines: 500 },
      ]);
    }
  });

  it("passes with 450 code lines + 100 blank and comment lines across languages", async () => {
    const mod = await loadCheckFileSize();
    const dir = temps.create();

    const pyContent = [
      '"""Module docstring',
      ...Array.from({ length: 48 }, (_, i) => `doc line ${i}`),
      '"""',
      repeatLine("# python comment {i}", 25),
      repeatLine("", 25),
      repeatLine('s_{i} = "# inside string is code"', 450),
    ].join("\n");

    const rsContent = [
      "/* outer comment",
      "/* nested rust comment */",
      ...Array.from({ length: 47 }, (_, i) => `comment ${i}`),
      "*/",
      repeatLine("// rust comment {i}", 25),
      repeatLine("", 25),
      repeatLine('let s_{i} = "// inside string";', 450),
    ].join("\n");

    const csContent = [
      "/*",
      ...Array.from({ length: 48 }, (_, i) => ` * doc ${i}`),
      " */",
      repeatLine("// cs comment {i}", 25),
      repeatLine("", 25),
      repeatLine('const string S_{i} = "/* not a comment */";', 450),
    ].join("\n");

    const goContent = [
      "/*",
      ...Array.from({ length: 48 }, (_, i) => `go comment ${i}`),
      "*/",
      repeatLine("// go line comment {i}", 25),
      repeatLine("", 25),
      repeatLine('var s{i} = "// inside string"', 450),
    ].join("\n");

    writeTempFile(dir, "native/python-worker/ok.py", pyContent);
    writeTempFile(dir, "native/rust-worker/src/ok.rs", rsContent);
    writeTempFile(dir, "native/roslyn-worker/Ok.cs", csContent);
    writeTempFile(dir, "native/go-worker/internal/analyze/ok.go", goContent);

    const result = mod.checkNativeFileSizes({ rootDir: dir, allowlist: [] });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.scannedFiles.map((f) => [f.path, f.codeLines])).toEqual([
      ["native/go-worker/internal/analyze/ok.go", 450],
      ["native/python-worker/ok.py", 450],
      ["native/roslyn-worker/Ok.cs", 450],
      ["native/rust-worker/src/ok.rs", 450],
    ]);
  });

  it("ignores *_test.go and build/cache directories (bin, obj, target, __pycache__, node_modules)", async () => {
    const mod = await loadCheckFileSize();
    const dir = temps.create();

    writeTempFile(dir, "native/go-worker/internal/analyze/big_test.go", repeatLine("var t{i} = {i}", 600));
    writeTempFile(dir, "native/roslyn-worker/bin/Generated.cs", repeatLine("class G{i} {}", 600));
    writeTempFile(dir, "native/roslyn-worker/obj/Generated.cs", repeatLine("class O{i} {}", 600));
    writeTempFile(dir, "native/rust-worker/target/gen.rs", repeatLine("fn g{i}() {}", 600));
    writeTempFile(dir, "native/python-worker/__pycache__/gen.py", repeatLine("x{i} = {i}", 600));
    writeTempFile(dir, "native/python-worker/node_modules/pkg.py", repeatLine("y{i} = {i}", 600));
    writeTempFile(dir, "native/go-worker/cmd/worker/main.go", "package main\nfunc main() {}\n");

    const result = mod.checkNativeFileSizes({ rootDir: dir, allowlist: [] });
    expect(result.ok).toBe(true);
    expect(result.scannedFiles).toHaveLength(1);
    expect(result.scannedFiles[0]?.path).toBe("native/go-worker/cmd/worker/main.go");
  });

  it("fails on a stale allowlist entry (<= 500 lines or missing file)", async () => {
    const mod = await loadCheckFileSize();
    const dir = temps.create();
    writeTempFile(dir, "native/python-worker/shrunk.py", repeatLine("x_{i} = {i}", 200));

    const result = mod.checkNativeFileSizes({
      rootDir: dir,
      allowlist: [
        "native/python-worker/shrunk.py",
        "native/rust-worker/src/missing.rs",
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.staleAllowlist).toEqual([
      { path: "native/python-worker/shrunk.py", codeLines: 200 },
    ]);
    expect(result.missingAllowlist).toEqual([
      "native/rust-worker/src/missing.rs",
    ]);
  });
});

describe("eslint.config.js — 4-ring Onion boundaries, deep-import ban, and max-lines", () => {
  const eslint = new ESLint({
    cwd: REPO_ROOT,
    overrideConfigFile: path.join(REPO_ROOT, "eslint.config.js"),
  });

  async function lintVirtual(relPath: string, code: string) {
    const results = await eslint.lintText(code, {
      filePath: path.join(REPO_ROOT, ...relPath.split("/")),
    });
    return results[0]?.messages ?? [];
  }

  it("rejects node:*, bare Node built-ins, and @causoryn/* imports in packages/domain", async () => {
    const nodeBuiltinMsgs = await lintVirtual(
      "packages/domain/src/__fake.ts",
      'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n',
    );
    expect(nodeBuiltinMsgs.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);

    const bareBuiltinMsgs = await lintVirtual(
      "packages/domain/src/__fake.ts",
      'import path from "path";\nexport const p = path;\n',
    );
    expect(bareBuiltinMsgs.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);

    const pkgMsgs = await lintVirtual(
      "packages/domain/src/__fake.ts",
      'import { something } from "@causoryn/graph";\nexport const s = something;\n',
    );
    expect(pkgMsgs.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);
  });

  it("rejects Wave-1 tightened boundaries: storage-sqlite -> graph, indexing -> adapters, Ring 1 -> fs/child_process, sidecar-ipc -> non-exec @causoryn/*, non-composition mcp-server -> adapters, and deep imports", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["packages/storage-sqlite/src/__fake.ts", 'import { s } from "@causoryn/graph";\nexport const x = s;\n'],
      ["packages/indexing/src/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/graph/src/__fake.ts", 'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n'],
      ["packages/graph/src/__fake.ts", 'import { readFile } from "node:fs/promises";\nexport const x = readFile;\n'],
      ["packages/graph/src/__fake.ts", 'import { execFile } from "node:child_process";\nexport const x = execFile;\n'],
      ["packages/preflight/src/__fake.ts", 'import fs from "fs";\nexport const x = fs;\n'],
      ["packages/wiki/src/__fake.ts", 'import cp from "child_process";\nexport const x = cp;\n'],
      ["packages/contracts/src/__fake.ts", 'import { s } from "@causoryn/storage-sqlite";\nexport const x = s;\n'],
      ["packages/verification/src/__fake.ts", 'import { readFileSync } from "node:fs";\nexport const x = readFileSync;\n'],
      ["packages/graph/src/__fake.ts", 'import { s } from "@causoryn/mcp-server";\nexport const x = s;\n'],
      ["packages/sidecar-ipc/src/__fake.ts", 'import { s } from "@causoryn/domain";\nexport const x = s;\n'],
      ["packages/sidecar-ipc/src/__fake.ts", 'import { s } from "@causoryn/workspace";\nexport const x = s;\n'],
      ["packages/sidecar-ipc/src/__fake.ts", 'import { s } from "@causoryn/workspace/git";\nexport const x = s;\n'],
      ["packages/sidecar-ipc/src/__fake.ts", 'import { s } from "@causoryn/workspace/security";\nexport const x = s;\n'],
      ["packages/sidecar-ipc/src/__fake.ts", 'import { s } from "@causoryn/workspace/io";\nexport const x = s;\n'],
      ["packages/workspace/src/__fake.ts", 'import { s } from "@causoryn/graph";\nexport const x = s;\n'],
      ["adapters/typescript/src/__fake.ts", 'import { s } from "@causoryn/indexing";\nexport const x = s;\n'],
      ["packages/mcp-server/src/services-fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/tools/discover/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/context/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/runtime/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/history/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/ignore/__fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/composition/fake.ts", 'import { s } from "@causoryn/adapter-typescript/src/index.js";\nexport const x = s;\n'],
      ["packages/indexing/src/__fake.ts", 'import { s } from "@causoryn/domain/src/index.js";\nexport const x = s;\n'],
      ["packages/indexing/src/__fake.ts", 'import { s } from "@causoryn/domain/dist/index.js";\nexport const x = s;\n'],
    ];

    for (const [relPath, code] of cases) {
      const msgs = await lintVirtual(relPath, code);
      expect(
        msgs.some((m) => m.ruleId === "no-restricted-imports"),
        `Expected no-restricted-imports violation for ${relPath}: ${code.trim()}`,
      ).toBe(true);
    }
  });

  it("allows ADR-014 composition root adapter imports and sidecar-ipc -> @causoryn/workspace/exec", async () => {
    const allowedCases: ReadonlyArray<readonly [string, string]> = [
      ["packages/mcp-server/src/composition/fake.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/mcp-server/src/index-worker-entry.ts", 'import { s } from "@causoryn/adapter-typescript";\nexport const x = s;\n'],
      ["packages/sidecar-ipc/src/__fake.ts", 'import { resolveExecutable } from "@causoryn/workspace/exec";\nexport const x = resolveExecutable;\n'],
    ];

    for (const [relPath, code] of allowedCases) {
      const msgs = await lintVirtual(relPath, code);
      expect(
        msgs.filter((m) => m.ruleId === "no-restricted-imports"),
        `Unexpected no-restricted-imports violation for ${relPath}: ${code.trim()}`,
      ).toEqual([]);
    }
  });

  it("rejects a new 501-code-line TS file in packages/domain/src/__big.ts via max-lines", async () => {
    const bigCode = repeatLine("export const c_{i} = {i};", 501) + "\n";
    const msgs = await lintVirtual("packages/domain/src/__big.ts", bigCode);
    expect(msgs.some((m) => m.ruleId === "max-lines")).toBe(true);
  });

  it("enforces zero TS max-lines allowlist entries across every package and adapter source file", async () => {
    const configSource = readFileSync(path.join(REPO_ROOT, "eslint.config.js"), "utf8");
    expect(configSource).not.toContain("WAVE_0_MAX_LINES_ALLOWLIST");

    const loaded = (await import(
      new URL("../eslint.config.js", import.meta.url).href
    )) as { default: ReadonlyArray<{ readonly rules?: Readonly<Record<string, unknown>> }> };
    const maxLinesOffEntries = loaded.default.filter((entry) => {
      const rule = entry.rules?.["max-lines"];
      if (rule === "off" || rule === 0) return true;
      return Array.isArray(rule) && (rule[0] === "off" || rule[0] === 0);
    });
    expect(maxLinesOffEntries).toEqual([]);

    const bigCode = repeatLine("export const c_{i} = {i};", 501) + "\n";
    for (const relPath of [
      "packages/mcp-server/src/services.ts",
      "packages/mcp-server/src/tools/discover/__big.ts",
      "packages/graph/src/memory-repository.ts",
      "packages/storage-sqlite/src/sqlite-repository.ts",
      "adapters/typescript/src/analyzer.ts",
    ]) {
      const msgs = await lintVirtual(relPath, bigCode);
      expect(
        msgs.some((m) => m.ruleId === "max-lines"),
        `Expected max-lines violation with zero TS allowlist for ${relPath}`,
      ).toBe(true);
    }
  });

  it("exempts test files under src/ from max-lines", async () => {
    const bigTestCode = repeatLine("export const t_{i} = {i};", 505) + "\n";
    const msgs = await lintVirtual("packages/domain/src/__big.test.ts", bigTestCode);
    expect(msgs.some((m) => m.ruleId === "max-lines")).toBe(false);
  });

  it("allows valid inward imports and 450 code lines + 100 blank/comment lines in packages/graph/src/__ok.ts", async () => {
    const okCode = [
      'import type { NodeRef } from "@causoryn/domain";',
      repeatLine("// comment {i}", 50),
      repeatLine("", 50),
      repeatLine("export const ok_{i}: NodeRef | number = {i};", 449),
    ].join("\n") + "\n";

    const msgs = await lintVirtual("packages/graph/src/__ok.ts", okCode);
    expect(msgs.filter((m) => m.severity === 2)).toEqual([]);
  });
});
