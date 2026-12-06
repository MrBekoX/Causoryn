import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { afterEach, describe, expect, it } from "vitest";

import { readContractFileOutcome, readContractFiles } from "../src/index.js";

/**
 * readContractFileOutcome: the one-file reader behind the contracts check of verify_change.
 * It shares its whole body with readContractFiles (same policy check, same descriptor-bound read) and
 * differs only in what it does with a refusal: a refused or absent file is an outcome, not a throw, and a
 * deleted spec ("missing") is told apart from a refused one ("unavailable").
 */

const cleanups: string[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeDir(label: string): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), `causoryn-contract-outcome-${label}-`)));
  cleanups.push(dir);
  return dir;
}

const SPEC = "openapi: 3.1.0\ninfo:\n  title: inside\n  version: 1.0.0\npaths: {}\n";

function makeWorkspace(label: string, maxFileBytes?: number): { root: string; policy: WorkspaceAccessPolicy } {
  const root = makeDir(label);
  mkdirSync(path.join(root, "specs"));
  writeFileSync(path.join(root, "specs", "openapi.yaml"), SPEC, "utf8");
  const policy = WorkspaceAccessPolicy.create(
    maxFileBytes === undefined ? { allowRoots: [root] } : { allowRoots: [root], maxFileBytes },
  );
  return { root, policy };
}

describe("readContractFileOutcome", () => {
  it("returns the exact text of an allowed spec", async () => {
    const { root, policy } = makeWorkspace("ok");
    await expect(readContractFileOutcome(root, policy, "specs/openapi.yaml")).resolves.toEqual({
      status: "ok",
      file: { relativePath: "specs/openapi.yaml", text: SPEC },
    });
  });

  it("keeps CRLF line endings as they are on disk (no normalisation)", async () => {
    const { root, policy } = makeWorkspace("crlf");
    const crlf = SPEC.replaceAll("\n", "\r\n");
    writeFileSync(path.join(root, "specs", "openapi.yaml"), crlf, "utf8");
    const outcome = await readContractFileOutcome(root, policy, "specs/openapi.yaml");
    expect(outcome).toEqual({ status: "ok", file: { relativePath: "specs/openapi.yaml", text: crlf } });
  });

  it("a deleted spec is missing, not a refusal", async () => {
    const { root, policy } = makeWorkspace("missing");
    await expect(readContractFileOutcome(root, policy, "specs/removed.yaml")).resolves.toEqual({
      status: "missing",
    });
  });

  it("a file over maxFileBytes is unavailable (too-large)", async () => {
    // SPEC is exactly 64 bytes, so a 32 byte limit is a real overflow (not an edge-equal case).
    const { root, policy } = makeWorkspace("big", 32);
    await expect(readContractFileOutcome(root, policy, "specs/openapi.yaml")).resolves.toEqual({
      status: "unavailable",
      reason: "too-large",
    });
  });

  it("a path that leaves the root is unavailable (denied) and nothing is thrown", async () => {
    const { root, policy } = makeWorkspace("escape");
    await expect(readContractFileOutcome(root, policy, "../outside.yaml")).resolves.toEqual({
      status: "unavailable",
      reason: "denied",
    });
  });

  it("a path the policy ignores (the .git directory) is unavailable (denied)", async () => {
    const { root, policy } = makeWorkspace("ignored");
    mkdirSync(path.join(root, ".git"));
    writeFileSync(path.join(root, ".git", "spec.yaml"), SPEC, "utf8");
    await expect(readContractFileOutcome(root, policy, ".git/spec.yaml")).resolves.toEqual({
      status: "unavailable",
      reason: "denied",
    });
  });

  it("a directory candidate is unavailable (denied)", async () => {
    const { root, policy } = makeWorkspace("dir");
    await expect(readContractFileOutcome(root, policy, "specs")).resolves.toMatchObject({
      status: "unavailable",
    });
  });

  it("a symlink or junction that points outside the root is unavailable, never read", async () => {
    const { root, policy } = makeWorkspace("link");
    const outside = makeDir("link-outside");
    writeFileSync(path.join(outside, "openapi.yaml"), SPEC.replace("inside", "outside"), "utf8");
    symlinkSync(outside, path.join(root, "linked"), "junction");
    const outcome = await readContractFileOutcome(root, policy, "linked/openapi.yaml");
    expect(outcome.status).toBe("unavailable");
    expect(JSON.stringify(outcome)).not.toContain("outside");
  });

  it("readContractFiles keeps throwing contracts/file-not-authorized for the same refusals", async () => {
    const { root, policy } = makeWorkspace("compat");
    await expect(readContractFiles(root, policy, ["specs/removed.yaml"])).rejects.toMatchObject({
      code: "contracts/file-not-authorized",
    });
    await expect(readContractFiles(root, policy, ["../outside.yaml"])).rejects.toMatchObject({
      code: "contracts/file-not-authorized",
    });
  });
});
