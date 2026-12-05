import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GraphRepositoryError, type GitReader } from "@causoryn/domain/ports";
import { createGitReader } from "@causoryn/workspace/git";

import {
  CODEOWNERS_LOCATIONS,
  OWNERSHIP_CEILINGS,
  OWNERSHIP_DEFAULTS,
  computeCodeownersOwnership,
  readCodeownersOwnership,
} from "../src/insights-ownership.js";
import { ALICE, createFixtureRepo, type FixtureRepo } from "./insights-git-fixture.js";

const TEAM_FILE = [
  "# default owners",
  "* @org/everyone",
  "/src/ @org/dev",
  "*.test.ts @org/qa @org/dev",
  "/docs/ @org/docs",
  "/docs/internal/",
  "/tools/",
  "",
].join("\n");

const FILES = [
  "src/a.ts",
  "src/b.test.ts",
  "docs/readme.md",
  "docs/internal/secret.md",
  "README.md",
  "tools/x.sh",
];

async function rejectionCode(action: () => unknown): Promise<string> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return (error as GraphRepositoryError).code;
  }
  throw new Error("expected a GraphRepositoryError");
}

describe("computeCodeownersOwnership", () => {
  it("assigns the last matching rule, lists owners and reports unowned files with a reason", () => {
    const report = computeCodeownersOwnership(TEAM_FILE, ".github/CODEOWNERS", FILES);
    expect(report.files.map((file) => [file.path, file.owners, file.rule?.line])).toEqual([
      ["README.md", ["@org/everyone"], 2],
      ["docs/internal/secret.md", [], 6],
      ["docs/readme.md", ["@org/docs"], 5],
      ["src/a.ts", ["@org/dev"], 3],
      ["src/b.test.ts", ["@org/qa", "@org/dev"], 4],
      ["tools/x.sh", [], 7],
    ]);
    expect(report.totals).toEqual({ files: 6, owned: 4, unowned: 2, notEvaluated: 0 });
    expect(report.unowned).toEqual({
      total: 2,
      byReason: { "explicitly-unowned": 2, "no-rule": 0 },
      files: [
        { path: "docs/internal/secret.md", reason: "explicitly-unowned" },
        { path: "tools/x.sh", reason: "explicitly-unowned" },
      ],
    });
    expect(report.owners).toEqual([
      { owner: "@org/dev", files: 2 },
      { owner: "@org/docs", files: 1 },
      { owner: "@org/everyone", files: 1 },
      { owner: "@org/qa", files: 1 },
    ]);
    expect(report.source).toMatchObject({ path: ".github/CODEOWNERS", rules: 6, skippedLines: 0 });
  });

  it("reports files that no rule matches as 'no-rule'", () => {
    const report = computeCodeownersOwnership("/src/ @org/dev\n", "CODEOWNERS", FILES);
    expect(report.unowned.byReason).toEqual({ "explicitly-unowned": 0, "no-rule": 4 });
    expect(report.unowned.files.map((file) => file.path)).toEqual([
      "README.md",
      "docs/internal/secret.md",
      "docs/readme.md",
      "tools/x.sh",
    ]);
    expect(report.unowned.files.every((file) => file.reason === "no-rule")).toBe(true);
    expect(report.totals).toMatchObject({ owned: 2, unowned: 4 });
  });

  it("rolls files up per directory at the requested depth", () => {
    const shallow = computeCodeownersOwnership(TEAM_FILE, "CODEOWNERS", FILES);
    expect(shallow.directories).toEqual([
      { directory: "docs", files: 2, owned: 1, unowned: 1 },
      { directory: "src", files: 2, owned: 2, unowned: 0 },
      { directory: ".", files: 1, owned: 1, unowned: 0 },
      { directory: "tools", files: 1, owned: 0, unowned: 1 },
    ]);
    const deep = computeCodeownersOwnership(TEAM_FILE, "CODEOWNERS", FILES, { directoryDepth: 2 });
    expect(deep.directories.map((entry) => entry.directory)).toEqual(["src", ".", "docs", "docs/internal", "tools"]);
    expect(deep.directories.find((entry) => entry.directory === "docs/internal")).toEqual({
      directory: "docs/internal",
      files: 1,
      owned: 0,
      unowned: 1,
    });
  });

  it("counts an owner once per file even when several rules or owners repeat it", () => {
    const report = computeCodeownersOwnership("* @a @a @b\n", "CODEOWNERS", ["x.ts", "y.ts"]);
    expect(report.owners).toEqual([
      { owner: "@a", files: 2 },
      { owner: "@b", files: 2 },
    ]);
    expect(report.files[0]?.owners).toEqual(["@a", "@b"]);
  });

  it("bounds every list and says which bound cut the result", () => {
    const paths = Array.from({ length: 30 }, (_, index) => `d${String(index % 10)}/f${String(index)}.ts`);
    const text = `${Array.from({ length: 12 }, (_, index) => `/d${String(index % 10)}/f${String(index)}.ts @o${String(index)}`).join("\n")}\n`;
    const report = computeCodeownersOwnership(text, "CODEOWNERS", paths, {
      maxFileEntries: 5,
      maxUnownedFiles: 4,
      maxOwners: 3,
      maxDirectories: 2,
    });
    expect(report.files).toHaveLength(5);
    expect(report.unowned.files).toHaveLength(4);
    expect(report.unowned.total).toBe(18);
    expect(report.owners).toHaveLength(3);
    expect(report.directories).toHaveLength(2);
    expect(report.limits.truncated).toBe(true);
    expect(report.limits.truncatedBy).toEqual(["maxDirectories", "maxFileEntries", "maxOwners", "maxUnownedFiles"]);
    expect(report.totals.files).toBe(30);
  });

  it("keeps only maxFiles paths and flags it", () => {
    const paths = Array.from({ length: 10 }, (_, index) => `f${String(index)}.ts`);
    const report = computeCodeownersOwnership("* @o\n", "CODEOWNERS", paths, { maxFiles: 4 });
    expect(report.totals.files).toBe(4);
    expect(report.limits.truncatedBy).toContain("maxFiles");
    expect(report.limits.skipped["filesBeyondMaxFiles"]).toBe(6);
  });

  it("stops at the matching step budget and leaves the rest as not evaluated, never as unowned", () => {
    const paths = Array.from({ length: 200 }, (_, index) => `dir${String(index)}/file.ts`);
    const text = Array.from({ length: 300 }, (_, index) => `/dir${String(index)}/ @o${String(index)}`).join("\n");
    const report = computeCodeownersOwnership(text, "CODEOWNERS", paths, { maxMatchSteps: 1000 });
    expect(report.limits.truncatedBy).toContain("maxMatchSteps");
    expect(report.totals.notEvaluated).toBeGreaterThan(0);
    expect(report.totals.owned + report.totals.unowned + report.totals.notEvaluated).toBe(200);
    expect(report.limits.skipped["filesNotEvaluated"]).toBe(report.totals.notEvaluated);
  });

  it("charges the tally of a rule's owners to the step budget", () => {
    // 300 owners stay under the 4096-character line limit.
    const owners = Array.from({ length: 300 }, (_, index) => `@owner${String(index)}`).join(" ");
    const paths = Array.from({ length: 2000 }, (_, index) => `f${String(index)}.ts`);
    const report = computeCodeownersOwnership(`* ${owners}\n`, "CODEOWNERS", paths, { maxMatchSteps: 5000 });
    expect(report.limits.truncatedBy).toContain("maxMatchSteps");
    expect(report.totals.notEvaluated).toBeGreaterThan(1000);
    expect(report.totals.owned + report.totals.notEvaluated).toBe(2000);
  });

  it("normalises caller paths, drops unusable and duplicate ones, and counts them", () => {
    const report = computeCodeownersOwnership("* @o\n", "CODEOWNERS", [
      "src\\a.ts",
      "./src/a.ts",
      "src/a.ts",
      "../escape.ts",
      "/abs.ts",
      "C:/win.ts",
      "bad\u0000name.ts",
    ]);
    expect(report.files.map((file) => file.path)).toEqual(["src/a.ts"]);
    expect(report.limits.skipped["invalidInputPaths"]).toBe(4);
    expect(report.limits.skipped["duplicatePaths"]).toBe(2);
  });

  it("reports skipped CODEOWNERS lines by reason, bounded, without echoing them", () => {
    const text = "* @fine\n!negated @a\n*.x bad owner token\n[Section] @b\n";
    const report = computeCodeownersOwnership(text, "CODEOWNERS", ["a.x"]);
    expect(report.source.skippedLines).toBe(3);
    expect(report.source.skippedByReason).toEqual({
      "negation-unsupported": 1,
      "invalid-owner": 1,
      "section-header-unsupported": 1,
    });
    expect(report.source.warnings.map((warning) => warning.line)).toEqual([2, 3, 4]);
    expect(report.limits.notes.join(" ")).toMatch(/GitLab section headers/);
    expect(JSON.stringify(report.source)).not.toContain("negated");
  });

  it("echoes owner tokens exactly as the file declares them and never invents identities", () => {
    const report = computeCodeownersOwnership("* docs@example.com @someone\n", "CODEOWNERS", ["a.md"]);
    expect(report.files[0]?.owners).toEqual(["docs@example.com", "@someone"]);
  });

  it("is deterministic and independent of the input order", () => {
    const forward = JSON.stringify(computeCodeownersOwnership(TEAM_FILE, "CODEOWNERS", FILES));
    const backward = JSON.stringify(computeCodeownersOwnership(TEAM_FILE, "CODEOWNERS", [...FILES].reverse()));
    expect(backward).toBe(forward);
  });

  it("rejects a hostile file and invalid options with precise codes", async () => {
    expect(await rejectionCode(() => computeCodeownersOwnership("* @a\u0000", "CODEOWNERS", FILES))).toBe(
      "insights/codeowners-rejected",
    );
    expect(await rejectionCode(() => computeCodeownersOwnership("* @a\n* @b\n", "CODEOWNERS", FILES, { maxRules: 1 }))).toBe(
      "insights/codeowners-rejected",
    );
    for (const options of [
      { directoryDepth: 0 },
      { directoryDepth: 5 },
      { maxUnownedFiles: 0 },
      { maxFileEntries: 5001 },
      { maxOwners: 0 },
      { maxDirectories: 1001 },
      { maxRules: 0 },
      { maxMatchSteps: 10 },
      { maxFiles: 0 },
      { surprise: 1 },
    ]) {
      expect(await rejectionCode(() => computeCodeownersOwnership(TEAM_FILE, "CODEOWNERS", FILES, options as never))).toBe(
        "insights/invalid-options",
      );
    }
  });
});

describe("readCodeownersOwnership over a real repository", () => {
  let repo: FixtureRepo;
  let firstCommit: string;
  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("CODEOWNERS", "* @root-team\n");
    await repo.write(".github/CODEOWNERS", "* @github-team\n/docs/ @docs-team\n");
    await repo.write("docs/CODEOWNERS", "* @docs-dir-team\n");
    await repo.write("docs/a.md", "a\n");
    await repo.write("src/b.ts", "b\n");
    firstCommit = await repo.commit("c1", "2024-05-01T10:00:00Z", ALICE);
  }, 60_000);
  afterAll(async () => {
    await repo.dispose();
  });

  it("uses the first CODEOWNERS location in GitHub's order and reports where it came from", async () => {
    expect(CODEOWNERS_LOCATIONS).toEqual([".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]);
    const report = await readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["docs/a.md", "src/b.ts"]);
    expect(report.source.path).toBe(".github/CODEOWNERS");
    expect(report.commit).toBe(firstCommit);
    expect(report.files.map((file) => [file.path, file.owners])).toEqual([
      ["docs/a.md", ["@docs-team"]],
      ["src/b.ts", ["@github-team"]],
    ]);
  }, 60_000);

  it("falls through the locations in order when earlier ones do not exist", async () => {
    await repo.remove(".github/CODEOWNERS");
    await repo.commit("c2", "2024-05-02T10:00:00Z", ALICE);
    const rootReport = await readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["src/b.ts"]);
    expect(rootReport.source.path).toBe("CODEOWNERS");
    expect(rootReport.files[0]?.owners).toEqual(["@root-team"]);
    await repo.remove("CODEOWNERS");
    await repo.commit("c3", "2024-05-03T10:00:00Z", ALICE);
    const docsReport = await readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["src/b.ts"]);
    expect(docsReport.source.path).toBe("docs/CODEOWNERS");
    expect(docsReport.files[0]?.owners).toEqual(["@docs-dir-team"]);
  }, 60_000);

  it("reads the ref it is given and the working tree only on request", async () => {
    await repo.write("docs/CODEOWNERS", "* @uncommitted-team\n");
    const committed = await readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["src/b.ts"]);
    expect(committed.files[0]?.owners).toEqual(["@docs-dir-team"]);
    const working = await readCodeownersOwnership(createGitReader(), repo.root, "working-tree", ["src/b.ts"]);
    expect(working.files[0]?.owners).toEqual(["@uncommitted-team"]);
    expect(working.commit).toBeNull();
    const old = await readCodeownersOwnership(createGitReader(), repo.root, firstCommit, ["src/b.ts"]);
    expect(old.source.path).toBe(".github/CODEOWNERS");
    expect(old.commit).toBe(firstCommit);
  }, 60_000);

  it("treats a repository without any CODEOWNERS file as having no owners and says so", async () => {
    await repo.remove("docs/CODEOWNERS");
    await repo.commit("c4", "2024-05-04T10:00:00Z", ALICE);
    const report = await readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["src/b.ts", "docs/a.md"]);
    expect(report.source).toMatchObject({ path: null, rules: 0 });
    expect(report.unowned.byReason).toEqual({ "explicitly-unowned": 0, "no-rule": 2 });
    expect(report.limits.notes.join(" ")).toMatch(/No CODEOWNERS file/);
  }, 60_000);

  it("rejects a CODEOWNERS file above 3 MiB or with a NUL byte instead of skipping to another location", async () => {
    await repo.write("CODEOWNERS", "* @root-team\n");
    await repo.write(".github/CODEOWNERS", `# ${"x".repeat(3 * 1024 * 1024)}\n`);
    await repo.commit("c5", "2024-05-05T10:00:00Z", ALICE);
    expect(
      await rejectionCode(() => readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["src/b.ts"])),
    ).toBe("insights/codeowners-rejected");
    await repo.write(".github/CODEOWNERS", "* @a\u0000\n");
    await repo.commit("c6", "2024-05-06T10:00:00Z", ALICE);
    expect(
      await rejectionCode(() => readCodeownersOwnership(createGitReader(), repo.root, "HEAD", ["src/b.ts"])),
    ).toBe("insights/codeowners-rejected");
  }, 60_000);

  it("rejects an unusable git reader and an unknown ref with precise codes", async () => {
    const incomplete = {} as unknown as GitReader;
    expect(await rejectionCode(() => readCodeownersOwnership(incomplete, repo.root, "HEAD", ["a.ts"]))).toBe(
      "insights/invalid-input",
    );
    expect(
      await rejectionCode(() => readCodeownersOwnership(createGitReader(), repo.root, "no-such-ref", ["a.ts"])),
    ).toMatch(/^compare\//);
  }, 60_000);

  it("needs a reader that can list trees to read a committed ref", async () => {
    const real = createGitReader();
    const withoutRun: GitReader = { readGitTree: real.readGitTree, readGitBlob: real.readGitBlob };
    expect(await rejectionCode(() => readCodeownersOwnership(withoutRun, repo.root, "HEAD", ["a.ts"]))).toBe(
      "insights/invalid-input",
    );
  }, 60_000);
});

describe("readCodeownersOwnership — only a file that is really missing falls through", () => {
  let repo: FixtureRepo;
  const real = createGitReader();

  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write(".github/CODEOWNERS", "* @github-team\n");
    await repo.write("CODEOWNERS", "* @low-precedence\n");
    await repo.write("src/b.ts", "b\n");
    await repo.commit("c1", "2024-06-01T10:00:00Z", ALICE);
  }, 60_000);
  afterAll(async () => {
    await repo.dispose();
  });

  /** A reader whose read of one location fails the way a killed or overloaded git does. */
  function failingFor(location: string, message: string): GitReader {
    return {
      ...real,
      readGitBlob: async (root, ref, blobPath, options) => {
        if (blobPath === location) throw new GraphRepositoryError("compare/blob-not-found", message);
        return real.readGitBlob(root, ref, blobPath, options);
      },
    };
  }

  it("does not replace an existing file whose read failed by a lower-precedence location", async () => {
    const timedOut = failingFor(".github/CODEOWNERS", "Blob could not be read: HEAD:.github/CODEOWNERS — git cat-file failed: Command failed");
    expect(await rejectionCode(() => readCodeownersOwnership(timedOut, repo.root, "HEAD", ["src/b.ts"]))).toBe(
      "compare/git-command-failed",
    );
    // The wording of git's own message is irrelevant: only the tree decides what is missing.
    const german = failingFor(".github/CODEOWNERS", "Blob konnte nicht gelesen werden: Pfad existiert nicht in 'HEAD'");
    expect(await rejectionCode(() => readCodeownersOwnership(german, repo.root, "HEAD", ["src/b.ts"]))).toBe(
      "compare/git-command-failed",
    );
  }, 60_000);

  it("falls through when a location is absent, a directory or inside a missing directory", async () => {
    const alone = await createFixtureRepo();
    try {
      await alone.write("CODEOWNERS/placeholder.txt", "a directory called CODEOWNERS\n");
      await alone.write("docs/CODEOWNERS", "* @docs-team\n");
      await alone.write("src/b.ts", "b\n");
      await alone.commit("c1", "2024-06-02T10:00:00Z", ALICE);
      const report = await readCodeownersOwnership(real, alone.root, "HEAD", ["src/b.ts"]);
      expect(report.source.path).toBe("docs/CODEOWNERS");
      expect(report.files[0]?.owners).toEqual(["@docs-team"]);
    } finally {
      await alone.dispose();
    }
  }, 60_000);

  it("rejects an oversized file in the working tree exactly as it does in a committed ref", async () => {
    const oversized = await createFixtureRepo();
    try {
      await oversized.write("CODEOWNERS", "* @root-team\n");
      await oversized.write("src/b.ts", "b\n");
      await oversized.commit("c1", "2024-06-03T10:00:00Z", ALICE);
      await oversized.write(".github/CODEOWNERS", `# ${"x".repeat(3 * 1024 * 1024)}\n`);
      expect(
        await rejectionCode(() => readCodeownersOwnership(real, oversized.root, "working-tree", ["src/b.ts"])),
      ).toBe("insights/codeowners-rejected");
      await oversized.commit("c2", "2024-06-04T10:00:00Z", ALICE);
      expect(await rejectionCode(() => readCodeownersOwnership(real, oversized.root, "HEAD", ["src/b.ts"]))).toBe(
        "insights/codeowners-rejected",
      );
    } finally {
      await oversized.dispose();
    }
  }, 60_000);

  it("falls through in the working tree when the first location is absent", async () => {
    const report = await readCodeownersOwnership(real, repo.root, "working-tree", ["src/b.ts"]);
    expect(report.source.path).toBe(".github/CODEOWNERS");
    await repo.remove(".github/CODEOWNERS");
    const fallback = await readCodeownersOwnership(real, repo.root, "working-tree", ["src/b.ts"]);
    expect(fallback.source.path).toBe("CODEOWNERS");
  }, 60_000);
});

describe("computeCodeownersOwnership — the matching work stays bounded", () => {
  it("finishes a 20 000-rule file against 100 000 paths at the default budget in a bounded time", () => {
    const rules = Array.from({ length: 20_000 }, (_, index) =>
      index % 2 === 0 ? `*.ext${String(index)} @team` : `/dir${String(index)}/sub/** @team`,
    ).join("\n");
    const files = Array.from({ length: 100_000 }, (_, index) => `dir${String(index % 3000)}/sub/pkg${String(index % 101)}/file${String(index)}.ts`);
    const started = performance.now();
    const report = computeCodeownersOwnership(rules, "CODEOWNERS", files);
    // About half a second on an ordinary machine; the unbudgeted cost was several times that.
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(report.totals.notEvaluated).toBeGreaterThan(0);
    expect(report.limits.truncatedBy).toContain("maxMatchSteps");
  }, 30_000);

  it("keeps the matching-step ceiling at a value that bounds one call to about a second", () => {
    expect(OWNERSHIP_CEILINGS.maxMatchSteps).toBeLessThanOrEqual(60_000_000);
    expect(OWNERSHIP_DEFAULTS.maxMatchSteps).toBeLessThanOrEqual(OWNERSHIP_CEILINGS.maxMatchSteps);
  });
});
