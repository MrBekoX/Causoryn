import { realpathSync, rmSync } from "node:fs";

import { afterAll, describe, expect, it } from "vitest";

import type { GitTreeEntry } from "@causoryn/domain/ports";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { enforceStrictCoverage } from "../src/check/check-stages.js";
import {
  changedNotAnalysedNotification,
  classifyTrackedFiles,
  collisionNotification,
  scopeToCommitted,
  strictBlockers,
  trackedFilesNotification,
  type TrackedFilesSummary,
  type UnreadReason,
} from "../src/check/tracked-files.js";
import { CLEAN_FILES, commitAll, createWorkspace, writeFiles } from "./helpers/check-cli-fixture.js";

/**
 * Fix round 3: the comparison of the tracked files with the `--base` tree (SR-1: a change cannot
 * hide a file behind an ignore rule) and the grouping of tracked paths that collide once case and
 * Unicode form are folded (SR-2: only one of them can be on disk, so the others are not analysed).
 */

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function blob(file: string, sha = SHA_A, mode = "100644"): GitTreeEntry {
  return { mode, type: "blob", sha, path: file };
}

/** A tree entry without a blob id (a working-tree listing has none). */
function unknownBlob(file: string): GitTreeEntry {
  return { mode: "100644", type: "blob", path: file };
}

const ignoredEverywhere = (): UnreadReason => "ignored";

describe("classifyTrackedFiles against the --base tree (SR-1)", () => {
  function classify(
    head: readonly GitTreeEntry[],
    base: readonly GitTreeEntry[] | undefined,
    decide: (file: string) => UnreadReason = ignoredEverywhere,
  ) {
    return classifyTrackedFiles({ entries: head, analysed: new Set<string>(), decide, ...(base === undefined ? {} : { base }) });
  }

  it("counts an ignored file whose path is absent from the base tree as changed (a new file or a move)", () => {
    const summary = classify([blob("vendor/evil.ts")], [blob("src/lib/helper.ts")]);
    expect(summary.ignored).toBe(1);
    expect(summary.changedIgnored).toBe(1);
    expect(strictBlockers(summary)).toBe(1);
  });

  it("counts an ignored file whose blob id differs from the base tree as changed", () => {
    const summary = classify([blob("vendor/evil.ts", SHA_B)], [blob("vendor/evil.ts", SHA_A)]);
    expect(summary.changedIgnored).toBe(1);
    expect(strictBlockers(summary)).toBe(1);
  });

  it("does not count an ignored file that has the same path and blob id at the base", () => {
    const summary = classify([blob("vendor/evil.ts")], [blob("vendor/evil.ts"), blob("src/other.ts", SHA_B)]);
    expect(summary).toMatchObject({ ignored: 1, changedIgnored: 0, total: 1 });
    expect(strictBlockers(summary)).toBe(0);
  });

  it("counts a changed file mode (for example a file that became a link) as changed", () => {
    expect(classify([blob("vendor/a.ts", SHA_A, "120000")], [blob("vendor/a.ts", SHA_A, "100644")]).changedIgnored).toBe(1);
    expect(classify([blob("vendor/a.ts", SHA_A, "100755")], [blob("vendor/a.ts", SHA_A, "100644")]).changedIgnored).toBe(1);
  });

  it("fails closed when a blob id is unknown on either side", () => {
    expect(classify([unknownBlob("vendor/a.ts")], [blob("vendor/a.ts", SHA_A)]).changedIgnored).toBe(1);
    expect(classify([blob("vendor/a.ts", SHA_A)], [unknownBlob("vendor/a.ts")]).changedIgnored).toBe(1);
  });

  it("does not look at the base tree when there is none (without --base changed and unchanged cannot be told apart)", () => {
    const summary = classify([blob("vendor/evil.ts")], undefined);
    expect(summary).toMatchObject({ ignored: 1, changedIgnored: 0 });
    expect(strictBlockers(summary)).toBe(0);
  });

  it("does not count a changed file twice when its own reason already blocks", () => {
    const summary = classify([blob("src/big.ts", SHA_B), blob("src/gone.ts", SHA_B)], [], (file) =>
      file === "src/big.ts" ? "too-large" : "other",
    );
    expect(summary).toMatchObject({ tooLarge: 1, other: 1, changedIgnored: 0 });
    expect(strictBlockers(summary)).toBe(2);
  });

  it("is independent of the order of either tree", () => {
    const head = [blob("vendor/b.ts", SHA_B), blob("vendor/a.ts", SHA_A), blob("vendor/c.ts", SHA_A)];
    const base = [blob("vendor/c.ts", SHA_A), blob("vendor/a.ts", SHA_B)];
    const forward = classify(head, base);
    const backward = classify([...head].reverse(), [...base].reverse());
    expect(forward).toEqual(backward);
    expect(forward.changedIgnored).toBe(2);
  });

  it("only compares source files that were not analysed", () => {
    const summary = classifyTrackedFiles({
      entries: [blob("src/new.ts"), blob("docs/new.txt")],
      analysed: new Set(["src/new.ts"]),
      decide: ignoredEverywhere,
      base: [],
    });
    expect(summary.total).toBe(0);
    expect(summary.changedIgnored).toBe(0);
  });
});

describe("classifyTrackedFiles with tracked paths that collide (SR-2)", () => {
  const never = (): UnreadReason => {
    throw new Error("a colliding entry must not get its own decision");
  };

  it("counts every entry beyond the first of a case-only pair as other when case is folded", () => {
    const summary = classifyTrackedFiles({
      entries: [blob("src/Foo.ts"), blob("src/foo.ts", SHA_B)],
      analysed: new Set(["src/foo.ts"]),
      decide: never,
      foldCase: true,
    });
    expect(summary).toEqual({ tooLarge: 0, ignored: 0, linkOrSpecial: 0, other: 1, collided: 1, changedIgnored: 0, total: 1 });
    expect(strictBlockers(summary)).toBe(1);
  });

  it("does not group names that differ only in case when case is not folded", () => {
    const summary = classifyTrackedFiles({
      entries: [blob("src/Foo.ts"), blob("src/foo.ts", SHA_B)],
      analysed: new Set(["src/Foo.ts", "src/foo.ts"]),
      decide: never,
      foldCase: false,
    });
    expect(summary).toMatchObject({ collided: 0, other: 0, total: 0 });
  });

  it.each([true, false])("groups an NFC and an NFD spelling of one name (foldCase %s)", (foldCase) => {
    const composed = "src/café.ts";
    const decomposed = "src/café.ts";
    const summary = classifyTrackedFiles({
      entries: [blob(composed), blob(decomposed, SHA_B)],
      analysed: new Set([composed]),
      decide: never,
      foldCase,
    });
    expect(summary).toMatchObject({ collided: 1, other: 1, total: 1 });
    expect(strictBlockers(summary)).toBe(1);
  });

  it("counts all entries beyond the first of a larger group", () => {
    const summary = classifyTrackedFiles({
      entries: [blob("a/X.ts"), blob("a/x.ts", SHA_B), blob("a/x.TS", SHA_B), blob("a/other.ts")],
      analysed: new Set(["a/x.ts", "a/other.ts"]),
      decide: never,
      foldCase: true,
    });
    expect(summary).toMatchObject({ collided: 2, other: 2, total: 2 });
  });

  it("keeps the first entry by raw path bytes, whatever the order of the input", () => {
    const decided: string[] = [];
    const decide = (file: string): UnreadReason => {
      decided.push(file);
      return "ignored";
    };
    const entries = [blob("vendor/Foo.ts"), blob("vendor/foo.ts", SHA_B), blob("vendor/FOO.ts", SHA_B)];
    const forward = classifyTrackedFiles({ entries, analysed: new Set<string>(), decide, foldCase: true });
    const backward = classifyTrackedFiles({ entries: [...entries].reverse(), analysed: new Set<string>(), decide, foldCase: true });
    // "FOO.ts" < "Foo.ts" < "foo.ts" by bytes: the first of the group is the only one decided on its own.
    expect(decided).toEqual(["vendor/FOO.ts", "vendor/FOO.ts"]);
    expect(forward).toEqual(backward);
    expect(forward).toMatchObject({ ignored: 1, other: 2, collided: 2, total: 3 });
  });

  it("ignores entries that are not language sources and submodules", () => {
    const summary = classifyTrackedFiles({
      entries: [
        blob("docs/NOTES.txt"),
        blob("docs/notes.txt", SHA_B),
        { mode: "160000", type: "commit", sha: SHA_A, path: "libs/Sub" },
        { mode: "160000", type: "commit", sha: SHA_B, path: "libs/sub" },
      ],
      analysed: new Set<string>(),
      decide: never,
      foldCase: true,
    });
    expect(summary).toMatchObject({ collided: 0, total: 0 });
  });

  it("does not count a collision when the platform default does not fold and the names differ in case only", () => {
    const folds = process.platform === "win32" || process.platform === "darwin";
    const summary = classifyTrackedFiles({
      entries: [blob("src/Foo.ts"), blob("src/foo.ts", SHA_B)],
      analysed: new Set(["src/Foo.ts", "src/foo.ts"]),
      decide: never,
    });
    expect(summary.collided).toBe(folds ? 1 : 0);
  });
});

describe("the fixed notes and the strict gate for the new classes", () => {
  const none: TrackedFilesSummary = {
    tooLarge: 0,
    ignored: 0,
    linkOrSpecial: 0,
    other: 0,
    collided: 0,
    changedIgnored: 0,
    total: 0,
  };

  it("builds a fixed-template warning with the count of changed files an ignore rule covers, and none for zero", () => {
    expect(changedNotAnalysedNotification(0)).toBeUndefined();
    expect(changedNotAnalysedNotification(3)).toEqual({
      code: "tracked-files-changed-not-analysed",
      level: "warning",
      message:
        "3 tracked source file(s) that are new or changed since --base were not analysed because an ignore rule covers them; a change can hide code this way.",
    });
  });

  it("builds a fixed-template warning for colliding tracked paths, and none for zero", () => {
    expect(collisionNotification(0)).toBeUndefined();
    expect(collisionNotification(2)).toEqual({
      code: "tracked-paths-collide",
      level: "warning",
      message:
        "2 tracked source file(s) share a path with another tracked file once case and Unicode form are folded, so only one of each group can be analysed; the others are counted as not analysed.",
    });
  });

  it("keeps the existing summary warning text and counts the new classes inside its classes", () => {
    const note = trackedFilesNotification({ ...none, ignored: 2, other: 3, collided: 1, changedIgnored: 1, total: 5 });
    expect(note?.message).toBe(
      "5 tracked source file(s) were not analysed (too large: 0, ignored: 2, link or special: 0, other: 3); findings in them are not reported.",
    );
  });

  it("includes the changed ignored files in the strict blockers and names them", () => {
    expect(strictBlockers({ ...none, ignored: 4, changedIgnored: 2, total: 4 })).toBe(2);
    expect(() => enforceStrictCoverage(true, { ...none, ignored: 4, changedIgnored: 2, total: 4 })).toThrow(/changed since --base: 2/);
    expect(() => enforceStrictCoverage(false, { ...none, ignored: 4, changedIgnored: 2, total: 4 })).not.toThrow();
    expect(() => enforceStrictCoverage(true, { ...none, ignored: 4, total: 4 })).not.toThrow();
  });
});

describe("scopeToCommitted with a --base tree (a real git repository)", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function repository() {
    const root = realpathSync(createWorkspace({ ...CLEAN_FILES, "vendor/kept.ts": "export const kept = 1;\n" }));
    roots.push(root);
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root] });
    return { root, policy };
  }

  it("counts only the ignored files that changed since the base, and names them", async () => {
    const { root, policy } = repository();
    writeFiles(root, { "vendor/new.ts": "export const added = 1;\n" });
    commitAll(root, "add an ignored file");
    const scope = await scopeToCommitted({ canonicalRoot: root, policy, walked: [], baseRef: "HEAD~1" });
    expect(scope.summary).toMatchObject({ ignored: 2, changedIgnored: 1 });
    expect(scope.notifications.map((note) => note.code)).toContain("tracked-files-changed-not-analysed");
  });

  it("does not look for changes when there is no --base", async () => {
    const { root, policy } = repository();
    writeFiles(root, { "vendor/new.ts": "export const added = 1;\n" });
    commitAll(root, "add an ignored file");
    const scope = await scopeToCommitted({ canonicalRoot: root, policy, walked: [] });
    expect(scope.summary).toMatchObject({ ignored: 2, changedIgnored: 0 });
    expect(scope.notifications.map((note) => note.code)).not.toContain("tracked-files-changed-not-analysed");
  });

  it("is not comparable when the --base tree cannot be listed (strict exits 2)", async () => {
    const { root, policy } = repository();
    const scope = await scopeToCommitted({ canonicalRoot: root, policy, walked: [], baseRef: "no-such-ref" });
    expect(scope.summary).toBeUndefined();
    expect(scope.notifications.map((note) => note.code)).toEqual(["tracked-files-not-compared"]);
    expect(() => enforceStrictCoverage(true, scope.summary)).toThrow(/could not be compared/);
  });
});
