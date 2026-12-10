import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_INDEXED_ADAPTERS,
  createDefaultIndexingAdapters,
  createGitReader,
  createSourceRevisionReader,
  createWikiArtifactWriter,
  resolveDefaultWorkerEntryPath,
} from "../src/composition/index.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const MCP_SRC_DIR = path.resolve(TEST_DIR, "..", "src");

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

describe("mcp-server composition root (ADR-014 Ring 3)", () => {
  it("constructs default IndexingAdaptersPort with all 8 concrete adapters matching DEFAULT_INDEXED_ADAPTERS", () => {
    const adapters = createDefaultIndexingAdapters();
    expect(adapters.indexedAdapters).toBe(DEFAULT_INDEXED_ADAPTERS);
    expect(DEFAULT_INDEXED_ADAPTERS.map((entry) => entry.language)).toEqual([
      "typescript",
      "csharp",
      "python",
      "go",
      "rust",
      "java",
      "kotlin",
      "php",
    ]);
    expect(typeof adapters.typescript.analyzeProgram).toBe("function");
    expect(typeof adapters.csharp.analyzeWorkspace).toBe("function");
    expect(typeof adapters.python.analyzeWorkspace).toBe("function");
    expect(typeof adapters.go.analyzeWorkspace).toBe("function");
    expect(typeof adapters.rust.analyzeWorkspace).toBe("function");
    expect(typeof adapters.rust.defaultWorkerDir).toBe("function");
    expect(typeof adapters.java.analyzeWorkspace).toBe("function");
    expect(typeof adapters.kotlin.analyzeWorkspace).toBe("function");
    expect(typeof adapters.php.analyzeWorkspace).toBe("function");
  });

  it("exposes Ring 2 I/O port factories (createGitReader, createSourceRevisionReader, createWikiArtifactWriter)", () => {
    const gitReader = createGitReader();
    expect(typeof gitReader.readGitTree).toBe("function");
    expect(typeof gitReader.readGitBlob).toBe("function");

    const sourceRevisionReader = createSourceRevisionReader();
    expect(typeof sourceRevisionReader.resolveSourceRevision).toBe("function");

    expect(typeof createWikiArtifactWriter).toBe("function");
  });

  it("resolves dev index-worker-entry.ts and bundled index-worker.mjs fail-closed", () => {
    const devEntry = resolveDefaultWorkerEntryPath();
    expect(devEntry).toBe(realpathSync(path.join(MCP_SRC_DIR, "index-worker-entry.ts")));

    const tempDist = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-comp-worker-")));
    tempDirs.push(tempDist);
    const fakeBundle = path.join(tempDist, "mcp-server.mjs");
    const fakeWorker = path.join(tempDist, "index-worker.mjs");
    writeFileSync(fakeBundle, "export {};\n", "utf8");
    writeFileSync(fakeWorker, "export {};\n", "utf8");

    expect(resolveDefaultWorkerEntryPath(pathToFileURL(fakeBundle).href)).toBe(fakeWorker);
    expect(resolveDefaultWorkerEntryPath("not-a-valid-file-url")).toBeUndefined();
  });

  it("restricts @causoryn/adapter-* imports strictly to src/composition/** and src/index-worker-entry.ts", () => {
    const compositionPrefix = `${path.join(MCP_SRC_DIR, "composition")}${path.sep}`;
    const workerEntry = path.join(MCP_SRC_DIR, "index-worker-entry.ts");
    const offenders: string[] = [];

    for (const filePath of collectTsFiles(MCP_SRC_DIR)) {
      if (filePath.startsWith(compositionPrefix) || filePath === workerEntry) {
        continue;
      }
      const source = readFileSync(filePath, "utf8");
      if (/@causoryn\/adapter-/.test(source)) {
        offenders.push(path.relative(MCP_SRC_DIR, filePath));
      }
    }

    expect(offenders).toEqual([]);
  });
});
