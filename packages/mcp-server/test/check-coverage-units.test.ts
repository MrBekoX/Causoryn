import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

import type { GitTreeEntry } from "@causoryn/domain/ports";
import { isLanguageSource } from "@causoryn/indexing";
import { WorkspaceAccessPolicy } from "@causoryn/workspace";

import { enforceStrictCoverage, logIndexWarnings } from "../src/check/check-stages.js";
import type { CheckFinding, FindingLevel } from "../src/check/check-types.js";
import { addTotals, capFindings, countFindings, truncatedNote } from "../src/check/findings-cap.js";
import {
  classifyTrackedFiles,
  decideUnread,
  restrictToTracked,
  strictBlockers,
  trackedFilesNotification,
  untrackedNotification,
} from "../src/check/tracked-files.js";

/**
 * Pure helpers behind the coverage-honesty fixes of fix round 1: the ordered cap that
 * never loses the severest findings (C1), the tracked-versus-analysed comparison (SEC-2)
 * and the sanitised index warning lines on stderr.
 */

function finding(level: FindingLevel, name: string, suppressed = false): CheckFinding {
  return {
    ruleId: `causoryn/insights/${name}`,
    ruleDescription: "A rule.",
    level,
    message: `A ${level} finding ${name}.`,
    location: { path: `src/${name}.ts`, startLine: 1 },
    subject: name,
    suppressed,
  };
}

describe("capFindings", () => {
  const input = [
    finding("note", "a-note"),
    finding("warning", "b-warning"),
    finding("error", "c-error-suppressed", true),
    finding("error", "d-error"),
    finding("warning", "e-warning"),
  ];

  it("keeps unsuppressed findings before suppressed ones and higher levels first", () => {
    const { kept, omitted } = capFindings(input, 3);
    expect(kept.map((entry) => entry.subject)).toEqual(["d-error", "b-warning", "e-warning"]);
    expect(omitted).toEqual({ errors: 0, warnings: 0, notes: 1, suppressed: 1 });
  });

  it("is independent of the input order", () => {
    const forward = capFindings(input, 2).kept.map((entry) => entry.subject);
    const backward = capFindings([...input].reverse(), 2).kept.map((entry) => entry.subject);
    expect(backward).toEqual(forward);
  });

  it("keeps everything and omits nothing below the cap", () => {
    const { kept, omitted } = capFindings(input, 10);
    expect(kept).toHaveLength(5);
    expect(omitted).toEqual({ errors: 0, warnings: 0, notes: 0, suppressed: 0 });
  });

  it("counts per level and adds totals", () => {
    expect(countFindings(input)).toEqual({ errors: 1, warnings: 2, notes: 1, suppressed: 1 });
    expect(addTotals({ errors: 1, warnings: 2, notes: 3, suppressed: 4 }, { errors: 1, warnings: 1, notes: 1, suppressed: 1 })).toEqual({
      errors: 2,
      warnings: 3,
      notes: 4,
      suppressed: 5,
    });
  });
});

describe("truncatedNote", () => {
  it("states how many findings were dropped per level, from a fixed template", () => {
    const note = truncatedNote("architecture-findings-truncated", "architecture", { errors: 0, warnings: 50, notes: 1, suppressed: 2 });
    expect(note.code).toBe("architecture-findings-truncated");
    expect(note.level).toBe("note");
    expect(note.message).toBe(
      "The architecture findings were truncated: 53 not written (errors: 0, warnings: 50, notes: 1, suppressed: 2). The summary and the exit code count them.",
    );
  });
});

function blob(path: string, mode = "100644"): GitTreeEntry {
  return { mode, type: "blob", sha: "0".repeat(40), path };
}

describe("classifyTrackedFiles", () => {
  const entries: readonly GitTreeEntry[] = [
    blob("src/a.ts"),
    blob("vendor/x.ts"),
    blob("src/big.ts"),
    blob("src/unread.py"),
    blob("src/link.ts", "120000"),
    { mode: "160000", type: "commit", sha: "1".repeat(40), path: "libs/sub" },
    blob("docs/readme.md"),
    blob("src/UPPER.TS"),
  ];

  it("counts only tracked source files that were not read, by reason (a submodule is not a file of the tree)", () => {
    const summary = classifyTrackedFiles({
      entries,
      analysed: new Set(["src/a.ts", "src/UPPER.TS"]),
      decide: (path) => (path === "vendor/x.ts" ? "ignored" : path === "src/big.ts" ? "too-large" : undefined),
    });
    expect(summary).toEqual({ tooLarge: 1, ignored: 1, linkOrSpecial: 1, other: 1, collided: 0, changedIgnored: 0, total: 4 });
  });

  it("reports nothing when every tracked source file was read", () => {
    const summary = classifyTrackedFiles({
      entries: [blob("src/a.ts"), blob("docs/readme.md")],
      analysed: new Set(["src/a.ts"]),
      decide: () => undefined,
    });
    expect(summary.total).toBe(0);
    expect(trackedFilesNotification(summary)).toBeUndefined();
  });

  it("builds a fixed-template warning with the reason classes", () => {
    const note = trackedFilesNotification({ tooLarge: 1, ignored: 2, linkOrSpecial: 0, other: 3, collided: 0, changedIgnored: 0, total: 6 });
    expect(note).toEqual({
      code: "tracked-files-not-analysed",
      level: "warning",
      message:
        "6 tracked source file(s) were not analysed (too large: 1, ignored: 2, link or special: 0, other: 3); findings in them are not reported.",
    });
  });

  it("gives every unread tracked source file its own decision (no limit, so nothing beyond it is lumped into other)", () => {
    const many = Array.from({ length: 2600 }, (_, index) => blob(`src/gen/f${String(index)}.ts`));
    const summary = classifyTrackedFiles({ entries: many, analysed: new Set<string>(), decide: () => "too-large" });
    expect(summary).toEqual({ tooLarge: 2600, ignored: 0, linkOrSpecial: 0, other: 0, collided: 0, changedIgnored: 0, total: 2600 });
  });

  it("counts a tracked symlink as ignored when its directory is ignored, and as link or special otherwise", () => {
    const summary = classifyTrackedFiles({
      entries: [blob("vendor/l.ts", "120000"), blob("src/l.ts", "120000")],
      analysed: new Set<string>(),
      decide: (path) => (path.startsWith("vendor/") ? "ignored" : undefined),
    });
    expect(summary).toEqual({ tooLarge: 0, ignored: 1, linkOrSpecial: 1, other: 0, collided: 0, changedIgnored: 0, total: 2 });
  });

  it("decides a Kotlin script by its path: a Gradle build script is not source, any other .kts is", () => {
    const summary = classifyTrackedFiles({
      entries: [
        blob("tools/deploy.kts"),
        blob("build.gradle.kts"),
        blob("modules/app/build.gradle.kts"),
        blob("settings.gradle.kts"),
        blob("src/Main.kt"),
      ],
      analysed: new Set<string>(),
      decide: () => "other",
    });
    expect(summary.total).toBe(2);
    expect(summary.other).toBe(2);
  });

  it("counts an untracked Kotlin script but not an untracked Gradle build script", () => {
    const walked = [
      { relativePath: "tools/deploy.kts" },
      { relativePath: "build.gradle.kts" },
      { relativePath: "app/Main.java" },
      { relativePath: "notes.md" },
    ];
    expect(restrictToTracked(walked, []).untracked).toBe(2);
  });

  it("uses the indexing planner's language list (no copy that can drift)", () => {
    const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".cs", ".py", ".go", ".rs", ".md", ".json", ".java", ".kt", ".c", ".rb", ".php"];
    for (const extension of extensions) {
      const summary = classifyTrackedFiles({
        entries: [blob(`src/unread${extension}`)],
        analysed: new Set<string>(),
        decide: () => "other",
      });
      expect(summary.total, extension).toBe(isLanguageSource(extension) ? 1 : 0);
    }
  });
});

describe("enforceStrictCoverage (the strict gate on coverage)", () => {
  const none = { tooLarge: 0, ignored: 0, linkOrSpecial: 0, other: 0, collided: 0, changedIgnored: 0, total: 0 };

  it("does nothing outside strict mode", () => {
    expect(() => enforceStrictCoverage(false, undefined)).not.toThrow();
    expect(() => enforceStrictCoverage(false, { ...none, tooLarge: 2, total: 2 })).not.toThrow();
  });

  it("fails when the tracked files could not be compared (a sub-directory workspace, no readable HEAD)", () => {
    expect(() => enforceStrictCoverage(true, undefined)).toThrow(/could not be compared/);
  });

  it("fails for too large, link or special and other files, and names the counts", () => {
    expect(() => enforceStrictCoverage(true, { ...none, tooLarge: 1, total: 1 })).toThrow(/too large: 1/);
    expect(() => enforceStrictCoverage(true, { ...none, linkOrSpecial: 1, total: 1 })).toThrow(/link or special: 1/);
    expect(() => enforceStrictCoverage(true, { ...none, other: 4, total: 4 })).toThrow(/other: 4/);
  });

  it("accepts files that only the operator's ignore list left out", () => {
    expect(() => enforceStrictCoverage(true, { ...none, ignored: 9, total: 9 })).not.toThrow();
    expect(() => enforceStrictCoverage(true, none)).not.toThrow();
  });
});

describe("strictBlockers", () => {
  it("counts every reason a change can use to hide a file, and not the operator's ignore list", () => {
    expect(strictBlockers({ tooLarge: 1, ignored: 5, linkOrSpecial: 2, other: 3, collided: 0, changedIgnored: 0, total: 11 })).toBe(6);
    expect(strictBlockers({ tooLarge: 0, ignored: 5, linkOrSpecial: 0, other: 0, collided: 0, changedIgnored: 0, total: 5 })).toBe(0);
  });
});

describe("restrictToTracked (the analysed set is the committed set)", () => {
  const walked = ["src/a.ts", "src/new.ts", "README.md", "notes.txt", "src/Mixed.TS", "pkg/package.json"].map((relativePath) => ({
    relativePath,
  }));
  const tree: readonly GitTreeEntry[] = [
    blob("src/a.ts"),
    blob("README.md"),
    blob("src/Mixed.TS"),
    blob("pkg/package.json"),
    blob("src/deleted.ts"),
  ];

  it("keeps the files tracked at HEAD and counts the untracked source files it dropped", () => {
    const scope = restrictToTracked(walked, tree);
    expect(scope.analysed.map((entry) => entry.relativePath)).toEqual([
      "src/a.ts",
      "README.md",
      "src/Mixed.TS",
      "pkg/package.json",
    ]);
    // Only language sources count: src/new.ts yes, notes.txt no.
    expect(scope.untracked).toBe(1);
  });

  it("matches NFC-normalised paths", () => {
    const decomposed = "src/café.ts";
    const composed = "src/café.ts";
    const scope = restrictToTracked([{ relativePath: composed }], [blob(decomposed)]);
    expect(scope.analysed).toHaveLength(1);
    expect(scope.untracked).toBe(0);
  });

  it("does not treat a submodule entry as a tracked file", () => {
    const scope = restrictToTracked([{ relativePath: "libs/sub" }], [{ mode: "160000", type: "commit", sha: "1".repeat(40), path: "libs/sub" }]);
    expect(scope.analysed).toEqual([]);
  });
});

describe("untrackedNotification", () => {
  it("is a fixed-template note with the count, and absent for zero", () => {
    expect(untrackedNotification(0)).toBeUndefined();
    expect(untrackedNotification(3)).toEqual({
      code: "untracked-files-not-analysed",
      level: "note",
      message:
        "3 untracked source file(s) were not analysed: only the files tracked at HEAD are read. Commit them to include them.",
    });
  });
});

describe("decideUnread (why a tracked source file was not read)", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function fixture(config: { readonly maxFileBytes?: number } = {}) {
    const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "causoryn-decide-")));
    roots.push(root);
    mkdirSync(path.join(root, "vendor"), { recursive: true });
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "vendor", "lib.ts"), "export const v = 1;\n");
    writeFileSync(path.join(root, "src", "big.ts"), `export const big = "${"x".repeat(900)}";\n`);
    writeFileSync(path.join(root, "src", "ok.ts"), "export const ok = 1;\n");
    mkdirSync(path.join(root, "src", "dir.ts"));
    const policy = WorkspaceAccessPolicy.create({ allowRoots: [root], ...config });
    return { root, policy, decide: decideUnread(policy, root) };
  }

  it("names the operator's ignore list, the size limit, a missing file and a directory under a source name", () => {
    const { decide } = fixture({ maxFileBytes: 700 });
    expect(decide("vendor/lib.ts", "100644")).toBe("ignored");
    expect(decide("src/big.ts", "100644")).toBe("too-large");
    expect(decide("src/gone.ts", "100644")).toBe("other");
    expect(decide("src/dir.ts", "100644")).toBe("link-or-special");
    expect(decide("src/ok.ts", "100644")).toBe("other");
  });

  it("decides an ignored directory once instead of statting every file in it", () => {
    const { policy, decide } = fixture();
    const spy = vi.spyOn(policy, "checkFile");
    for (let index = 0; index < 60; index += 1) {
      expect(decide(`vendor/deep/d${String(index % 3)}/f${String(index)}.ts`, "100644")).toBe("ignored");
    }
    expect(spy).not.toHaveBeenCalled();
    // A sibling directory is not caught by the cache.
    expect(decide("src/ok.ts", "100644")).toBe("other");
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("names a link, and keeps an ignored directory ignored even for a link", (context) => {
    const { root, decide } = fixture();
    try {
      symlinkSync(path.join(root, "src", "ok.ts"), path.join(root, "src", "link.ts"), "file");
      symlinkSync(path.join(root, "src", "ok.ts"), path.join(root, "vendor", "link.ts"), "file");
    } catch {
      context.skip(); // links are not available here (Windows without the privilege)
      return;
    }
    expect(decide("src/link.ts", "100644")).toBe("link-or-special");
    expect(decide("vendor/link.ts", "100644")).toBe("ignored");
  });
});

describe("logIndexWarnings", () => {
  it("prints sanitised warning texts and a count of the rest", () => {
    const lines: string[] = [];
    const warnings = ["plain warning", "bad \u001b[31mred\u001b[0m\u0007 text", ...Array.from({ length: 40 }, (_, index) => `w${String(index)}`)];
    logIndexWarnings(warnings, (message) => lines.push(message));
    expect(lines[0]).toBe("[causoryn] index warning: plain warning");
    expect(lines[1]).toBe("[causoryn] index warning: bad red text");
    expect(lines.join("\n")).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(lines).toHaveLength(21);
    expect(lines[20]).toBe("[causoryn] 22 more index warning(s) were not printed.");
  });

  it("prints nothing for an empty list", () => {
    const lines: string[] = [];
    logIndexWarnings([], (message) => lines.push(message));
    expect(lines).toEqual([]);
  });
});
