import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { OnDiskSpellingFs } from "../src/index.js";

/**
 * On-disk spelling re-check of caller-supplied paths (Claude Security F44,
 * option B). Where the platform has no native canonical name (not Windows or
 * macOS), a case-insensitive directory (WSL drvfs, ext4/f2fs casefold, vfat,
 * exfat, SMB) opens `CONFIG/SECRETS.json` for a file stored as
 * `config/secrets.json`, and neither realpath reports the stored spelling. The
 * policy therefore lists each existing component's parent directory: a component
 * the listing does not hold verbatim is replaced by the entry with the same
 * (dev, ino), found among the look-alike spellings first and then among every
 * entry, and the ignore rules are matched again on that spelling. A spelling
 * that cannot be verified within the budget is denied (fail closed). Paths taken
 * from a directory listing (the inventory walk) skip the check.
 *
 * The rules below use a `.gitignore` pattern of a repository without
 * core.ignorecase, which is matched case-sensitively, so only the on-disk
 * spelling can deny the re-cased path.
 */

const cleanups: string[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeRoot(): string {
  // The policy works on the canonical root; on macOS tmpdir() is below /var,
  // a link to /private/var, so the simulated tree must use the real path too.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "causoryn-on-disk-spelling-")));
  cleanups.push(dir);
  return dir;
}

function writeFile(root: string, relative: string, content = "x\n"): void {
  const target = path.join(root, ...relative.split("/"));
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/** Imports a fresh copy of the package with `process.platform` reporting `platform` at load time. */
async function importWorkspaceAs(platform: NodeJS.Platform): Promise<typeof import("../src/index.js")> {
  const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { ...real, value: platform });
  try {
    vi.resetModules();
    return await import("../src/index.js");
  } finally {
    Object.defineProperty(process, "platform", real);
  }
}

interface FakeEntry {
  readonly name: string;
  readonly ino: bigint;
  readonly children?: readonly FakeEntry[];
}

/**
 * A case-insensitive directory tree below `root`: a lookup finds an entry by its
 * letter-case-folded name (and, like vfat, by an extra alias), the listing
 * reports the stored names.
 */
function caseInsensitiveFs(
  root: string,
  tree: readonly FakeEntry[],
  options: { readonly aliases?: Readonly<Record<string, string>>; readonly calls?: string[] } = {},
): OnDiskSpellingFs {
  const childrenOf = (dir: string): readonly FakeEntry[] | undefined => {
    const relative = path.relative(root, dir);
    if (relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
    let entries: readonly FakeEntry[] = tree;
    for (const segment of relative.split(path.sep).filter((s) => s.length > 0)) {
      const entry = lookup(entries, segment);
      if (entry?.children === undefined) return undefined;
      entries = entry.children;
    }
    return entries;
  };
  const lookup = (entries: readonly FakeEntry[], segment: string): FakeEntry | undefined => {
    const wanted = (options.aliases?.[segment] ?? segment).toLowerCase();
    return entries.find((entry) => entry.name.toLowerCase() === wanted);
  };
  return {
    listNames: (dir) => {
      options.calls?.push(`list ${path.relative(root, dir)}`);
      const children = childrenOf(dir);
      if (children === undefined) throw new Error(`ENOTDIR: ${dir}`);
      return children.map((entry) => entry.name);
    },
    identity: (target) => {
      options.calls?.push(`identity ${path.relative(root, target)}`);
      const children = childrenOf(path.dirname(target));
      const entry = children === undefined ? undefined : lookup(children, path.basename(target));
      return entry === undefined ? undefined : { dev: 1n, ino: entry.ino };
    },
  };
}

const SECRETS_TREE: readonly FakeEntry[] = [
  {
    name: "config",
    ino: 10n,
    children: [
      { name: "secrets.json", ino: 11n },
      { name: "app.json", ino: 12n },
    ],
  },
  { name: "src", ino: 20n, children: [{ name: "app.ts", ino: 21n }] },
];

const GITIGNORE_RULE = {
  extraIgnore: ["config/secrets.json"],
  gitignorePatterns: ["config/secrets.json"],
};

function seed(root: string): void {
  writeFile(root, "config/secrets.json", "{}\n");
  writeFile(root, "config/app.json", "{}\n");
  writeFile(root, "src/app.ts", "export const a = 1;\n");
}

describe("WorkspaceAccessPolicy — on-disk spelling re-check (F44 option B, simulated case-insensitive directory)", () => {
  it("denies a re-cased path whose on-disk spelling matches an ignore rule", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const fs = caseInsensitiveFs(root, SECRETS_TREE);
    const policy = ws.WorkspaceAccessPolicy.create(
      { allowRoots: [root], ...GITIGNORE_RULE },
      { onDiskSpelling: { enabled: true, fs } },
    );
    for (const candidate of ["CONFIG/SECRETS.json", "Config/secrets.json", "config/Secrets.JSON"]) {
      const decision = policy.checkFile(root, candidate);
      expect(decision.allowed, candidate).toBe(false);
      if (!decision.allowed) expect(decision.rule, candidate).toBe("config/secrets.json");
    }
    // The exact spelling is denied by the ordinary pass, other files stay allowed.
    expect(policy.checkFile(root, "config/secrets.json").allowed).toBe(false);
    expect(policy.checkFile(root, "CONFIG/app.json").allowed).toBe(true);
    expect(policy.checkFile(root, "src/app.ts").allowed).toBe(true);
  });

  it("is what denies it: without the re-check the re-cased path passes", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const fs = caseInsensitiveFs(root, SECRETS_TREE);
    const policy = ws.WorkspaceAccessPolicy.create(
      { allowRoots: [root], ...GITIGNORE_RULE },
      { onDiskSpelling: { enabled: false, fs } },
    );
    expect(policy.checkFile(root, "CONFIG/SECRETS.json").allowed).toBe(true);
  });

  it("is on by default where the platform has no native canonical name (linux simulated)", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const policy = ws.WorkspaceAccessPolicy.create(
      { allowRoots: [root], ...GITIGNORE_RULE },
      { onDiskSpelling: { fs: caseInsensitiveFs(root, SECRETS_TREE) } },
    );
    expect(policy.checkFile(root, "CONFIG/SECRETS.json").allowed).toBe(false);
  });

  it("skips the listing for a path that came from a directory listing", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const calls: string[] = [];
    const policy = ws.WorkspaceAccessPolicy.create(
      { allowRoots: [root], ...GITIGNORE_RULE },
      { onDiskSpelling: { enabled: true, fs: caseInsensitiveFs(root, SECRETS_TREE, { calls }) } },
    );
    expect(policy.checkFile(root, "src/app.ts", undefined, { namesFromDirectoryListing: true }).allowed).toBe(true);
    expect(policy.checkPath(root, "config", { namesFromDirectoryListing: true }).allowed).toBe(true);
    expect(calls).toEqual([]);
  });

  it("changes nothing for a path the listing holds verbatim", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const policy = ws.WorkspaceAccessPolicy.create(
      { allowRoots: [root], ...GITIGNORE_RULE },
      { onDiskSpelling: { enabled: true, fs: caseInsensitiveFs(root, SECRETS_TREE) } },
    );
    const decision = policy.checkFile(root, "src/app.ts");
    expect(decision).toMatchObject({ allowed: true, relativePath: "src/app.ts" });
    // A planned file below an existing directory is still decided by its path alone.
    expect(policy.checkPath(root, "src/new-file.ts")).toMatchObject({ allowed: true, relativePath: "src/new-file.ts" });
  });

  it("finds an alias outside the look-alike fold by identity (a vfat 8.3 short name)", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const fs = caseInsensitiveFs(root, SECRETS_TREE, { aliases: { "SECRET~1.JSO": "secrets.json" } });
    const policy = ws.WorkspaceAccessPolicy.create(
      { allowRoots: [root], ...GITIGNORE_RULE },
      { onDiskSpelling: { enabled: true, fs } },
    );
    const decision = policy.checkPath(root, "config/SECRET~1.JSO");
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.rule).toBe("config/secrets.json");
  });

  it("fails closed when the spelling cannot be verified", async () => {
    const ws = await importWorkspaceAs("linux");
    const root = makeRoot();
    seed(root);
    const ruled = (fs: OnDiskSpellingFs, maxSteps?: number) =>
      ws.WorkspaceAccessPolicy.create(
        { allowRoots: [root], ...GITIGNORE_RULE },
        { onDiskSpelling: { enabled: true, fs, ...(maxSteps === undefined ? {} : { maxSteps }) } },
      );
    const ciFs = caseInsensitiveFs(root, SECRETS_TREE);

    // No entry has the identity of what the lookup found (renamed in between).
    const vanished: OnDiskSpellingFs = {
      listNames: (dir) => ciFs.listNames(dir),
      identity: (target) =>
        path.basename(target) === "CONFIG" ? { dev: 1n, ino: 999n } : ciFs.identity(target),
    };
    // A filesystem that reports no inode numbers cannot tell entries apart.
    const noInodes: OnDiskSpellingFs = {
      listNames: (dir) => ciFs.listNames(dir),
      identity: (target) => (ciFs.identity(target) === undefined ? undefined : { dev: 1n, ino: 0n }),
    };
    const unreadable: OnDiskSpellingFs = {
      listNames: () => {
        throw new Error("EACCES");
      },
      identity: (target) => ciFs.identity(target),
    };
    for (const [label, policy] of [
      ["vanished", ruled(vanished)],
      ["no inodes", ruled(noInodes)],
      ["unreadable", ruled(unreadable)],
      ["budget", ruled(ciFs, 1)],
    ] as const) {
      const decision = policy.checkFile(root, "CONFIG/app.json");
      expect(decision.allowed, label).toBe(false);
      if (!decision.allowed) {
        expect(decision.code, label).toBe("workspace/path-denied");
        expect(decision.rule, label).toBe("on-disk-spelling");
      }
    }
    // A verbatim spelling needs no identity and stays allowed even without inode numbers.
    expect(ruled(noInodes).checkFile(root, "src/app.ts").allowed).toBe(true);
  });
});

/** Whether the temporary directory resolves names case-insensitively (NTFS, APFS, casefold...). */
const TMP_IS_CASE_INSENSITIVE: boolean = (() => {
  const probe = mkdtempSync(path.join(tmpdir(), "causoryn-case-probe-"));
  try {
    writeFileSync(path.join(probe, "Probe-Case"), "x");
    return existsSync(path.join(probe, "probe-case"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

describe("WorkspaceAccessPolicy — on-disk spelling re-check on a real case-insensitive directory (F44 option B)", () => {
  it.runIf(TMP_IS_CASE_INSENSITIVE)(
    "lists the real directory and denies the stored spelling's ignore rule (linux rules simulated)",
    async () => {
      const ws = await importWorkspaceAs("linux");
      const root = makeRoot();
      seed(root);
      const policy = ws.WorkspaceAccessPolicy.create({ allowRoots: [root], ...GITIGNORE_RULE });
      const decision = policy.checkFile(root, "CONFIG/SECRETS.json");
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) expect(decision.rule).toBe("config/secrets.json");
      expect(policy.checkFile(root, "CONFIG/app.json").allowed).toBe(true);
      expect(policy.checkFile(root, "src/app.ts").allowed).toBe(true);
    },
  );
});
