import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createCausorynContext } from "../src/index.js";
import {
  ArchitectureTimelineInputSchema,
  architectureTimeline,
} from "../src/tools/history/architecture-timeline.js";

const tempDirs: string[] = [];

function makeTempGitRepo(prefix: string): {
  readonly root: string;
  readonly git: (...args: string[]) => void;
} {
  const root = mkdtempSync(path.join(os.tmpdir(), `causoryn-r18-tl-${prefix}-`));
  tempDirs.push(root);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test Bot",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Bot",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (...args: string[]): void => {
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: root,
      stdio: "pipe",
      shell: false,
      env,
    });
  };
  git("init", "-b", "main");
  return { root, git };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("R-18: architectureTimeline returns status 'partial' when 0 requested points are analyzed", () => {
  it("returns envelope status 'partial' when analyzedPoints === 0 and unanalyzedPoints > 0", async () => {
    const { root, git } = makeTempGitRepo("zero-analyzed");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "c1");
    git("tag", "c1");

    writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "c2");
    git("tag", "c2");

    // Disable fresh commit analysis and provide no committed snapshot blobs -> 0/2 points analyzed.
    const context = createCausorynContext(
      { workspaceId: "r18", allowRoots: [root], autoIndex: false },
      { historyMaxFreshAnalyses: 0 },
    );
    try {
      const envelope = await architectureTimeline(
        context,
        "req-r18-zero",
        ArchitectureTimelineInputSchema.parse({ refs: ["c1", "c2"] }),
      );
      const timeline = (envelope.data as { timeline: { analyzedPoints: number; unanalyzedPoints: number } }).timeline;
      expect(timeline.analyzedPoints).toBe(0);
      expect(timeline.unanalyzedPoints).toBe(2);
      expect(envelope.status).toBe("partial");
    } finally {
      context.close();
    }
  }, 60_000);

  it("keeps envelope status 'ok' when requested points are analyzed", async () => {
    const { root, git } = makeTempGitRepo("all-analyzed");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "c1");
    git("tag", "c1");

    writeFileSync(path.join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
    git("add", ".");
    git("commit", "-m", "c2");
    git("tag", "c2");

    const context = createCausorynContext(
      { workspaceId: "r18-ok", allowRoots: [root], autoIndex: false },
      {},
    );
    try {
      const envelope = await architectureTimeline(
        context,
        "req-r18-ok",
        ArchitectureTimelineInputSchema.parse({ refs: ["c1", "c2"] }),
      );
      const timeline = (envelope.data as { timeline: { analyzedPoints: number; unanalyzedPoints: number } }).timeline;
      expect(timeline.analyzedPoints).toBe(2);
      expect(timeline.unanalyzedPoints).toBe(0);
      expect(envelope.status).toBe("ok");
    } finally {
      context.close();
    }
  }, 60_000);
});
