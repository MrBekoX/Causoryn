import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { findDeadCode } from "@causoryn/graph";
import { afterEach, describe, expect, it } from "vitest";

import { createCausorynContext, type CausorynContext } from "../src/index.js";
import {
  MAX_MANIFEST_BYTES_TOTAL,
  MAX_MANIFEST_FILE_BYTES,
  MAX_MANIFEST_PATH_CHARS,
  MAX_MANIFESTS,
  readWorkspaceManifests,
} from "../src/tools/insights/manifests.js";
import type { ServiceDeps } from "../src/tools/shared/service-deps.js";

/**
 * The graph libraries do no file I/O: the tool hands them manifest text it read
 * itself. This is the only place a workspace file is opened for the insights, so
 * its bounds and its link handling are tested on their own.
 */

const roots: string[] = [];
const contexts: CausorynContext[] = [];

afterEach(() => {
  for (const context of contexts.splice(0)) context.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function makeRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-manifests-")));
  roots.push(root);
  return root;
}

function put(root: string, relativePath: string, content: string): void {
  const target = path.join(root, ...relativePath.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

async function indexed(root: string): Promise<CausorynContext> {
  const context = createCausorynContext(
    { workspaceId: "default", allowRoots: [root], autoIndex: false },
    { logger: () => undefined },
  );
  contexts.push(context);
  await context.indexService.runIndexAsync(root);
  return context;
}

function jsonOfSize(bytes: number): string {
  const head = '{"name":"big","description":"';
  const tail = '"}';
  return `${head}${"x".repeat(Math.max(0, bytes - head.length - tail.length))}${tail}`;
}

describe("readWorkspaceManifests", { timeout: 120_000 }, () => {
  it("picks every supported manifest of the inventory, shallowest first, and nothing else", async () => {
    const root = makeRoot();
    put(root, "README.md", "# readme\n");
    put(root, "src/a.ts", "export const a = 1;\n");
    put(root, "package.json", '{"name":"root"}');
    put(root, "svc/Svc.csproj", "<Project/>");
    put(root, "py/pyproject.toml", "[project]\nname='x'\n");
    put(root, "py/requirements.txt", "requests\n");
    put(root, "py/dev-requirements.txt", "pytest\n");
    put(root, "go.mod", "module example.test/m\n");
    put(root, "Cargo.toml", "[package]\nname='x'\n");
    put(root, "notes/requirements-notes.md", "not a manifest\n");
    const context = await indexed(root);

    const result = await readWorkspaceManifests(context, root, "default");

    expect(result.found).toBe(7);
    expect(result.manifests.map((manifest) => manifest.relativePath)).toEqual([
      "Cargo.toml",
      "go.mod",
      "package.json",
      "py/dev-requirements.txt",
      "py/pyproject.toml",
      "py/requirements.txt",
      "svc/Svc.csproj",
    ]);
    expect(result.skipped).toEqual({ unreadable: 0, tooLarge: 0, overLimit: 0, overBudget: 0, pathTooLong: 0 });
    expect(result.warnings).toEqual([]);
  });

  it("skips a manifest that grew past the per-file limit after indexing and says so", async () => {
    const root = makeRoot();
    put(root, "package.json", '{"name":"small"}');
    put(root, "a/package.json", '{"name":"grows"}');
    const context = await indexed(root);
    put(root, "a/package.json", jsonOfSize(MAX_MANIFEST_FILE_BYTES + 1000));

    const result = await readWorkspaceManifests(context, root, "default");

    expect(result.manifests.map((manifest) => manifest.relativePath)).toEqual(["package.json"]);
    expect(result.skipped.tooLarge).toBe(1);
    expect(result.warnings.join("\n")).toMatch(/larger than/i);
  });

  it("reads at most MAX_MANIFESTS files and reports the rest as overLimit", async () => {
    const root = makeRoot();
    const total = MAX_MANIFESTS + 5;
    for (let index = 0; index < total; index += 1) {
      put(root, `pkg${String(index).padStart(3, "0")}/package.json`, `{"name":"p${String(index)}"}`);
    }
    const context = await indexed(root);

    const result = await readWorkspaceManifests(context, root, "default");

    expect(result.found).toBe(total);
    expect(result.manifests).toHaveLength(MAX_MANIFESTS);
    expect(result.skipped.overLimit).toBe(5);
    expect(result.warnings.join("\n")).toContain(String(MAX_MANIFESTS));
  });

  it("stops at the total byte budget and reports the rest as overBudget", async () => {
    const root = makeRoot();
    const each = 900_000;
    const count = Math.ceil(MAX_MANIFEST_BYTES_TOTAL / each) + 2;
    for (let index = 0; index < count; index += 1) {
      put(root, `big${String(index).padStart(2, "0")}/package.json`, jsonOfSize(each));
    }
    const context = await indexed(root);

    const result = await readWorkspaceManifests(context, root, "default");

    const readBytes = result.manifests.reduce((sum, manifest) => sum + manifest.content.length, 0);
    expect(readBytes).toBeLessThanOrEqual(MAX_MANIFEST_BYTES_TOTAL);
    expect(result.skipped.overBudget).toBeGreaterThan(0);
    expect(result.manifests.length + result.skipped.overBudget).toBe(count);
  });

  it("does not follow a manifest that became a symbolic link", async (testContext) => {
    const root = makeRoot();
    const outside = makeRoot();
    put(outside, "package.json", '{"name":"outside-secret"}');
    put(root, "package.json", '{"name":"root"}');
    put(root, "linked/package.json", '{"name":"will-be-a-link"}');
    const context = await indexed(root);
    rmSync(path.join(root, "linked", "package.json"));
    try {
      symlinkSync(path.join(outside, "package.json"), path.join(root, "linked", "package.json"), "file");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") {
        testContext.skip(`symbolic links cannot be created on this machine (${String(code)})`);
        return;
      }
      throw error;
    }

    const result = await readWorkspaceManifests(context, root, "default");

    expect(result.manifests.map((manifest) => manifest.relativePath)).toEqual(["package.json"]);
    expect(JSON.stringify(result)).not.toContain("outside-secret");
    expect(result.skipped.unreadable).toBe(1);
  });

  it("an empty inventory gives an empty read, not an error", async () => {
    const root = makeRoot();
    put(root, "src/a.ts", "export const a = 1;\n");
    const context = await indexed(root);

    const result = await readWorkspaceManifests(context, root, "default");

    expect(result.found).toBe(0);
    expect(result.manifests).toEqual([]);
  });

  describe("a manifest path longer than the library accepts", () => {
    /** An inventory that lists the given paths; every path is allowed by the (fake) policy unless `denied`. */
    function fakeDeps(paths: readonly string[], denied: readonly string[] = []) {
      const checked: string[] = [];
      const deps = {
        repository: { listFiles: () => paths.map((relativePath) => ({ relativePath })) },
        policy: {
          checkPath: (_root: string, candidate: string) => {
            checked.push(candidate);
            return denied.includes(candidate)
              ? { allowed: false as const, relativePath: candidate }
              : { allowed: true as const, relativePath: candidate };
          },
        },
      } as unknown as Pick<ServiceDeps, "policy" | "repository">;
      return { deps, checked };
    }

    const tooLong = `${"d/".repeat(520)}package.json`;
    const atBound = `${"d/".repeat(506)}package.json`;

    it("skips it before any file is opened, counts it, warns, and keeps the rest", async () => {
      const root = makeRoot();
      put(root, "package.json", '{"name":"short"}');
      const { deps, checked } = fakeDeps(["package.json", tooLong]);

      const result = await readWorkspaceManifests(deps, root, "default");

      expect(tooLong.length).toBeGreaterThan(MAX_MANIFEST_PATH_CHARS);
      expect(result.found).toBe(2);
      expect(result.manifests.map((manifest) => manifest.relativePath)).toEqual(["package.json"]);
      expect(result.skipped).toEqual({ unreadable: 0, tooLarge: 0, overLimit: 0, overBudget: 0, pathTooLong: 1 });
      expect(checked).not.toContain(tooLong);
      expect(result.warnings.join("\n")).toMatch(/path/i);
      expect(result.warnings.join("\n")).toContain(String(MAX_MANIFEST_PATH_CHARS));
    });

    it("a path of exactly the library bound still goes through the policy and the reader", async () => {
      const root = makeRoot();
      expect(atBound.length).toBe(MAX_MANIFEST_PATH_CHARS);
      const { deps, checked } = fakeDeps([atBound], [atBound]);

      const result = await readWorkspaceManifests(deps, root, "default");

      expect(checked).toEqual([atBound]);
      expect(result.skipped).toEqual({ unreadable: 1, tooLarge: 0, overLimit: 0, overBudget: 0, pathTooLong: 0 });
    });

    it("the library accepts a manifest path of MAX_MANIFEST_PATH_CHARS and rejects one more (the mirror is pinned)", async () => {
      const root = makeRoot();
      put(root, "src/a.ts", "export const a = 1;\n");
      const context = await indexed(root);
      const snapshot = context.repository.getLatestPublished("default")?.snapshot;
      if (snapshot === undefined) throw new Error("the fixture was not indexed");

      const accepted = { relativePath: "a".repeat(MAX_MANIFEST_PATH_CHARS), content: "{}" };
      const rejected = { relativePath: "a".repeat(MAX_MANIFEST_PATH_CHARS + 1), content: "{}" };
      expect(() => findDeadCode(snapshot, { manifests: [accepted] })).not.toThrow();
      expect(() => findDeadCode(snapshot, { manifests: [rejected] })).toThrow();
    });
  });
});
