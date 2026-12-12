import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectGoWorkFiles, MAX_GO_WORK_BYTES } from "../src/work-files.js";

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

const identityNormalize = (raw: string): string => raw.replace(/\\/g, "/");

describe("collectGoWorkFiles (GO-03b safe reader & buildInputs isolation)", () => {
  it("reads root and ancestor go.work files safely when buildInputs is undefined", () => {
    const root = makeTempDir("causoryn-gowork-disk-");
    mkdirSync(path.join(root, "backend", "api"), { recursive: true });
    writeFileSync(path.join(root, "go.work"), "go 1.25\nuse ./backend/api\n", "utf8");
    writeFileSync(
      path.join(root, "backend", "go.work"),
      "go 1.25\nreplace example.com/old => ./shared\n",
      "utf8",
    );

    const found = collectGoWorkFiles({
      workspaceRoot: root,
      buildInputs: undefined,
      sourcePaths: ["backend/api/main.go"],
      existingModulePaths: new Set(["backend/api/go.mod"]),
      normalizePath: identityNormalize,
    });

    expect(found.map((entry) => entry.relativePath)).toEqual(["backend/go.work", "go.work"]);
  });

  it("never reads live-disk go.work when buildInputs is provided (history isolation)", () => {
    const root = makeTempDir("causoryn-gowork-hist-");
    writeFileSync(
      path.join(root, "go.work"),
      "go 1.25\nreplace example.com/leaked => ./shared\n",
      "utf8",
    );

    const emptyCommit = collectGoWorkFiles({
      workspaceRoot: root,
      buildInputs: [],
      sourcePaths: ["api/main.go"],
      existingModulePaths: new Set(["api/go.mod"]),
      normalizePath: identityNormalize,
    });
    expect(emptyCommit).toEqual([]);

    const pinnedCommit = collectGoWorkFiles({
      workspaceRoot: root,
      buildInputs: [
        { relativePath: "go.work", content: "go 1.25\nreplace example.com/pinned => ./shared\n" },
        { relativePath: "api/go.mod", content: "module example.com/api\n" },
      ],
      sourcePaths: ["api/main.go"],
      existingModulePaths: new Set(["api/go.mod"]),
      normalizePath: identityNormalize,
    });
    expect(pinnedCommit).toEqual([
      { relativePath: "go.work", content: "go 1.25\nreplace example.com/pinned => ./shared\n" },
    ]);
  });

  it("rejects oversized go.work files and skips duplicates already in moduleFiles", () => {
    const root = makeTempDir("causoryn-gowork-bounds-");
    writeFileSync(path.join(root, "go.work"), "x".repeat(MAX_GO_WORK_BYTES + 64), "utf8");

    const oversized = collectGoWorkFiles({
      workspaceRoot: root,
      buildInputs: undefined,
      sourcePaths: ["main.go"],
      existingModulePaths: new Set(),
      normalizePath: identityNormalize,
    });
    expect(oversized).toEqual([]);

    const dedup = collectGoWorkFiles({
      workspaceRoot: root,
      buildInputs: [{ relativePath: "go.work", content: "go 1.25\n" }],
      sourcePaths: ["main.go"],
      existingModulePaths: new Set(["go.work"]),
      normalizePath: identityNormalize,
    });
    expect(dedup).toEqual([]);
  });

  it("never follows a symlinked go.work pointing outside workspaceRoot", () => {
    const root = makeTempDir("causoryn-gowork-ws-");
    const outside = makeTempDir("causoryn-gowork-out-");
    const target = path.join(outside, "secret.work");
    writeFileSync(target, "go 1.25\nreplace example.com/escape => ./x\n", "utf8");
    const linkPath = path.join(root, "go.work");
    let linked = false;
    try {
      symlinkSync(target, linkPath, "file");
      linked = true;
    } catch {
      // Unprivileged Windows environments without Developer Mode may disallow file symlinks.
    }
    if (!linked) return;

    const found = collectGoWorkFiles({
      workspaceRoot: root,
      buildInputs: undefined,
      sourcePaths: ["main.go"],
      existingModulePaths: new Set(),
      normalizePath: identityNormalize,
    });
    expect(found).toEqual([]);
  });
});
