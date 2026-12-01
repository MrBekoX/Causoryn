import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { InMemoryGraphRepository } from "@causoryn/graph";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { IndexService } from "../src/index.js";
import { TEST_INDEXING_ADAPTERS } from "./helpers/default-adapters.js";

/**
 * Hardening wiring: the Python, Go and Rust adapters exclude PATH entries that
 * live inside the analyzed workspace when they resolve toolchain executables,
 * but only if IndexService tells them where the workspace is. Without
 * `workspaceRoot`, a server started with `--root <repo>` from a different cwd
 * would let PATH entries inside the repo win. This test pins that every
 * full-pipeline adapter call receives the canonical workspace root.
 */

describe("IndexService passes the workspace root to sidecar adapters", () => {
  it("python, go and rust adapter calls receive the canonical workspace root", async () => {
    const captured: Record<string, string | undefined> = {};
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "causoryn-wsroot-")));
    try {
      writeFileSync(path.join(root, "app.py"), "def main():\n    return 1\n", "utf8");
      writeFileSync(path.join(root, "main.go"), "package main\n\nfunc main() {}\n", "utf8");
      writeFileSync(path.join(root, "lib.rs"), "pub fn run() {}\n", "utf8");

      const service = new IndexService({
        workspaceId: "wsroot",
        policy: WorkspaceAccessPolicy.create({ allowRoots: [root] }),
        repository: new InMemoryGraphRepository(),
        adapters: {
          ...TEST_INDEXING_ADAPTERS,
          python: {
            ...TEST_INDEXING_ADAPTERS.python,
            analyzeWorkspace: async (input) => {
              captured["python"] = input.workspaceRoot;
              return TEST_INDEXING_ADAPTERS.python.analyzeWorkspace({
                ...input,
                options: { ...input.options, pythonCommand: "__missing_python__" },
              });
            },
          },
          go: {
            ...TEST_INDEXING_ADAPTERS.go,
            analyzeWorkspace: async (input) => {
              captured["go"] = input.workspaceRoot;
              return TEST_INDEXING_ADAPTERS.go.analyzeWorkspace({
                ...input,
                options: {
                  ...input.options,
                  goBinaryPath: "__missing_go__",
                  goWorkerBinaryPath: "__missing_go_worker__",
                },
              });
            },
          },
          rust: {
            ...TEST_INDEXING_ADAPTERS.rust,
            analyzeWorkspace: async (input) => {
              captured["rust"] = input.workspaceRoot;
              return TEST_INDEXING_ADAPTERS.rust.analyzeWorkspace({ ...input, files: [] });
            },
          },
        },
        clock: () => "2026-11-24T00:00:00.000Z",
        limits: { maxFiles: 1_000 },
      });

      await service.runIndexAsync(root).catch(() => undefined);

      for (const lang of ["python", "go", "rust"]) {
        expect(captured[lang], `${lang} adapter must receive workspaceRoot`).toBeDefined();
        expect(path.resolve(captured[lang] as string).toLowerCase()).toBe(path.resolve(root).toLowerCase());
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
