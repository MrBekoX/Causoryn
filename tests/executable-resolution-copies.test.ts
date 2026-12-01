/**
 * Single-source verification for absolute-executable resolution (ADR-014 Wave 1).
 *
 * The canonical implementation lives in `@causoryn/workspace/exec`
 * (`packages/workspace/src/exec/executable-resolution.ts`), re-exported by
 * `@causoryn/sidecar-ipc`. The three legacy self-contained duplicate files must
 * no longer exist on disk.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as sidecarIpc from "@causoryn/sidecar-ipc";
import * as workspaceExec from "@causoryn/workspace/exec";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CANONICAL_SOURCE = "packages/workspace/src/exec/executable-resolution.ts";
const REMOVED_DUPLICATES = [
  "packages/sidecar-ipc/src/executable.ts",
  "packages/graph/src/executable-resolution.ts",
  "packages/causoryn/src/executable-resolution.ts",
] as const;

describe("executable resolver single source (@causoryn/workspace/exec)", () => {
  it("keeps the canonical module in @causoryn/workspace/exec and removes all legacy duplicate files", () => {
    expect(existsSync(path.join(REPO_ROOT, CANONICAL_SOURCE))).toBe(true);
    for (const removed of REMOVED_DUPLICATES) {
      expect(existsSync(path.join(REPO_ROOT, removed)), `${removed} must be deleted`).toBe(false);
    }
    expect(sidecarIpc.resolveExecutable).toBe(workspaceExec.resolveExecutable);
    expect(sidecarIpc.withoutCwdExecutableSearch).toBe(workspaceExec.withoutCwdExecutableSearch);
  });

  for (const [label, impl] of [
    ["@causoryn/workspace/exec", workspaceExec],
    ["@causoryn/sidecar-ipc re-export", sidecarIpc],
  ] as const) {
    it(`withoutCwdExecutableSearch (${label}) sets NoDefaultCurrentDirectoryInExePath=1 on win32 only and never mutates its input`, () => {
      const input = { PATH: "C:\\tools", nodefaultcurrentdirectoryinexepath: "0" };
      const win = impl.withoutCwdExecutableSearch(input, "win32");
      expect(win).toEqual({ PATH: "C:\\tools", NoDefaultCurrentDirectoryInExePath: "1" });
      expect(input).toEqual({ PATH: "C:\\tools", nodefaultcurrentdirectoryinexepath: "0" });
      const posix = impl.withoutCwdExecutableSearch({ PATH: "/usr/bin" }, "linux");
      expect(posix).toEqual({ PATH: "/usr/bin" });
    });
  }
});
