import { describe, expect, it } from "vitest";

import {
  loadWorkspacePackages,
  MAX_WORKSPACE_MANIFESTS,
  selectWorkspaceManifestPaths,
  type TsAdapterSourceFile,
} from "../src/index.js";

/**
 * Which package.json files of a source tree (a git commit, where nothing can
 * be listed on disk) the workspace analysis uses: the order of the disk
 * loader (root, workspace patterns, ancestors of the analyzed sources, then by
 * depth and path) within its limit of 256 manifests. The in-memory loader
 * (`loadWorkspacePackages` with `packageFiles`) keeps the first 256 manifests
 * in plain path order, so a caller with more must choose first.
 */

const ROOT_WITH_WORKSPACES = JSON.stringify({ name: "root", workspaces: ["packages/*"] });

function appsManifests(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `apps/a${String(index).padStart(3, "0")}/package.json`);
}

describe("selectWorkspaceManifestPaths", () => {
  it("keeps the root, the workspace packages and the source ancestors before the manifests that sort earlier by path", () => {
    const manifestPaths = [
      "package.json",
      ...appsManifests(300),
      "packages/lib/package.json",
      "packages/app/package.json",
    ];
    const selection = selectWorkspaceManifestPaths({
      manifestPaths,
      sourceRelativePaths: ["packages/app/src/main.ts"],
      rootManifestContent: ROOT_WITH_WORKSPACES,
    });
    expect(selection.selected).toHaveLength(MAX_WORKSPACE_MANIFESTS);
    expect(selection.selected.slice(0, 3)).toEqual(["package.json", "packages/app/package.json", "packages/lib/package.json"]);
    expect(selection.omitted).toHaveLength(303 - MAX_WORKSPACE_MANIFESTS);
    // The rest is taken by depth and path: apps/a000 first, the last apps are left out.
    expect(selection.selected[3]).toBe("apps/a000/package.json");
    expect(selection.omitted[0]).toBe("apps/a253/package.json");
    expect(selection.omitted.at(-1)).toBe("apps/a299/package.json");
  });

  it("keeps the manifest of a source directory even without workspace patterns", () => {
    const selection = selectWorkspaceManifestPaths({
      manifestPaths: ["package.json", ...appsManifests(300), "packages/lib/package.json"],
      sourceRelativePaths: ["packages/lib/src/index.ts"],
      rootManifestContent: JSON.stringify({ name: "root" }),
    });
    expect(selection.selected).toContain("packages/lib/package.json");
    expect(selection.selected.slice(0, 2)).toEqual(["package.json", "packages/lib/package.json"]);
    expect(selection.omitted).toHaveLength(302 - MAX_WORKSPACE_MANIFESTS);
  });

  it("gives a loader the manifests it needs: the plain in-memory loader drops the workspace package, the selection keeps it", () => {
    const manifests: TsAdapterSourceFile[] = [
      { relativePath: "package.json", content: ROOT_WITH_WORKSPACES },
      ...appsManifests(300).map((relativePath, index) => ({
        relativePath,
        content: JSON.stringify({ name: `@fixture/a${String(index)}` }),
      })),
      { relativePath: "packages/lib/package.json", content: JSON.stringify({ name: "@acme/lib" }) },
    ];
    const everything = loadWorkspacePackages("/ws", manifests, undefined, ["packages/app/src/main.ts"]);
    expect(everything.packages.has("@acme/lib")).toBe(false);

    const selection = selectWorkspaceManifestPaths({
      manifestPaths: manifests.map((file) => file.relativePath),
      sourceRelativePaths: ["packages/app/src/main.ts"],
      rootManifestContent: ROOT_WITH_WORKSPACES,
    });
    const chosen = new Set(selection.selected);
    const selected = loadWorkspacePackages(
      "/ws",
      manifests.filter((file) => chosen.has(file.relativePath)),
      undefined,
      ["packages/app/src/main.ts"],
    );
    expect(selected.packages.has("@acme/lib")).toBe(true);
    expect(selected.packages.size).toBe(MAX_WORKSPACE_MANIFESTS);
  });

  it("leaves out what the loader never uses: node_modules, invalid paths, too deep and unrelated, excluded by a pattern", () => {
    const selection = selectWorkspaceManifestPaths({
      manifestPaths: [
        "package.json",
        "node_modules/dep/package.json",
        "src/node_modules/dep/package.json",
        "a/../package.json",
        "/abs/package.json",
        "a/b/c/d/e/package.json",
        "packages/legacy/package.json",
        "packages/keep/package.json",
        "notes/readme.json",
      ],
      sourceRelativePaths: [],
      rootManifestContent: JSON.stringify({ name: "root", workspaces: ["packages/*", "!packages/legacy"] }),
    });
    expect(selection.selected).toEqual(["package.json", "packages/keep/package.json"]);
    expect(selection.omitted).toEqual([]);
  });

  it("keeps the ancestors of the sources at any depth: their module format applies to every file below", () => {
    const deep = "a/b/c/d/e/f/package.json";
    const selection = selectWorkspaceManifestPaths({
      manifestPaths: ["package.json", deep, "a/b/c/d/e/package.json"],
      sourceRelativePaths: ["a/b/c/d/e/f/src.ts"],
    });
    expect(selection.selected).toEqual(["package.json", "a/b/c/d/e/package.json", deep]);
  });

  it("does not depend on the order of its input and ignores an unreadable root manifest", () => {
    const manifestPaths = ["package.json", ...appsManifests(40), "packages/lib/package.json"];
    const forward = selectWorkspaceManifestPaths({
      manifestPaths,
      sourceRelativePaths: ["apps/a005/x.ts", "packages/lib/y.ts"],
      rootManifestContent: "{ not json",
    });
    const reversed = selectWorkspaceManifestPaths({
      manifestPaths: [...manifestPaths].reverse(),
      sourceRelativePaths: ["packages/lib/y.ts", "apps/a005/x.ts"],
      rootManifestContent: "{ not json",
    });
    expect(reversed).toEqual(forward);
    expect(forward.selected).toHaveLength(42);
  });

  it("handles a tree without a root manifest", () => {
    const selection = selectWorkspaceManifestPaths({
      manifestPaths: ["packages/lib/package.json"],
      sourceRelativePaths: [],
      rootManifestContent: ROOT_WITH_WORKSPACES,
    });
    expect(selection.selected).toEqual(["packages/lib/package.json"]);
  });
});
