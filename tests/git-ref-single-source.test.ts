/**
 * Git ref grammar check — single source.
 *
 * `assertValidGitRef` guards every ref that reaches a git argv (a leading `-` would be read as an
 * option). 0.5.1 had two identical copies (`packages/graph/src/timeline-types.ts` and
 * `packages/workspace/src/git/git-validation.ts`) with no test keeping them equal. The check is
 * pure (no I/O), so it lives once in Ring 0 (`@causoryn/domain`); the graph timeline and
 * `@causoryn/workspace/git` re-export that same function.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { assertValidGitRef as domainRef } from "@causoryn/domain";
import { assertValidGitRef as workspaceRef } from "@causoryn/workspace/git";

import { assertValidGitRef as timelineRef } from "../packages/graph/src/timeline-types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CANONICAL_SOURCE = "packages/domain/src/git-ref.ts";

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules" && entry.name !== "dist") out.push(...sourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("assertValidGitRef single source (@causoryn/domain)", () => {
  it("is one function object for the domain, the graph timeline and @causoryn/workspace/git", () => {
    expect(timelineRef).toBe(domainRef);
    expect(workspaceRef).toBe(domainRef);
  });

  it("is defined exactly once across packages/*/src and adapters/*/src", () => {
    const definitions: string[] = [];
    for (const top of ["packages", "adapters"]) {
      for (const pkg of readdirSync(path.join(REPO_ROOT, top), { withFileTypes: true })) {
        const src = path.join(REPO_ROOT, top, pkg.name, "src");
        if (!pkg.isDirectory()) continue;
        let files: string[] = [];
        try {
          files = sourceFiles(src);
        } catch {
          continue;
        }
        for (const file of files) {
          if (/\bfunction\s+assertValidGitRef\s*\(/.test(readFileSync(file, "utf8"))) {
            definitions.push(path.relative(REPO_ROOT, file).split(path.sep).join("/"));
          }
        }
      }
    }
    expect(definitions).toEqual([CANONICAL_SOURCE]);
  });

  it("still refuses option-like, empty, spaced and malformed refs and accepts normal ones", () => {
    for (const bad of ["--upload-pack=evil", "-c", "", "has space", "a//b", "a/", "a.lock", "x".repeat(201)]) {
      expect(() => domainRef(bad), JSON.stringify(bad)).toThrow(
        expect.objectContaining({ code: "compare/invalid-ref" }),
      );
    }
    for (const good of ["main", "v0.5.1", "feature/x", "HEAD~2", "HEAD^", "origin/main^2"]) {
      expect(domainRef(good)).toBe(good);
    }
  });
});
