import { describe, expect, it, vi } from "vitest";

import { parseCommitterTime, parseGitLogOutput } from "../src/insights-git-log-parse.js";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(64);
const US = "\x1f";

function header(sha: string, parents: string, time: number, author?: string): string {
  return `${sha}${US}${parents}${US}${String(time)}${author === undefined ? "" : `${US}${author}`}`;
}

/** Joins NUL-framed tokens the way `git log -z --numstat --format=...` prints them. */
function frame(...tokens: string[]): string {
  return tokens.map((token) => `${token}\0`).join("");
}

const OPTIONS = { withAuthors: false, maxRetainedEntries: 1000 } as const;

describe("parseGitLogOutput", () => {
  it("parses plain, binary, empty-path-free and rename entries of several commits", () => {
    const output = frame(
      header(SHA_A, SHA_B, 300),
      "\n1\t0\t",
      "old/name.ts",
      "new/name.ts",
      "3\t4\tsrc/app.ts",
      "-\t-\timg/logo.png",
      header(SHA_B, SHA_C, 200),
      "\n2\t1\tREADME.md",
      header(SHA_C, "", 100),
    );
    const parsed = parseGitLogOutput(output, OPTIONS);
    expect(parsed.malformedTokens).toBe(0);
    expect(parsed.skippedPaths).toBe(0);
    expect(parsed.commits.map((commit) => [commit.id, commit.time, commit.fileCount])).toEqual([
      [SHA_A, 300, 3],
      [SHA_B, 200, 1],
      [SHA_C, 100, 0],
    ]);
    expect(parsed.commits[0]?.entries).toEqual([
      { path: "new/name.ts", from: "old/name.ts", added: 1, removed: 0 },
      { path: "src/app.ts", added: 3, removed: 4 },
      { path: "img/logo.png", added: null, removed: null },
    ]);
  });

  it("keeps spaces and non-ASCII letters, and drops control characters, in a path", () => {
    const readable = "dir/space name é中.txt";
    const control = "dir/we\tird\nna\x1fme.txt";
    const parsed = parseGitLogOutput(
      frame(header(SHA_A, "", 1), `\n1\t1\t${readable}`, `2\t2\t${control}`),
      OPTIONS,
    );
    expect(parsed.commits[0]?.entries).toEqual([{ path: readable, added: 1, removed: 1 }]);
    expect(parsed.commits[0]?.fileCount).toBe(2);
    expect(parsed.skippedPaths).toBe(1);
  });

  it("never mistakes rename paths that look like headers or entries for structure", () => {
    const forgedHeader = header(SHA_C, "", 999);
    const parsed = parseGitLogOutput(
      frame(
        header(SHA_A, "", 10),
        "\n0\t0\t",
        forgedHeader,
        "9\t9\tfake.txt",
        header(SHA_B, "", 5),
        "\n1\t1\treal.txt",
      ),
      OPTIONS,
    );
    // The forged tokens are rename paths: they fail path validation (unit separator is a
    // control character) and are dropped, but they never start a commit or an entry.
    expect(parsed.commits.map((commit) => commit.id)).toEqual([SHA_A, SHA_B]);
    expect(parsed.commits[0]?.entries).toEqual([]);
    expect(parsed.commits[0]?.fileCount).toBe(1);
    expect(parsed.skippedPaths).toBe(1);
    expect(parsed.commits[1]?.entries).toEqual([{ path: "real.txt", added: 1, removed: 1 }]);
  });

  it("drops unsafe paths, counts them and keeps the commit", () => {
    const unsafe = [
      "../escape.txt",
      "a/../b.txt",
      "./a.txt",
      "/etc/passwd",
      "C:/Windows/x.txt",
      "c:rel.txt",
      "a\\b.txt",
      "a//b.txt",
      "trailing/",
      "ctl\x01.txt",
      `${"x".repeat(1100)}.txt`,
    ];
    const parsed = parseGitLogOutput(
      frame(header(SHA_A, "", 1), ...unsafe.map((path, index) => `${index === 0 ? "\n" : ""}1\t1\t${path}`), "2\t2\tok.txt"),
      OPTIONS,
    );
    expect(parsed.commits[0]?.entries).toEqual([{ path: "ok.txt", added: 2, removed: 2 }]);
    expect(parsed.commits[0]?.fileCount).toBe(unsafe.length + 1);
    expect(parsed.skippedPaths).toBe(unsafe.length);
  });

  it("retains at most maxRetainedEntries entries in total but still counts every file", () => {
    const tokens: string[] = [header(SHA_A, "", 1)];
    for (let i = 0; i < 25; i += 1) tokens.push(`${i === 0 ? "\n" : ""}1\t0\tf${String(i)}.txt`);
    const parsed = parseGitLogOutput(frame(...tokens), { withAuthors: false, maxRetainedEntries: 10 });
    expect(parsed.commits[0]?.fileCount).toBe(25);
    expect(parsed.commits[0]?.entries).toHaveLength(10);
    expect(parsed.droppedEntries).toBe(15);
  });

  it("does not inspect a path once the retention cap is reached: it is only counted as dropped", () => {
    const output = frame(header(SHA_A, "", 1), "\n1\t1\ta.ts", "1\t1\t../outside.ts", "2\t2\tc.ts");
    const parsed = parseGitLogOutput(output, { withAuthors: false, maxRetainedEntries: 1 });
    expect(parsed.commits[0]?.entries).toEqual([{ path: "a.ts", added: 1, removed: 1 }]);
    expect(parsed.commits[0]?.fileCount).toBe(3);
    expect(parsed.droppedEntries).toBe(2);
    expect(parsed.skippedPaths).toBe(0);
  });

  it("scans the output in place: it never splits the whole output into a token array", () => {
    const output = frame(header(SHA_A, "", 1), "\n1\t0\ta.ts", "-\t-\tb.bin", header(SHA_B, "", 0), "\n3\t3\t", "x.ts", "y.ts");
    const split = vi.spyOn(String.prototype, "split");
    try {
      const parsed = parseGitLogOutput(output, OPTIONS);
      expect(parsed.commits.map((commit) => commit.fileCount)).toEqual([2, 1]);
      expect(split).not.toHaveBeenCalled();
    } finally {
      split.mockRestore();
    }
  });

  it("keeps a hostile log of hundreds of thousands of tiny entries cheap once the cap is reached", () => {
    const parts: string[] = [`${header(SHA_A, "", 5)}\0`];
    for (let i = 0; i < 300_000; i += 1) parts.push("1\t1\tf\0");
    const parsed = parseGitLogOutput(parts.join(""), { withAuthors: false, maxRetainedEntries: 100 });
    expect(parsed.commits[0]?.entries).toHaveLength(100);
    expect(parsed.commits[0]?.fileCount).toBe(300_000);
    expect(parsed.droppedEntries).toBe(299_900);
    expect(parsed.malformedTokens).toBe(0);
  }, 30_000);

  it("maps authors to ordinals without keeping the address", () => {
    const output = frame(
      header(SHA_A, "", 3, "one@causoryn.invalid"),
      "\n1\t0\ta.txt",
      header(SHA_B, "", 2, "two@causoryn.invalid"),
      "\n1\t0\ta.txt",
      header(SHA_C, "", 1, "one@causoryn.invalid"),
      "\n1\t0\ta.txt",
    );
    const parsed = parseGitLogOutput(output, { withAuthors: true, maxRetainedEntries: 10 });
    expect(parsed.commits.map((commit) => commit.author)).toEqual([0, 1, 0]);
    expect(JSON.stringify(parsed)).not.toContain("causoryn.invalid");
  });

  it("ignores the author field when authors were not requested", () => {
    const parsed = parseGitLogOutput(frame(header(SHA_A, "", 3, "one@causoryn.invalid")), OPTIONS);
    expect(parsed.commits[0]?.author).toBeNull();
  });

  it("counts malformed tokens instead of throwing, including a rename cut off at the end", () => {
    const parsed = parseGitLogOutput(
      `garbage-before-any-header\0${frame(header(SHA_A, "", 1), "\n1\t0\tok.txt", "not a numstat entry")}${header(SHA_B, "", 2)}\0\n1\t0\t\0only-old-path`,
      OPTIONS,
    );
    expect(parsed.commits.map((commit) => commit.id)).toEqual([SHA_A, SHA_B]);
    expect(parsed.malformedTokens).toBeGreaterThanOrEqual(3);
    expect(parsed.commits[0]?.entries).toEqual([{ path: "ok.txt", added: 1, removed: 0 }]);
    expect(parsed.commits[1]?.entries).toEqual([]);
  });

  it("rejects headers with a bad id or a missing separator", () => {
    const parsed = parseGitLogOutput(
      frame(`${"g".repeat(40)}${US}${US}1`, `${"a".repeat(39)}${US}${US}1`, `${SHA_A} no separators`),
      OPTIONS,
    );
    expect(parsed.commits).toEqual([]);
    expect(parsed.malformedTokens).toBe(3);
  });

  it("opens a commit of its own for a header whose time is out of range, so no file moves to another commit", () => {
    // git accepts a committer date such as 99999999999999 (14 digits); %ct prints it as is.
    const output = frame(
      header(SHA_A, SHA_B, 300),
      "\n1\t0\ta1.ts",
      "1\t0\ta2.ts",
      `${SHA_B}${US}${SHA_C}${US}99999999999999`,
      "\n2\t0\tb1.ts",
      "2\t0\tb2.ts",
      "2\t0\tb3.ts",
      header(SHA_C, "", 100),
      "\n3\t0\tc1.ts",
    );
    const parsed = parseGitLogOutput(output, OPTIONS);
    expect(parsed.malformedTokens).toBe(0);
    expect(parsed.commits.map((commit) => commit.id)).toEqual([SHA_A, SHA_B, SHA_C]);
    expect(parsed.commits.map((commit) => commit.entries.map((entry) => entry.path))).toEqual([
      ["a1.ts", "a2.ts"],
      ["b1.ts", "b2.ts", "b3.ts"],
      ["c1.ts"],
    ]);
    expect(parsed.commits.map((commit) => commit.fileCount)).toEqual([2, 3, 1]);
    // The unusable time is clamped to the largest 12-digit value and marked; the others are untouched.
    expect(parsed.commits.map((commit) => [commit.time, commit.timeClamped])).toEqual([
      [300, false],
      [999_999_999_999, true],
      [100, false],
    ]);
  });

  it("also opens its own commit for a time that is not a number, clamped to the epoch and marked", () => {
    const parsed = parseGitLogOutput(
      frame(header(SHA_A, "", 5), "\n1\t0\ta.ts", `${SHA_B}${US}${US}notatime`, "\n1\t0\tb.ts", `${SHA_C}${US}${US}`, "\n1\t0\tc.ts"),
      OPTIONS,
    );
    expect(parsed.malformedTokens).toBe(0);
    expect(parsed.commits.map((commit) => [commit.id, commit.time, commit.timeClamped])).toEqual([
      [SHA_A, 5, false],
      [SHA_B, 0, true],
      [SHA_C, 0, true],
    ]);
    expect(parsed.commits.map((commit) => commit.entries.map((entry) => entry.path))).toEqual([["a.ts"], ["b.ts"], ["c.ts"]]);
  });

  it("ends the open commit at a header it cannot use, so the entries behind it are counted, never attached", () => {
    // A valid id and separator with the rest missing: the files after it belong to an unknown commit.
    const output = frame(
      header(SHA_A, "", 300),
      "\n1\t0\ta1.ts",
      `${SHA_B}${US}${SHA_C}`,
      "\n2\t0\tb1.ts",
      "2\t0\tb2.ts",
      header(SHA_C, "", 100),
      "\n3\t0\tc1.ts",
    );
    const parsed = parseGitLogOutput(output, OPTIONS);
    expect(parsed.commits.map((commit) => commit.id)).toEqual([SHA_A, SHA_C]);
    expect(parsed.commits[0]?.entries.map((entry) => entry.path)).toEqual(["a1.ts"]);
    expect(parsed.commits[0]?.fileCount).toBe(1);
    expect(parsed.commits[1]?.entries.map((entry) => entry.path)).toEqual(["c1.ts"]);
    expect(parsed.malformedTokens).toBe(3);
  });

  it("rejects absurd line counts rather than producing unsafe numbers", () => {
    const parsed = parseGitLogOutput(
      frame(header(SHA_A, "", 1), `\n${"9".repeat(40)}\t1\tbig.txt`, "1\t1\tok.txt"),
      OPTIONS,
    );
    expect(parsed.commits[0]?.entries).toEqual([{ path: "ok.txt", added: 1, removed: 1 }]);
    expect(parsed.malformedTokens).toBe(1);
  });

  it("handles a megabyte-long hostile token in linear time", () => {
    const hostile = `\n1\t1\t${"a/".repeat(500_000)}`;
    const started = Date.now();
    const parsed = parseGitLogOutput(frame(header(SHA_A, "", 1), hostile, "1\t1\tok.txt"), OPTIONS);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(parsed.skippedPaths).toBe(1);
    expect(parsed.commits[0]?.entries).toEqual([{ path: "ok.txt", added: 1, removed: 1 }]);
  });

  it("parses an empty output as no commits", () => {
    expect(parseGitLogOutput("", OPTIONS)).toEqual({
      commits: [],
      skippedPaths: 0,
      malformedTokens: 0,
      droppedEntries: 0,
    });
  });

  it("treats a trailing NUL as the end of the output and a missing one as a final token", () => {
    const withNul = parseGitLogOutput(frame(header(SHA_A, "", 1), "\n1\t0\ta.ts"), OPTIONS);
    const withoutNul = parseGitLogOutput(`${header(SHA_A, "", 1)}\0\n1\t0\ta.ts`, OPTIONS);
    expect(withoutNul).toEqual(withNul);
    expect(withNul.commits[0]?.entries).toEqual([{ path: "a.ts", added: 1, removed: 0 }]);
    // An empty token between two NULs is a token (malformed here), not the end.
    expect(parseGitLogOutput(`${header(SHA_A, "", 1)}\0\0`, OPTIONS).malformedTokens).toBe(1);
  });
});

describe("parseCommitterTime", () => {
  const tree = "t".repeat(40);

  function raw(committerLine: string, extra = ""): string {
    return `tree ${tree}\nparent ${SHA_B}\nauthor A <a@causoryn.invalid> 100 +0000\n${committerLine}\n${extra}\nmessage\n`;
  }

  it("reads the seconds of the first committer header line and nothing else", () => {
    expect(parseCommitterTime(raw("committer C <c@causoryn.invalid> 1700000000 +0200"))).toBe(1_700_000_000);
    expect(parseCommitterTime(raw("committer Name With Spaces and > and < 999999999999 -0130"))).toBe(999_999_999_999);
    expect(parseCommitterTime(raw("committer  <> 0 +0000"))).toBe(0);
  });

  it("ignores a committer-looking line in the message and in a continued header", () => {
    const signed =
      `tree ${tree}\nauthor A <a@causoryn.invalid> 100 +0000\ncommitter C <c@causoryn.invalid> 200 +0000\n` +
      "gpgsig -----BEGIN\n committer X <x@causoryn.invalid> 999 +0000\n -----END\n\n" +
      "committer M <m@causoryn.invalid> 300 +0000\n";
    expect(parseCommitterTime(signed)).toBe(200);
    const onlyInMessage = `tree ${tree}\nauthor A <a@causoryn.invalid> 100 +0000\n\ncommitter M <m@causoryn.invalid> 300 +0000\n`;
    expect(parseCommitterTime(onlyInMessage)).toBeUndefined();
  });

  it("returns undefined for anything that is not a well-formed committer time", () => {
    const bad = [
      "",
      "committer",
      "committer C <c@causoryn.invalid>",
      "committer C <c@causoryn.invalid> +0000",
      "committer C <c@causoryn.invalid> 12a45 +0000",
      "committer C <c@causoryn.invalid> 1700000000 0000",
      "committer C <c@causoryn.invalid> 1700000000 +00000",
      "committer C <c@causoryn.invalid> 1700000000000000 +0000",
      "committer C <c@causoryn.invalid> -5 +0000",
    ];
    for (const line of bad) expect(parseCommitterTime(raw(line)), line).toBeUndefined();
    expect(parseCommitterTime("not a commit object at all")).toBeUndefined();
  });
});
