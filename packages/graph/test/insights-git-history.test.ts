import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GraphRepositoryError, type GitReader } from "@causoryn/domain/ports";
import { createGitReader } from "@causoryn/workspace/git";

import { readGitHistory, type GitHistory } from "../src/insights-git-history.js";
import {
  ALICE,
  BOB,
  createFixtureRepo,
  lines,
  type FixtureRepo,
} from "./insights-git-fixture.js";

/** Reader that records every `runGit` argv. */
function spyReader(inner: GitReader = createGitReader()): { reader: GitReader; calls: string[][] } {
  const calls: string[][] = [];
  const reader: GitReader = {
    readGitTree: inner.readGitTree.bind(inner),
    readGitBlob: inner.readGitBlob.bind(inner),
    ...(inner.resolveGitCommitRef === undefined
      ? {}
      : { resolveGitCommitRef: inner.resolveGitCommitRef.bind(inner) }),
    runGit: async (repoRoot, args, options) => {
      calls.push([...args]);
      return (inner.runGit as NonNullable<GitReader["runGit"]>)(repoRoot, args, options);
    },
  };
  return { reader, calls };
}

async function rejectionCode(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return (error as GraphRepositoryError).code;
  }
  throw new Error("expected a GraphRepositoryError rejection");
}

async function rejectionOf(action: () => Promise<unknown>): Promise<GraphRepositoryError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphRepositoryError);
    return error as GraphRepositoryError;
  }
  throw new Error("expected a GraphRepositoryError rejection");
}

/** Reader whose `log` call returns `logOutput` and whose every other git call is `otherwise`. */
function stubReader(
  tip: string,
  logOutput: string,
  otherwise: (args: readonly string[]) => Promise<string>,
): GitReader {
  return {
    readGitTree: async () => [],
    readGitBlob: async () => "",
    resolveGitCommitRef: async () => tip,
    runGit: async (_root, args) => (args[0] === "log" ? logOutput : otherwise(args)),
  };
}

function filesOf(history: GitHistory, commitId: string): Array<[string, number | null, number | null]> {
  const commit = history.commits.find((candidate) => candidate.id === commitId);
  if (commit === undefined) throw new Error(`commit ${commitId} is not in the window`);
  return commit.files.map((file) => [file.path, file.added, file.removed]);
}

describe("readGitHistory — linear history with a rename, a binary file and two authors", () => {
  let repo: FixtureRepo;
  const ids: string[] = [];

  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("src/a.ts", lines(10));
    await repo.write("src/b.ts", lines(5));
    await repo.write("README.md", lines(2));
    ids.push(await repo.commit("c1", "2024-01-01T10:00:00Z", ALICE));
    await repo.write("src/a.ts", lines(12));
    ids.push(await repo.commit("c2", "2024-01-02T10:00:00Z", BOB));
    await repo.write("src/a.ts", lines(12) + lines(3, "extra"));
    await repo.write("src/b.ts", lines(4) + "changed last line\n");
    ids.push(await repo.commit("c3", "2024-01-03T10:00:00Z", ALICE));
    await repo.move("src/a.ts", "lib/a.ts");
    await repo.write("lib/a.ts", lines(12) + lines(3, "extra") + "one more\n");
    ids.push(await repo.commit("c4", "2024-01-04T10:00:00Z", ALICE));
    await repo.write("assets/logo.png", Buffer.from([0, 1, 2, 3, 0, 255]));
    ids.push(await repo.commit("c5", "2024-01-05T10:00:00Z", BOB));
  }, 60_000);

  afterAll(async () => {
    await repo.dispose();
  });

  it("returns the window newest first with per-file line counts and binary markers", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    expect(history.commit).toBe(ids[4]);
    expect(history.commits.map((commit) => commit.id)).toEqual([ids[4], ids[3], ids[2], ids[1], ids[0]]);
    expect(filesOf(history, ids[4] as string)).toEqual([["assets/logo.png", null, null]]);
    expect(filesOf(history, ids[1] as string)).toEqual([["lib/a.ts", 2, 0]]);
    expect(filesOf(history, ids[0] as string)).toEqual([
      ["README.md", 2, 0],
      ["lib/a.ts", 10, 0],
      ["src/b.ts", 5, 0],
    ]);
    expect(history.window.commitsRead).toBe(5);
    expect(history.window.commitsInWindow).toBe(5);
    expect(history.window.massCommits).toBe(0);
    expect(history.window.newestCommitAt).toBe("2024-01-05T10:00:00.000Z");
    expect(history.window.oldestCommitAt).toBe("2024-01-01T10:00:00.000Z");
    expect(history.limits.truncated).toBe(false);
    expect(history.limits.truncatedBy).toEqual([]);
  }, 60_000);

  it("follows the rename: older changes are attributed to the path the file has at the tip", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    expect(filesOf(history, ids[3] as string)).toEqual([["lib/a.ts", 1, 0]]);
    expect(filesOf(history, ids[2] as string)).toEqual([
      ["lib/a.ts", 3, 0],
      ["src/b.ts", 1, 1],
    ]);
    expect(history.window.renamesFollowed).toBe(1);
    const allPaths = history.commits.flatMap((commit) => commit.files.map((file) => file.path));
    expect(allPaths).not.toContain("src/a.ts");
  }, 60_000);

  it("keeps the old path and reports a delete plus an add when followRenames is off", async () => {
    const { reader, calls } = spyReader();
    const history = await readGitHistory(reader, repo.root, "HEAD", { followRenames: false });
    expect(calls[0]).toContain("--no-renames");
    expect(calls[0]).not.toContain("-M");
    expect(filesOf(history, ids[3] as string)).toEqual([
      ["lib/a.ts", 16, 0],
      ["src/a.ts", 0, 15],
    ]);
    expect(history.window.renamesFollowed).toBe(0);
  }, 60_000);

  it("counts distinct authors without ever exposing an identity", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    expect(history.window.distinctAuthors).toBe(2);
    // Newest first: Bob, Alice, Alice, Bob, Alice -> ordinals by first appearance.
    expect(history.commits.map((commit) => commit.author)).toEqual([0, 1, 1, 0, 1]);
    const serialised = JSON.stringify(history);
    for (const identity of [ALICE, BOB]) {
      expect(serialised).not.toContain(identity.email);
      expect(serialised).not.toContain(identity.name);
      expect(serialised).not.toContain("causoryn.invalid");
    }
  }, 60_000);

  it("asks git for the author field only when authors are counted", async () => {
    const withAuthors = spyReader();
    await readGitHistory(withAuthors.reader, repo.root, "HEAD");
    expect(withAuthors.calls[0]).toContain("--format=%H%x1f%P%x1f%ct%x1f%ae");

    const without = spyReader();
    const history = await readGitHistory(without.reader, repo.root, "HEAD", { countAuthors: false });
    expect(without.calls[0]).toContain("--format=%H%x1f%P%x1f%ct");
    expect(without.calls[0]).not.toContain("--format=%H%x1f%P%x1f%ct%x1f%ae");
    expect(history.window.distinctAuthors).toBeNull();
    expect(history.commits.every((commit) => commit.author === null)).toBe(true);
  }, 60_000);

  it("reports truncation by maxCommits and keeps the newest change sets", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxCommits: 3 });
    expect(history.commits.map((commit) => commit.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(history.limits.truncated).toBe(true);
    expect(history.limits.truncatedBy).toEqual(["maxCommits"]);
    // Exactly as many commits as the cap is not a truncation.
    const exact = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxCommits: 5 });
    expect(exact.limits.truncated).toBe(false);
  }, 60_000);

  it("measures maxAgeDays back from the analysed commit's committer time, never from the wall clock", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxAgeDays: 2 });
    // newest = Jan 5 10:00; cutoff = Jan 3 10:00 (commits at or after the cutoff stay)
    expect(history.commits.map((commit) => commit.id)).toEqual([ids[4], ids[3], ids[2]]);
    expect(history.limits.truncatedBy).toEqual(["maxAgeDays"]);
    expect(history.window.commitsRead).toBe(5);
    expect(history.window.commitsInWindow).toBe(3);
  }, 60_000);

  it("resolves branches, tags, full ids, relative revisions and working-tree", async () => {
    await repo.git(["tag", "v-c3", ids[2] as string]);
    await repo.git(["branch", "feature-x", ids[1] as string]);
    const reader = createGitReader();
    expect((await readGitHistory(reader, repo.root, "v-c3")).commit).toBe(ids[2]);
    expect((await readGitHistory(reader, repo.root, "feature-x")).commits).toHaveLength(2);
    expect((await readGitHistory(reader, repo.root, ids[3] as string)).commit).toBe(ids[3]);
    expect((await readGitHistory(reader, repo.root, "HEAD~1")).commit).toBe(ids[3]);
    const workingTree = await readGitHistory(reader, repo.root, "working-tree");
    expect(workingTree.commit).toBe(ids[4]);
    expect(workingTree.limits.notes.join(" ")).toContain("working-tree");
    expect(await rejectionCode(() => readGitHistory(reader, repo.root, "no-such-branch"))).toBe(
      "compare/ref-not-found",
    );
    expect(await rejectionCode(() => readGitHistory(reader, repo.root, "--all"))).toBe("compare/invalid-ref");
  }, 60_000);

  it("is deterministic: identical reads serialise to identical bytes", async () => {
    const reader = createGitReader();
    const first = JSON.stringify(await readGitHistory(reader, repo.root, "HEAD"));
    const second = JSON.stringify(await readGitHistory(reader, repo.root, "HEAD"));
    expect(second).toBe(first);
  }, 60_000);

  it("fails with a precise code when the output exceeds the byte budget", async () => {
    const big = await createFixtureRepo();
    try {
      for (let i = 0; i < 400; i += 1) await big.write(`pkg/file-${String(i).padStart(4, "0")}-with-a-long-name.ts`, "x\n");
      await big.commit("many files", "2024-02-01T10:00:00Z");
      const code = await rejectionCode(() =>
        readGitHistory(createGitReader(), big.root, "HEAD", { maxOutputBytes: 4096, maxFilesPerCommit: 1000 }),
      );
      expect(code).toBe("insights/git-output-too-large");
    } finally {
      await big.dispose();
    }
  }, 60_000);
});

describe("readGitHistory — merges", () => {
  let repo: FixtureRepo;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("base.txt", lines(1));
    ids["base"] = await repo.commit("base", "2024-03-01T10:00:00Z");
    await repo.git(["checkout", "-q", "-b", "feature"]);
    await repo.write("feature.txt", lines(4));
    ids["feature-1"] = await repo.commit("feature 1", "2024-03-02T10:00:00Z", BOB);
    await repo.write("feature.txt", lines(6));
    ids["feature-2"] = await repo.commit("feature 2", "2024-03-03T10:00:00Z", BOB);
    await repo.git(["checkout", "-q", "main"]);
    await repo.write("main.txt", lines(2));
    ids["main-1"] = await repo.commit("main 1", "2024-03-04T10:00:00Z");
    await repo.git(["merge", "-q", "--no-ff", "feature", "-m", "merge feature"], {
      GIT_AUTHOR_NAME: ALICE.name,
      GIT_AUTHOR_EMAIL: ALICE.email,
      GIT_AUTHOR_DATE: "2024-03-05T10:00:00Z",
      GIT_COMMITTER_NAME: ALICE.name,
      GIT_COMMITTER_EMAIL: ALICE.email,
      GIT_COMMITTER_DATE: "2024-03-05T10:00:00Z",
    });
    ids["merge"] = (await repo.git(["rev-parse", "HEAD"])).trim();
  }, 60_000);

  afterAll(async () => {
    await repo.dispose();
  });

  it("skip-merges (default) counts every non-merge commit once, branch commits included", async () => {
    const { reader, calls } = spyReader();
    const history = await readGitHistory(reader, repo.root, "main");
    expect(calls[0]).toContain("--no-merges");
    expect(history.commits.map((commit) => commit.id)).toEqual([
      ids["main-1"],
      ids["feature-2"],
      ids["feature-1"],
      ids["base"],
    ]);
    expect(history.commits.map((commit) => commit.id)).not.toContain(ids["merge"]);
  }, 60_000);

  it("first-parent shows the mainline: the merge is one change set, branch commits are folded into it", async () => {
    const { reader, calls } = spyReader();
    const history = await readGitHistory(reader, repo.root, "main", { mergePolicy: "first-parent" });
    expect(calls[0]).toContain("--first-parent");
    expect(calls[0]).toContain("--diff-merges=first-parent");
    expect(history.commits.map((commit) => commit.id)).toEqual([ids["merge"], ids["main-1"], ids["base"]]);
    expect(filesOf(history, ids["merge"] as string)).toEqual([["feature.txt", 6, 0]]);
  }, 60_000);

  it("anchors the age window on the analysed commit even when skip-merges does not print it", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "main");
    // The tip is the merge (Mar 5); skip-merges prints no merge, so the newest printed change set is Mar 4.
    expect(history.window.anchorAt).toBe("2024-03-05T10:00:00.000Z");
    expect(history.window.newestCommitAt).toBe("2024-03-04T10:00:00.000Z");
  }, 60_000);
});

describe("readGitHistory — mass changes and renames inside them", () => {
  let repo: FixtureRepo;
  const ids: string[] = [];

  beforeAll(async () => {
    repo = await createFixtureRepo();
    for (const name of ["one", "two", "three", "four"]) await repo.write(`old/${name}.ts`, lines(20, name));
    ids.push(await repo.commit("add four", "2024-04-01T10:00:00Z"));
    await repo.write("old/one.ts", lines(20, "one") + "tail\n");
    ids.push(await repo.commit("touch one", "2024-04-02T10:00:00Z"));
    for (const name of ["one", "two", "three", "four"]) await repo.move(`old/${name}.ts`, `moved/${name}.ts`);
    ids.push(await repo.commit("move directory", "2024-04-03T10:00:00Z"));
    await repo.write("moved/two.ts", lines(20, "two") + "tail\n");
    ids.push(await repo.commit("touch two", "2024-04-04T10:00:00Z"));
  }, 60_000);

  afterAll(async () => {
    await repo.dispose();
  });

  it("drops the file list of a mass commit but still follows its renames", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxFilesPerCommit: 3 });
    const mass = history.commits.find((commit) => commit.id === ids[2]);
    expect(mass).toMatchObject({ massChange: true, fileCount: 4, files: [] });
    // The initial four-file commit is a mass change too (4 > 3); the single-file commits are not.
    expect(history.window.massCommits).toBe(2);
    expect(history.limits.skipped["massCommits"]).toBe(2);
    expect(history.commits.find((commit) => commit.id === ids[0])).toMatchObject({
      massChange: true,
      files: [],
    });
    // History from before the move is attributed to the new names.
    expect(filesOf(history, ids[1] as string)).toEqual([["moved/one.ts", 1, 0]]);
    expect(filesOf(history, ids[3] as string)).toEqual([["moved/two.ts", 1, 0]]);
  }, 60_000);

  it("attributes the pre-move history of every file when the threshold keeps the first commit", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxFilesPerCommit: 4 });
    expect(filesOf(history, ids[0] as string).map((entry) => entry[0])).toEqual([
      "moved/four.ts",
      "moved/one.ts",
      "moved/three.ts",
      "moved/two.ts",
    ]);
  }, 60_000);

  it("keeps the same commit as a normal change set when the threshold allows it", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxFilesPerCommit: 4 });
    expect(history.window.massCommits).toBe(0);
    expect(filesOf(history, ids[2] as string)).toHaveLength(4);
  }, 60_000);
});

describe("readGitHistory — input and output hardening", () => {
  const reader = createGitReader();

  it("rejects invalid options before touching git", async () => {
    const { reader: spied, calls } = spyReader();
    const invalid: Array<Record<string, unknown>> = [
      { maxCommits: 0 },
      { maxCommits: 10_001 },
      { maxCommits: 1.5 },
      { maxAgeDays: 0 },
      { maxAgeDays: 3651 },
      { maxFilesPerCommit: 5001 },
      { mergePolicy: "all" },
      { timeoutMs: 999 },
      { maxOutputBytes: 100_000_000 },
      { followRenames: "yes" },
      { unknownOption: true },
    ];
    for (const options of invalid) {
      expect(await rejectionCode(() => readGitHistory(spied, "/does/not/matter", "HEAD", options))).toBe(
        "insights/invalid-options",
      );
    }
    expect(calls).toEqual([]);
  });

  it("requires a reader that can run git and resolve refs", async () => {
    const base = createGitReader();
    const withoutRun: GitReader = { readGitTree: base.readGitTree, readGitBlob: base.readGitBlob };
    expect(await rejectionCode(() => readGitHistory(withoutRun, "/x", "HEAD"))).toBe("insights/invalid-input");
    const withoutResolve: GitReader = { ...withoutRun, runGit: base.runGit as NonNullable<GitReader["runGit"]> };
    expect(await rejectionCode(() => readGitHistory(withoutResolve, "/x", "HEAD"))).toBe("insights/invalid-input");
  });

  it("surfaces non-repositories and relative roots as the runner's own errors", async () => {
    expect(await rejectionCode(() => readGitHistory(reader, "relative/dir", "HEAD"))).toBe(
      "compare/invalid-repo-root",
    );
  });

  it("survives hostile git output: forged structure, unsafe paths, truncated tail, absurd numbers", async () => {
    const tip = "d".repeat(40);
    const parent = "e".repeat(40);
    const us = "\x1f";
    const hostile =
      `${tip}${us}${parent}${us}1700000500${us}x@y.invalid\0` +
      "\n0\t0\t\0" +
      `${parent}${us}${us}1\0` + // a rename whose old path looks like a header
      "../outside.txt\0" +
      "3\t1\tsrc/ok.ts\0" +
      "5\t5\t/etc/passwd\0" +
      `${parent}${us}${us}1700000400${us}z@y.invalid\0` +
      "\n2\t0\t\0only-one-path";
    const stub: GitReader = {
      readGitTree: async () => [],
      readGitBlob: async () => "",
      resolveGitCommitRef: async () => tip,
      runGit: async () => hostile,
    };
    const history = await readGitHistory(stub, "/repo", "HEAD");
    expect(history.commits.map((commit) => commit.id)).toEqual([tip, parent]);
    expect(history.commits[0]?.files).toEqual([{ path: "src/ok.ts", added: 3, removed: 1 }]);
    expect(history.commits[0]?.fileCount).toBe(3);
    expect(history.commits[1]?.files).toEqual([]);
    expect(history.limits.skipped["unsafePaths"]).toBe(2);
    expect(history.limits.skipped["malformedTokens"]).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(history)).not.toContain("y.invalid");
  });

  it("maps a git failure to insights/git-log-failed and passes ref errors through", async () => {
    const failing: GitReader = {
      readGitTree: async () => [],
      readGitBlob: async () => "",
      resolveGitCommitRef: async () => "f".repeat(40),
      runGit: async () => {
        throw new GraphRepositoryError("compare/git-command-failed", "git log failed: boom");
      },
    };
    expect(await rejectionCode(() => readGitHistory(failing, "/repo", "HEAD"))).toBe("insights/git-log-failed");
  });
});

describe("readGitHistory — partial clone without file contents", () => {
  let source: FixtureRepo;
  let cloneParent: string;
  let cloneRoot: string;
  beforeAll(async () => {
    source = await createFixtureRepo();
    await source.write("a.txt", lines(2));
    await source.commit("c1", "2024-05-01T10:00:00Z", ALICE);
    await source.write("a.txt", lines(3));
    await source.commit("c2", "2024-05-02T10:00:00Z", ALICE);
    await source.git(["config", "uploadpack.allowFilter", "true"]);
    cloneParent = await mkdtemp(path.join(tmpdir(), "causoryn-insights-partial-"));
    cloneRoot = path.join(cloneParent, "clone");
    await source.git([
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--no-checkout",
      "--filter=blob:none",
      pathToFileURL(source.root).href,
      cloneRoot,
    ]);
  }, 60_000);
  afterAll(async () => {
    await source.dispose();
    await rm(cloneParent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("fails loudly instead of returning line counts it could not read", async () => {
    // Lazy fetching is disabled by the runner, so the missing blobs cannot be counted:
    // either git itself fails (insights/git-log-failed) or an old git is refused outright.
    const code = await rejectionCode(() => readGitHistory(createGitReader(), cloneRoot, "HEAD"));
    expect(code).toMatch(/^(insights\/git-log-failed|compare\/)/);
  }, 60_000);
});

describe("readGitHistory — age window anchor and far-future committer times", () => {
  let repo: FixtureRepo;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("a.txt", lines(1));
    ids["old"] = await repo.commit("old", "2024-01-01T10:00:00Z");
    await repo.write("a.txt", lines(2));
    ids["recent"] = await repo.commit("recent", "2024-01-02T10:00:00Z");
    await repo.write("a.txt", lines(3));
    // Year 3000: a hostile or broken clock in the middle of the history.
    ids["future"] = await repo.commit("future dated", "@32503680000 +0000");
    await repo.write("a.txt", lines(4));
    ids["tip"] = await repo.commit("tip", "2024-01-04T10:00:00Z");
  }, 60_000);

  afterAll(async () => {
    await repo.dispose();
  });

  it("is not blanked by one far-future committer time: the window hangs off the analysed commit", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxAgeDays: 2 });
    // anchor = tip (Jan 4 10:00), cutoff = Jan 2 10:00: the Jan 1 commit is out, the future one stays.
    expect(history.commits.map((commit) => commit.id)).toEqual([ids["tip"], ids["future"], ids["recent"]]);
    expect(history.window.anchorAt).toBe("2024-01-04T10:00:00.000Z");
    expect(history.limits.truncatedBy).toEqual(["maxAgeDays"]);
  }, 60_000);

  it("counts and explains commits dated later than the analysed commit", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxAgeDays: 2 });
    expect(history.limits.skipped["futureDatedCommits"]).toBe(1);
    const notes = history.limits.notes.join("\n");
    expect(notes).toContain("later than the analysed commit");
    expect(notes).toContain("2024-01-04T10:00:00.000Z");
  }, 60_000);

  it("reports zero future-dated commits and no future note on an ordinary history", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, ids["recent"] as string);
    expect(history.limits.skipped["futureDatedCommits"]).toBe(0);
    expect(history.limits.notes.join("\n")).not.toContain("later than the analysed commit");
    expect(history.window.anchorAt).toBe("2024-01-02T10:00:00.000Z");
  }, 60_000);

  it("falls back to the newest commit read, and says so, when the analysed commit's time cannot be read", async () => {
    const tip = "a".repeat(40);
    const log = `${tip}\x1f\x1f1700000000\x1fa@b.invalid\0\n1\t0\tx.ts\0`;
    const stub = stubReader(tip, log, async () => {
      throw new GraphRepositoryError("compare/git-command-failed", "git cat-file failed: boom");
    });
    const history = await readGitHistory(stub, "/repo", "HEAD");
    expect(history.window.anchorAt).toBe("2023-11-14T22:13:20.000Z");
    expect(history.limits.notes.join("\n")).toContain("could not be read");
    expect(history.commits).toHaveLength(1);
  });

  it("explains which instant the age cut was measured from whenever it removed commits", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD", { maxAgeDays: 1 });
    expect(history.limits.truncatedBy).toContain("maxAgeDays");
    expect(history.limits.notes.join("\n")).toContain("maxAgeDays counts back from 2024-01-04T10:00:00.000Z");
  }, 60_000);

  it("shows, and warns about, a window anchored on an analysed commit that is itself dated far in the future", async () => {
    // Known limit: the anchor is the analysed commit, so a far-future committer time on that very commit
    // moves the whole window there. The result must say which instant it used.
    const history = await readGitHistory(createGitReader(), repo.root, ids["future"] as string, { maxAgeDays: 2 });
    expect(history.window.anchorAt).toBe("3000-01-01T00:00:00.000Z");
    expect(history.commits.map((commit) => commit.id)).toEqual([ids["future"]]);
    expect(history.limits.truncatedBy).toEqual(["maxAgeDays"]);
    const notes = history.limits.notes.join("\n");
    expect(notes).toContain("maxAgeDays counts back from 3000-01-01T00:00:00.000Z");
    expect(notes).toContain("far in the future");
    expect(notes).toContain("nearly empty");
  }, 60_000);
});

describe("readGitHistory — a committer time git prints outside the supported range", () => {
  /** 99999999999999 has 14 digits: git writes and prints it, but it is outside what the reader can use. */
  const UNUSABLE_DATE = "@99999999999999 +0000";
  const CLAMPED_SECONDS = 999_999_999_999;
  let repo: FixtureRepo;
  const ids: Record<string, string> = {};

  async function addThree(prefix: string, content: number): Promise<void> {
    for (const letter of ["a", "b", "c"]) await repo.write(`${prefix}${letter}.txt`, lines(content, `${prefix}${letter}`));
  }

  beforeAll(async () => {
    repo = await createFixtureRepo();
    await addThree("f1", 1);
    ids["first"] = await repo.commit("first", "2024-01-01T10:00:00Z");
    await addThree("f2", 2);
    ids["middle"] = await repo.commit("middle with an unusable date", UNUSABLE_DATE);
    await addThree("f3", 3);
    ids["tip"] = await repo.commit("tip", "2024-01-03T10:00:00Z");
  }, 60_000);

  afterAll(async () => {
    await repo.dispose();
  });

  it("keeps the commit with exactly its own files instead of handing them to a neighbour", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    expect(history.commits.map((commit) => commit.id)).toEqual([ids["tip"], ids["middle"], ids["first"]]);
    expect(history.commits.map((commit) => commit.files.map((file) => file.path))).toEqual([
      ["f3a.txt", "f3b.txt", "f3c.txt"],
      ["f2a.txt", "f2b.txt", "f2c.txt"],
      ["f1a.txt", "f1b.txt", "f1c.txt"],
    ]);
    expect(history.limits.skipped["malformedTokens"]).toBe(0);
    expect(history.commits[1]?.time).toBe(CLAMPED_SECONDS);
  }, 60_000);

  it("counts the commit with the unusable time and explains how it was handled", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    expect(history.limits.skipped["unusableCommitTimes"]).toBe(1);
    const notes = history.limits.notes.join("\n");
    expect(notes).toContain("outside the supported range");
    expect(notes).toContain("clamped");
    // The clamped value is later than the analysed commit, so it is also counted as future-dated.
    expect(history.limits.skipped["futureDatedCommits"]).toBe(1);
  }, 60_000);

  it("reports no unusable times on an ordinary history", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, ids["first"] as string);
    expect(history.limits.skipped["unusableCommitTimes"]).toBe(0);
    expect(history.limits.notes.join("\n")).not.toContain("outside the supported range");
  }, 60_000);

  it("never anchors the age window on a clamped time, even when the analysed commit itself has one", async () => {
    const odd = await createFixtureRepo();
    try {
      await odd.write("a.txt", lines(1));
      await odd.commit("old", "2023-12-01T10:00:00Z");
      await odd.write("a.txt", lines(2));
      const second = await odd.commit("second", "2024-01-02T10:00:00Z");
      await odd.write("a.txt", lines(3));
      const tip = await odd.commit("tip", UNUSABLE_DATE);
      const history = await readGitHistory(createGitReader(), odd.root, "HEAD", { maxAgeDays: 2 });
      // The tip's own time cannot be read, so the newest usable change set anchors the window.
      expect(history.window.anchorAt).toBe("2024-01-02T10:00:00.000Z");
      expect(history.commits.map((commit) => commit.id)).toEqual([tip, second]);
      expect(history.limits.skipped["unusableCommitTimes"]).toBe(1);
      expect(history.limits.notes.join("\n")).toContain("could not be read");
    } finally {
      await odd.dispose();
    }
  }, 60_000);
});

describe("readGitHistory — what a repository's own files can change in the numbers", () => {
  let repo: FixtureRepo;

  beforeAll(async () => {
    repo = await createFixtureRepo();
    await repo.write("a.txt", lines(3));
    await repo.commit("c1", "2024-01-01T10:00:00Z");
  }, 60_000);

  afterAll(async () => {
    await repo.dispose();
  });

  it("always notes that line counts follow the local attribute rules", async () => {
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    const notes = history.limits.notes.join("\n");
    expect(notes).toContain(".gitattributes");
    expect(notes).toContain("info/attributes");
  }, 60_000);

  it("shows the effect the note describes: an untracked -diff attribute turns counts into binary markers", async () => {
    await repo.write(".gitattributes", "* -diff\n");
    const history = await readGitHistory(createGitReader(), repo.root, "HEAD");
    expect(history.commits[0]?.files).toEqual([{ path: "a.txt", added: null, removed: null }]);
  }, 60_000);
});

describe("readGitHistory — git too old for the requested policy", () => {
  const tip = "b".repeat(40);
  const rejectingLog: GitReader = {
    readGitTree: async () => [],
    readGitBlob: async () => "",
    resolveGitCommitRef: async () => tip,
    runGit: async () => {
      throw new GraphRepositoryError(
        "compare/git-command-failed",
        "git log failed: fatal: unrecognized argument: --diff-merges=first-parent",
      );
    },
  };

  it("tells a first-parent caller that git 2.31 is needed and suggests the default policy", async () => {
    const error = await rejectionOf(() => readGitHistory(rejectingLog, "/repo", "HEAD", { mergePolicy: "first-parent" }));
    expect(error.code).toBe("insights/git-log-failed");
    expect(error.message).toContain("2.31");
    expect(error.message).toContain("skip-merges");
  });

  it("tells a default-policy caller which git release the history insights need", async () => {
    const error = await rejectionOf(() => readGitHistory(rejectingLog, "/repo", "HEAD"));
    expect(error.code).toBe("insights/git-log-failed");
    expect(error.message).toContain("2.24");
    expect(error.message).not.toContain("2.31");
  });

  it("leaves every other git failure message untouched", async () => {
    const plain: GitReader = {
      ...rejectingLog,
      runGit: async () => {
        throw new GraphRepositoryError("compare/git-command-failed", "git log failed: fatal: bad object");
      },
    };
    const error = await rejectionOf(() => readGitHistory(plain, "/repo", "HEAD"));
    expect(error.code).toBe("insights/git-log-failed");
    expect(error.message).toBe("git log failed: fatal: bad object");
  });
});
