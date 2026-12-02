/**
 * TS-Native Onion Architecture permanent mechanical guardrail tests (ADR-014, Waves 0–4).
 *
 * Covers:
 * - `scripts/check-file-size.mjs`: per-language non-blank/non-comment line
 *   counting, permanent 500-line enforcement across all 4 native workers with
 *   `WAVE_3_ALLOWLIST = []` (0 exemptions), `*_test.go` and build directory
 *   exclusions, and stale/missing allowlist checks.
 * - `eslint.config.js`: deep-import bans, 4-ring `no-restricted-imports`
 *   boundaries, and permanent zero-exemption `max-lines: 500` enforcement via
 *   ESLint's `lintText` API and flat-config inspection.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  readonly NATIVE_WORKER_DIRS: readonly string[];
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

  it("permanently locks WAVE_3_ALLOWLIST to [] (zero native exemptions) and passes on all 4 native workers", async () => {
    const mod = await loadCheckFileSize();
    const scriptSource = readFileSync(path.join(REPO_ROOT, "scripts", "check-file-size.mjs"), "utf8");
    expect(mod.MAX_CODE_LINES).toBe(500);
    expect(mod.WAVE_3_ALLOWLIST).toEqual([]);
    expect(mod.WAVE_3_ALLOWLIST).toHaveLength(0);
    expect(scriptSource).toMatch(/export\s+const\s+WAVE_3_ALLOWLIST\s*=\s*\[\s*\]\s*;/);

    const expectedWorkerDirs = [
      "native/roslyn-worker",
      "native/python-worker",
      "native/rust-worker",
      "native/go-worker",
    ];
    expect([...mod.NATIVE_WORKER_DIRS].sort()).toEqual([...expectedWorkerDirs].sort());

    const result = mod.checkNativeFileSizes({ rootDir: REPO_ROOT });
    expect(result.violations).toEqual([]);
    expect(result.staleAllowlist).toEqual([]);
    expect(result.missingAllowlist).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.scannedFiles.length).toBeGreaterThanOrEqual(4);
    expect(result.scannedFiles.filter((f) => f.allowlisted)).toEqual([]);

    for (const workerDir of expectedWorkerDirs) {
      const workerFiles = result.scannedFiles.filter((f) => f.path.startsWith(`${workerDir}/`));
      expect(workerFiles.length, `Expected scanned native files under ${workerDir}`).toBeGreaterThan(0);
      for (const entry of workerFiles) {
        expect(entry.allowlisted, `${entry.path} must not be allowlisted`).toBe(false);
        expect(entry.codeLines, `${entry.path} must stay <= 500 code lines`).toBeLessThanOrEqual(500);
      }
    }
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

  it("rejects the import forms the Ring 0 / Ring 1 rules used to let through (any bare built-in, dynamic import, require, createRequire)", async () => {
    const boundaryRules = new Set(["no-restricted-imports", "no-restricted-syntax", "@typescript-eslint/no-require-imports"]);
    const cases: ReadonlyArray<readonly [string, string]> = [
      // Ring 0: every Node.js built-in, not only the hand-picked ones.
      ["packages/domain/src/__fake.ts", 'import net from "net";\nexport const x = net;\n'],
      ["packages/domain/src/__fake.ts", 'import http from "http";\nexport const x = http;\n'],
      ["packages/domain/src/__fake.ts", 'import dns from "dns/promises";\nexport const x = dns;\n'],
      // Ring 0 and Ring 1 pure core: no dynamic import / require escape hatch.
      ["packages/domain/src/__fake.ts", 'export const load = () => import("node:fs");\n'],
      ["packages/graph/src/__fake.ts", 'export const load = () => import("node:fs");\n'],
      ["packages/verification/src/__fake.ts", 'export const load = (name: string) => import(name);\n'],
      ["packages/wiki/src/__fake.ts", 'const fs = require("fs");\nexport const x = fs;\n'],
      ["packages/contracts/src/__fake.ts", 'import { createRequire } from "node:module";\nexport const x = createRequire;\n'],
      ["packages/preflight/src/__fake.ts", 'import { createRequire } from "module";\nexport const x = createRequire;\n'],
    ];
    for (const [relPath, code] of cases) {
      const msgs = await lintVirtual(relPath, code);
      expect(
        msgs.some((m) => m.ruleId !== null && boundaryRules.has(m.ruleId)),
        `Expected a ring-boundary violation for ${relPath}: ${code.trim()}`,
      ).toBe(true);
    }
  });

  it("limits Ring 1 -> Ring 2 imports to the documented ADR-014 exceptions (graph/src/export.ts and contracts/src/discover.ts -> @causoryn/workspace, indexing -> workspace + sidecar-ipc)", async () => {
    const refused: ReadonlyArray<readonly [string, string]> = [
      ["packages/preflight/src/__fake.ts", 'import { s } from "@causoryn/workspace";\nexport const x = s;\n'],
      ["packages/verification/src/__fake.ts", 'import { s } from "@causoryn/workspace";\nexport const x = s;\n'],
      ["packages/wiki/src/__fake.ts", 'import { s } from "@causoryn/workspace";\nexport const x = s;\n'],
      ["packages/wiki/src/__fake.ts", 'import { s } from "@causoryn/workspace/io";\nexport const x = s;\n'],
      // graph and contracts: only the two documented files, and only the package root.
      ["packages/graph/src/__fake.ts", 'import { OutputAccessPolicy } from "@causoryn/workspace";\nexport const x = OutputAccessPolicy;\n'],
      ["packages/contracts/src/__fake.ts", 'import { readBoundedTextFile } from "@causoryn/workspace";\nexport const x = readBoundedTextFile;\n'],
      ["packages/graph/src/export.ts", 'import { s } from "@causoryn/workspace/git";\nexport const x = s;\n'],
      ["packages/contracts/src/discover.ts", 'import { s } from "@causoryn/workspace/exec";\nexport const x = s;\n'],
      ["packages/graph/src/__fake.ts", 'import { s } from "@causoryn/sidecar-ipc";\nexport const x = s;\n'],
      ["packages/contracts/src/__fake.ts", 'import { s } from "@causoryn/sidecar-ipc";\nexport const x = s;\n'],
      ["packages/preflight/src/__fake.ts", 'import { s } from "@causoryn/sidecar-ipc";\nexport const x = s;\n'],
      ["packages/verification/src/__fake.ts", 'import { s } from "@causoryn/sidecar-ipc";\nexport const x = s;\n'],
      ["packages/wiki/src/__fake.ts", 'import { s } from "@causoryn/sidecar-ipc";\nexport const x = s;\n'],
    ];
    for (const [relPath, code] of refused) {
      const msgs = await lintVirtual(relPath, code);
      expect(
        msgs.some((m) => m.ruleId === "no-restricted-imports"),
        `Expected no-restricted-imports violation for ${relPath}: ${code.trim()}`,
      ).toBe(true);
    }

    const allowed: ReadonlyArray<readonly [string, string]> = [
      ["packages/graph/src/export.ts", 'import { OutputAccessPolicy } from "@causoryn/workspace";\nexport const x = OutputAccessPolicy;\n'],
      ["packages/contracts/src/discover.ts", 'import { readBoundedTextFile } from "@causoryn/workspace";\nexport const x = readBoundedTextFile;\n'],
      ["packages/indexing/src/__fake.ts", 'import { s } from "@causoryn/workspace";\nexport const x = s;\n'],
      ["packages/indexing/src/__fake.ts", 'import { s } from "@causoryn/sidecar-ipc";\nexport const x = s;\n'],
    ];
    for (const [relPath, code] of allowed) {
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

  it("permanently locks zero TS max-lines allowlist entries and zero max-lines overrides across every package and adapter source file", async () => {
    const configSource = readFileSync(path.join(REPO_ROOT, "eslint.config.js"), "utf8");
    expect(configSource).not.toContain("WAVE_0_MAX_LINES_ALLOWLIST");
    expect(configSource).not.toContain("MAX_LINES_ALLOWLIST");
    expect(configSource).not.toMatch(/["']max-lines["']\s*:\s*(?:["']off["']|0|\[?\s*["']off["']|\[\s*0\b)/);

    interface FlatConfigEntry {
      readonly files?: readonly string[];
      readonly ignores?: readonly string[];
      readonly rules?: Readonly<Record<string, unknown>>;
    }

    const loaded = (await import(
      new URL("../eslint.config.js", import.meta.url).href
    )) as { default: readonly FlatConfigEntry[] };

    const maxLinesEntries = loaded.default.filter(
      (entry) => entry.rules !== undefined && Object.prototype.hasOwnProperty.call(entry.rules, "max-lines"),
    );
    const maxLinesWeakOrOffEntries = maxLinesEntries.filter((entry) => {
      const rule = entry.rules?.["max-lines"];
      if (rule === "off" || rule === 0 || rule === "warn" || rule === 1) return true;
      return Array.isArray(rule) && (rule[0] === "off" || rule[0] === 0 || rule[0] === "warn" || rule[0] === 1);
    });
    expect(maxLinesWeakOrOffEntries).toEqual([]);
    expect(maxLinesEntries).toHaveLength(1);

    const activeMaxLines = maxLinesEntries[0];
    expect(activeMaxLines?.files).toEqual(["packages/*/src/**/*.ts", "adapters/*/src/**/*.ts"]);
    expect([...(activeMaxLines?.ignores ?? [])].sort()).toEqual(["**/*.spec.ts", "**/*.test.ts"]);
    expect(activeMaxLines?.rules?.["max-lines"]).toEqual([
      "error",
      {
        max: 500,
        skipBlankLines: true,
        skipComments: true,
      },
    ]);

    const inlineMaxLinesDisables: string[] = [];
    const scanProductionTs = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanProductionTs(full);
        } else if (
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          !entry.name.endsWith(".spec.ts")
        ) {
          const content = readFileSync(full, "utf8");
          if (/eslint-disable[^\r\n]*\bmax-lines\b/.test(content)) {
            inlineMaxLinesDisables.push(path.relative(REPO_ROOT, full).replace(/\\/g, "/"));
          }
        }
      }
    };
    for (const parent of ["packages", "adapters"]) {
      for (const pkgEntry of readdirSync(path.join(REPO_ROOT, parent), { withFileTypes: true })) {
        if (!pkgEntry.isDirectory()) continue;
        const srcDir = path.join(REPO_ROOT, parent, pkgEntry.name, "src");
        try {
          scanProductionTs(srcDir);
        } catch {
          // Packages without a src/ directory are skipped.
        }
      }
    }
    expect(inlineMaxLinesDisables).toEqual([]);

    const bigCode = repeatLine("export const c_{i} = {i};", 501) + "\n";
    for (const relPath of [
      "packages/mcp-server/src/services.ts",
      "packages/mcp-server/src/tools/discover/__big.ts",
      "packages/mcp-server/src/composition/__big.ts",
      "packages/graph/src/memory-repository.ts",
      "packages/storage-sqlite/src/sqlite-repository.ts",
      "packages/workspace/src/__big.ts",
      "packages/indexing/src/__big.ts",
      "packages/causoryn/src/__big.ts",
      "adapters/typescript/src/analyzer.ts",
      "adapters/rust/src/__big.ts",
    ]) {
      const msgs = await lintVirtual(relPath, bigCode);
      expect(
        msgs.some((m) => m.ruleId === "max-lines" && m.severity === 2),
        `Expected error-level max-lines violation with zero TS allowlist for ${relPath}`,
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
