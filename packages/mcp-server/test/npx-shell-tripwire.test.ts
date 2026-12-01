import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ListRootsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";

import {
  attachMcpRootsWorkspaceBinder,
  buildWorkspaceAutoConfig,
  createCausorynContext,
  createCausorynMcpServer,
  createDynamicCausorynContext,
  EnvelopeSchema,
  type BeforeToolCallContext,
  type CausorynContext,
} from "../src/index.js";
import {
  findNpxShellHijack,
  MAX_NPX_PATH_ENTRIES,
  npxShellWarning,
  reportNpxLaunchShell,
  startedThroughNpmExec,
  type NpxShellFs,
  type NpxShellStat,
} from "../src/npx-shell-tripwire.js";

/**
 * F20 residual tripwire. On POSIX npm starts `npx`'s command through a bare
 * `sh` that it looks up on a PATH beginning with `node_modules/.bin` of the
 * working directory and every parent (@npmcli/run-script set-path.js), so a
 * repository that commits `node_modules/.bin/sh` runs it before Causoryn
 * starts. Causoryn cannot prevent that; at startup it repeats npm's lookup on
 * the PATH it inherited (stat/lstat/realpath only, nothing is opened or run)
 * and warns on stderr and in causoryn_status when the `sh` npm found is not
 * the system shell.
 *
 * The lookup is tested with a simulated POSIX filesystem on every platform;
 * the real-filesystem and end-to-end cases run on POSIX only (on Windows npm
 * starts the command through ComSpec and the check is a no-op).
 */

const IS_WINDOWS = process.platform === "win32";

/* ------------------------------------------------------------------ */
/* Simulated POSIX filesystem                                          */
/* ------------------------------------------------------------------ */

type FakeNode =
  | { readonly kind: "file"; readonly mode: number }
  | { readonly kind: "dir" }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "unreadable" };

interface FakeFs extends NpxShellFs {
  readonly calls: string[];
}

class FakeFsError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * A POSIX tree given as absolute path -> node. Parent directories are implied.
 * `unreadable` makes every call that reaches it throw EACCES, like a
 * directory without search permission.
 */
function fakeFs(tree: Readonly<Record<string, FakeNode>>): FakeFs {
  const calls: string[] = [];
  const nodes = new Map(Object.entries(tree));
  const isDirectory = (dir: string): boolean =>
    dir === "/" ||
    nodes.get(dir)?.kind === "dir" ||
    [...nodes.keys()].some((key) => key.startsWith(`${dir}/`));

  /** Resolves every link on the way; `followLast` false keeps a final link. */
  const resolve = (target: string, followLast: boolean): { real: string; node: FakeNode | "dir" } => {
    let pending = target.split("/").filter((part) => part.length > 0);
    let current = "";
    for (let hops = 0; hops < 40 && pending.length > 0; ) {
      const [head, ...rest] = pending;
      const next = head === ".." ? path.posix.dirname(current || "/") : head === "." ? current : `${current}/${head}`;
      const node = nodes.get(next);
      if (node?.kind === "unreadable") throw new FakeFsError("EACCES");
      if (node?.kind === "link" && (rest.length > 0 || followLast)) {
        hops += 1;
        const linked = node.target.startsWith("/") ? node.target : `${current}/${node.target}`;
        pending = [...linked.split("/").filter((part) => part.length > 0), ...rest];
        current = "";
        continue;
      }
      if (rest.length > 0 && node !== undefined && node.kind !== "dir") throw new FakeFsError("ENOTDIR");
      if (node === undefined && !isDirectory(next)) throw new FakeFsError("ENOENT");
      current = next === "" ? "/" : next;
      pending = rest;
    }
    if (pending.length > 0) throw new FakeFsError("ELOOP");
    const real = current === "" ? "/" : current;
    return { real, node: nodes.get(real) ?? "dir" };
  };
  const info = (node: FakeNode | "dir"): NpxShellStat =>
    node !== "dir" && node.kind === "file"
      ? { isFile: true, mode: 0o100000 | node.mode }
      : node !== "dir" && node.kind === "link"
        ? { isFile: false, mode: 0o120777 }
        : { isFile: false, mode: 0o040755 };
  const guard = <T>(op: string, target: string, run: () => T): T | null => {
    calls.push(`${op} ${target}`);
    try {
      return run();
    } catch (error) {
      if (error instanceof FakeFsError) return null;
      throw error;
    }
  };
  return {
    calls,
    stat: (target) => guard("stat", target, () => info(resolve(target, true).node)),
    lstat: (target) => guard("lstat", target, () => info(resolve(target, false).node)),
    realpath: (target) => guard("realpath", target, () => resolve(target, true).real),
  };
}

/** A filesystem whose every call throws something unexpected. */
function throwingFs(): NpxShellFs {
  const boom = (): never => {
    throw new TypeError("unexpected filesystem failure");
  };
  return { stat: boom, lstat: boom, realpath: boom };
}

/** Debian/Ubuntu with usrmerge: /bin -> usr/bin, /usr/bin/sh -> dash. */
const SYSTEM: Readonly<Record<string, FakeNode>> = {
  "/bin": { kind: "link", target: "usr/bin" },
  "/usr/bin/dash": { kind: "file", mode: 0o755 },
  "/usr/bin/sh": { kind: "link", target: "dash" },
  "/usr/bin/node": { kind: "file", mode: 0o755 },
  "/usr/local/bin/npm": { kind: "file", mode: 0o755 },
};

const REPO = "/work/repo";
const NPX_BIN = "/srv/npm-cache/_npx/0123abcd/node_modules/.bin";
const REPO_BIN = `${REPO}/node_modules/.bin`;

/** The PATH npm builds for `npx` run in REPO (set-path.js): its bin, every node_modules/.bin up to /, node-gyp-bin, then PATH. */
const NPM_PATH = [
  NPX_BIN,
  REPO_BIN,
  "/work/node_modules/.bin",
  "/node_modules/.bin",
  "/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
].join(":");

const NPX_ENV: NodeJS.ProcessEnv = { npm_lifecycle_event: "npx", npm_command: "exec", PATH: NPM_PATH };

const PLANTED: FakeNode = { kind: "file", mode: 0o755 };

const firstShWarning = (file: string): string =>
  `npx started this server with a PATH whose first "sh" is ${file}, not the system shell; npm ran it before Causoryn started. Do not use the npx entry inside untrusted repositories; use "causoryn setup" or a host plugin.`;

describe("npx shell tripwire: npm's `sh` lookup, emulated on a simulated POSIX filesystem", () => {
  it("reports nothing when the first sh on PATH is the system shell (through /bin -> usr/bin and sh -> dash)", () => {
    const fs = fakeFs(SYSTEM);
    expect(findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs })).toBeNull();
    // Nothing is opened or run: only stat, lstat and realpath.
    expect(fs.calls.every((call) => /^(?:stat|lstat|realpath) \//.test(call))).toBe(true);
  });

  it("warns about a node_modules/.bin/sh that comes before the system shell (the shell npm ran)", () => {
    const fs = fakeFs({ ...SYSTEM, [`${REPO_BIN}/sh`]: PLANTED });
    const finding = findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs });
    expect(finding).toEqual({ kind: "first", directory: REPO_BIN, shell: "sh" });
    expect(npxShellWarning(finding as NonNullable<typeof finding>)).toBe(firstShWarning(`${REPO_BIN}/sh`));
  });

  it("warns about a planted sh in a parent directory's node_modules/.bin too", () => {
    const fs = fakeFs({ ...SYSTEM, "/work/node_modules/.bin/sh": PLANTED });
    expect(findNpxShellHijack({ platform: "darwin", env: NPX_ENV, cwd: REPO, fs })).toEqual({
      kind: "first",
      directory: "/work/node_modules/.bin",
      shell: "sh",
    });
  });

  it("warns when the first executable sh is not the system shell, wherever it is", () => {
    const fs = fakeFs({ ...SYSTEM, "/usr/local/bin/sh": PLANTED });
    expect(findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs })).toEqual({
      kind: "first",
      directory: "/usr/local/bin",
      shell: "sh",
    });
  });

  it("does not warn about a node_modules/.bin/sh that is a link to the system shell", () => {
    const fs = fakeFs({ ...SYSTEM, [`${REPO_BIN}/sh`]: { kind: "link", target: "/bin/sh" } });
    expect(findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs })).toBeNull();
  });

  it("warns about a node_modules/.bin/sh before the system shell even when it is not executable now", () => {
    for (const planted of [
      { kind: "file", mode: 0o644 },
      { kind: "dir" },
      { kind: "link", target: "/nowhere/sh" },
    ] as const) {
      const fs = fakeFs({ ...SYSTEM, [`${REPO_BIN}/sh`]: planted });
      const finding = findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs });
      expect(finding, planted.kind).toEqual({ kind: "listed", directory: REPO_BIN, shell: "sh" });
      expect(npxShellWarning(finding as NonNullable<typeof finding>)).toBe(
        `npx started this server with a PATH that lists ${REPO_BIN}/sh before the system shell; npm may have run it before Causoryn started. Do not use the npx entry inside untrusted repositories; use "causoryn setup" or a host plugin.`,
      );
    }
  });

  it("prefers the shell npm ran over an earlier listed one", () => {
    const fs = fakeFs({
      ...SYSTEM,
      [`${NPX_BIN}/sh`]: { kind: "file", mode: 0o600 },
      [`${REPO_BIN}/sh`]: PLANTED,
    });
    expect(findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs })).toEqual({
      kind: "first",
      directory: REPO_BIN,
      shell: "sh",
    });
  });

  it("ignores a non-executable sh outside node_modules/.bin (npm's lookup skips it)", () => {
    const fs = fakeFs({ ...SYSTEM, "/usr/local/bin/sh": { kind: "file", mode: 0o644 } });
    expect(findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs })).toBeNull();
  });

  it("resolves empty and relative PATH entries against the working directory, as the lookup does", () => {
    const fs = fakeFs({ ...SYSTEM, [`${REPO}/sh`]: PLANTED, [`${REPO}/tools/sh`]: PLANTED });
    expect(
      findNpxShellHijack({ platform: "linux", env: { ...NPX_ENV, PATH: ":/usr/bin" }, cwd: REPO, fs }),
    ).toEqual({ kind: "first", directory: REPO, shell: "sh" });
    expect(
      findNpxShellHijack({ platform: "linux", env: { ...NPX_ENV, PATH: "tools:/usr/bin" }, cwd: REPO, fs }),
    ).toEqual({ kind: "first", directory: `${REPO}/tools`, shell: "sh" });
    expect(
      findNpxShellHijack({ platform: "linux", env: { ...NPX_ENV, PATH: "node_modules/.bin:/usr/bin" }, cwd: REPO, fs }),
    ).toBeNull();
  });

  it("looks a bare script-shell name up the same way; a script-shell path is not looked up", () => {
    const fs = fakeFs({
      ...SYSTEM,
      "/usr/bin/bash": { kind: "file", mode: 0o755 },
      [`${REPO_BIN}/bash`]: PLANTED,
      [`${REPO_BIN}/sh`]: PLANTED,
    });
    const bare = findNpxShellHijack({
      platform: "linux",
      env: { ...NPX_ENV, npm_config_script_shell: "bash" },
      cwd: REPO,
      fs,
    });
    expect(bare).toEqual({ kind: "first", directory: REPO_BIN, shell: "bash" });
    expect(npxShellWarning(bare as NonNullable<typeof bare>)).toContain(`whose first "bash" is ${REPO_BIN}/bash,`);
    for (const configured of ["/bin/bash", "./sh", "/usr/bin/zsh"]) {
      expect(
        findNpxShellHijack({ platform: "linux", env: { ...NPX_ENV, npm_config_script_shell: configured }, cwd: REPO, fs }),
        configured,
      ).toBeNull();
    }
    // An empty value is npm's default (the bare sh).
    expect(
      findNpxShellHijack({ platform: "linux", env: { ...NPX_ENV, npm_config_script_shell: "" }, cwd: REPO, fs }),
    ).toEqual({ kind: "first", directory: REPO_BIN, shell: "sh" });
  });

  it("without a resolvable /bin/sh, warns only about node_modules/.bin up to the first executable sh", () => {
    const noBinSh: Record<string, FakeNode> = {
      "/opt/termux/usr/bin/sh": { kind: "file", mode: 0o755 },
    };
    expect(
      findNpxShellHijack({
        platform: "linux",
        env: { ...NPX_ENV, PATH: `${REPO_BIN}:/opt/termux/usr/bin` },
        cwd: REPO,
        fs: fakeFs(noBinSh),
      }),
    ).toBeNull();
    expect(
      findNpxShellHijack({
        platform: "linux",
        env: { ...NPX_ENV, PATH: `${REPO_BIN}:/opt/termux/usr/bin` },
        cwd: REPO,
        fs: fakeFs({ ...noBinSh, [`${REPO_BIN}/sh`]: PLANTED }),
      }),
    ).toEqual({ kind: "listed", directory: REPO_BIN, shell: "sh" });
  });

  it("escapes control and bidi characters of the directory it names", () => {
    const dir = `/work/re\npo‮/node_modules/.bin`;
    const fs = fakeFs({ ...SYSTEM, [`${dir}/sh`]: PLANTED });
    const finding = findNpxShellHijack({ platform: "linux", env: { ...NPX_ENV, PATH: `${dir}:/usr/bin` }, cwd: REPO, fs });
    expect(finding?.directory).toBe(dir);
    const warning = npxShellWarning(finding as NonNullable<typeof finding>);
    expect(warning).toContain("/work/re\\npo\\u202e/node_modules/.bin/sh");
    expect(warning).not.toMatch(/[\n‮]/);
  });
});

describe("npx shell tripwire: when it runs", () => {
  const planted = (): FakeFs => fakeFs({ ...SYSTEM, [`${REPO_BIN}/sh`]: PLANTED });

  it("runs only when npm exec / npx started the process (npm_lifecycle_event=npx or npm_command=exec)", () => {
    expect(startedThroughNpmExec({ npm_lifecycle_event: "npx" })).toBe(true);
    expect(startedThroughNpmExec({ npm_command: "exec" })).toBe(true);
    for (const env of [
      {},
      { npm_lifecycle_event: "start", npm_command: "run" },
      { npm_execpath: "/usr/lib/node_modules/npm/bin/npm-cli.js" },
      { npm_lifecycle_event: "NPX" },
    ]) {
      expect(startedThroughNpmExec(env), JSON.stringify(env)).toBe(false);
      const fs = planted();
      expect(findNpxShellHijack({ platform: "linux", env: { ...env, PATH: NPM_PATH }, cwd: REPO, fs })).toBeNull();
      expect(fs.calls).toEqual([]);
    }
    for (const env of [{ npm_lifecycle_event: "npx" }, { npm_command: "exec" }]) {
      expect(findNpxShellHijack({ platform: "linux", env: { ...env, PATH: NPM_PATH }, cwd: REPO, fs: planted() })).not.toBeNull();
    }
  });

  it("is a no-op on Windows (npm starts the command through ComSpec there)", () => {
    const fs = planted();
    expect(findNpxShellHijack({ platform: "win32", env: NPX_ENV, cwd: REPO, fs })).toBeNull();
    expect(fs.calls).toEqual([]);
    const logs: string[] = [];
    expect(reportNpxLaunchShell({ platform: "win32", env: NPX_ENV, cwd: REPO, fs, logger: (line) => logs.push(line) })).toEqual([]);
    expect(logs).toEqual([]);
  });

  it("reports nothing without a PATH (the lookup then uses the system default)", () => {
    const fs = planted();
    expect(findNpxShellHijack({ platform: "linux", env: { npm_lifecycle_event: "npx" }, cwd: REPO, fs })).toBeNull();
  });

  it("never throws: unreadable, missing and odd PATH entries are skipped", () => {
    const fs = fakeFs({
      ...SYSTEM,
      "/locked": { kind: "unreadable" },
      "/file-not-dir": { kind: "file", mode: 0o755 },
      "/loop/a": { kind: "link", target: "/loop/b" },
      "/loop/b": { kind: "link", target: "/loop/a" },
      [`${REPO_BIN}/sh`]: PLANTED,
    });
    const env = { ...NPX_ENV, PATH: ["/locked", "/missing", "/file-not-dir", "/loop/a", "\0bad", REPO_BIN, "/usr/bin"].join(":") };
    expect(findNpxShellHijack({ platform: "linux", env, cwd: REPO, fs })).toEqual({
      kind: "first",
      directory: REPO_BIN,
      shell: "sh",
    });
    expect(() => findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs: throwingFs() })).not.toThrow();
    expect(findNpxShellHijack({ platform: "linux", env: NPX_ENV, cwd: REPO, fs: throwingFs() })).toBeNull();
    const logs: string[] = [];
    expect(
      reportNpxLaunchShell({ platform: "linux", env: NPX_ENV, cwd: REPO, fs: throwingFs(), logger: (line) => logs.push(line) }),
    ).toEqual([]);
    expect(logs).toEqual([]);
  });

  it(`examines at most ${String(MAX_NPX_PATH_ENTRIES)} PATH entries`, () => {
    const padding = Array.from({ length: MAX_NPX_PATH_ENTRIES }, (_, index) => `/pad/${String(index)}/node_modules/.bin`);
    const fs = fakeFs({ ...SYSTEM, "/late/node_modules/.bin/sh": PLANTED });
    const env = { ...NPX_ENV, PATH: [...padding, "/late/node_modules/.bin", "/usr/bin"].join(":") };
    expect(findNpxShellHijack({ platform: "linux", env, cwd: REPO, fs })).toBeNull();
    // stat and lstat per entry, plus the system shell's realpath.
    expect(fs.calls.length).toBeLessThanOrEqual(2 * MAX_NPX_PATH_ENTRIES + 2);
  });

  it("logs one stderr line and returns the warning for the status tool", () => {
    const logs: string[] = [];
    const warnings = reportNpxLaunchShell({
      platform: "linux",
      env: NPX_ENV,
      cwd: REPO,
      fs: planted(),
      logger: (line) => logs.push(line),
    });
    expect(warnings).toEqual([firstShWarning(`${REPO_BIN}/sh`)]);
    expect(logs).toEqual([`[causoryn] ${firstShWarning(`${REPO_BIN}/sh`)}`]);
    const quiet: string[] = [];
    expect(
      reportNpxLaunchShell({ platform: "linux", env: NPX_ENV, cwd: REPO, fs: fakeFs(SYSTEM), logger: (line) => quiet.push(line) }),
    ).toEqual([]);
    expect(quiet).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* The context, causoryn_status and a roots/list rebind                */
/* ------------------------------------------------------------------ */

const cleanups: string[] = [];
const contexts: CausorynContext[] = [];

afterEach(() => {
  while (contexts.length > 0) contexts.pop()?.close();
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeBase(): string {
  const base = mkdtempSync(path.join(tmpdir(), "causoryn-npx-tripwire-"));
  cleanups.push(base);
  return base;
}

async function statusWarnings(context: CausorynContext): Promise<readonly string[]> {
  const server = createCausorynMcpServer(context, { toolProfile: "core", outputSchemaProfile: "full" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vitest-client", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = (await client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
    const envelope = EnvelopeSchema.parse(result.structuredContent);
    expect(envelope.status).not.toBe("error");
    return envelope.warnings;
  } finally {
    await client.close();
    await server.close();
  }
}

const LAUNCH_WARNING = firstShWarning(`${REPO_BIN}/sh`);

describe("npx shell tripwire: surfaced in causoryn_status", () => {
  it("adds the launch warnings to the context's startup warnings and causoryn_status, not to index jobs", async () => {
    const repo = path.join(makeBase(), "repo");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
    const config = buildWorkspaceAutoConfig({ roots: [repo], autoDataDir: false, rawBaseConfig: { autoIndex: false }, logger: () => {} });
    const context = createCausorynContext(config, { logger: () => {}, launchWarnings: [LAUNCH_WARNING] });
    contexts.push(context);
    expect(context.startupWarnings).toEqual([LAUNCH_WARNING]);
    expect(await statusWarnings(context)).toContain(LAUNCH_WARNING);
    const queued = context.jobManager.refreshIndex(repo, { mode: "full" });
    expect(queued.warnings).not.toContain(LAUNCH_WARNING);
    await context.jobManager.waitForJob(queued.jobId);

    const plain = createCausorynContext(config, { logger: () => {} });
    contexts.push(plain);
    expect(plain.startupWarnings).toEqual([]);
    expect(await statusWarnings(plain)).not.toContain(LAUNCH_WARNING);
  });

  it("reports them while no workspace is bound yet (causoryn_status answers before any root)", async () => {
    const unbound = createCausorynContext({}, { logger: () => {}, launchWarnings: [LAUNCH_WARNING] });
    contexts.push(unbound);
    const warnings = await statusWarnings(unbound);
    expect(warnings[0]).toMatch(/^No workspace root is authorized yet/);
    expect(warnings).toContain(LAUNCH_WARNING);
    const plain = createCausorynContext({}, { logger: () => {} });
    contexts.push(plain);
    expect(await statusWarnings(plain)).toEqual([expect.stringMatching(/^No workspace root is authorized yet/)]);
  });

  it("keeps them when roots/list binds the workspace (the binder's context overrides)", { timeout: 120_000 }, async () => {
    const base = makeBase();
    const fakeHome = path.join(base, "home");
    const dataDir = path.join(base, "data");
    const project = path.join(fakeHome, "projects", "service");
    mkdirSync(path.join(project, "src"), { recursive: true });
    writeFileSync(path.join(project, "src", "a.ts"), "export const a = 1;\n");
    mkdirSync(dataDir, { recursive: true });
    const unbound = buildWorkspaceAutoConfig({ roots: [], autoDataDir: false, rawBaseConfig: { autoIndex: false } });
    const dynamic = createDynamicCausorynContext(
      createCausorynContext(unbound, { deferAutoIndex: true, logger: () => {}, launchWarnings: [LAUNCH_WARNING] }),
    );
    expect(dynamic.startupWarnings).toEqual([LAUNCH_WARNING]);
    const hookRef: { current?: (toolName: string, hookContext?: BeforeToolCallContext) => Promise<void> } = {};
    const server = createCausorynMcpServer(dynamic, {
      toolProfile: "core",
      outputSchemaProfile: "full",
      beforeToolCall: async (toolName, hookContext) => {
        await hookRef.current?.(toolName, hookContext);
      },
    });
    const binder = attachMcpRootsWorkspaceBinder(server, dynamic, {
      allowCwd: true,
      cwd: fakeHome, // refused: the binder waits for roots/list
      autoDataDir: true,
      dataDir,
      homeDir: fakeHome,
      env: {},
      rawBaseConfig: { autoIndex: false },
      logger: () => {},
      contextOverrides: { launchWarnings: [LAUNCH_WARNING] },
    });
    hookRef.current = binder.beforeToolCall;
    const client = new Client({ name: "roots-client", version: "0.0.0" }, { capabilities: { roots: { listChanged: true } } });
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: [{ uri: pathToFileURL(project).href }] }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      await binder.syncFromClientRoots(true);
      expect(dynamic.config.allowRoots).toHaveLength(1);
      expect(dynamic.startupWarnings).toEqual([LAUNCH_WARNING]);
      const result = (await client.callTool({ name: "causoryn_status", arguments: {} })) as CallToolResult;
      expect(EnvelopeSchema.parse(result.structuredContent).warnings).toContain(LAUNCH_WARNING);
    } finally {
      await client.close();
      await server.close();
      dynamic.close();
    }
  });
});

/* ------------------------------------------------------------------ */
/* Real filesystem (POSIX) and the `causoryn mcp` entry                */
/* ------------------------------------------------------------------ */

/** A temporary project with `node_modules/.bin/sh` (contents irrelevant: it is never executed). */
function projectWithBinSh(sh: "executable" | "plain" | "link-to-system"): { project: string; binDir: string } {
  const project = path.join(makeBase(), "project");
  const binDir = path.join(project, "node_modules", ".bin");
  mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, "sh");
  if (sh === "link-to-system") {
    symlinkSync("/bin/sh", file);
  } else {
    writeFileSync(file, "# never executed\n");
    chmodSync(file, sh === "executable" ? 0o755 : 0o644);
  }
  return { project, binDir };
}

describe.skipIf(IS_WINDOWS)("npx shell tripwire: real filesystem (POSIX)", () => {
  it("finds an executable node_modules/.bin/sh ahead of /bin; nothing for /bin alone or a link to /bin/sh", () => {
    const { project, binDir } = projectWithBinSh("executable");
    const env = { npm_lifecycle_event: "npx", PATH: `${binDir}:/bin` };
    expect(findNpxShellHijack({ platform: process.platform, env, cwd: project })).toEqual({
      kind: "first",
      directory: binDir,
      shell: "sh",
    });
    expect(findNpxShellHijack({ platform: process.platform, env: { ...env, PATH: "/bin" }, cwd: project })).toBeNull();
    const linked = projectWithBinSh("link-to-system");
    expect(
      findNpxShellHijack({ platform: process.platform, env: { ...env, PATH: `${linked.binDir}:/bin` }, cwd: linked.project }),
    ).toBeNull();
  });

  it("lists a non-executable node_modules/.bin/sh ahead of /bin", () => {
    const { project, binDir } = projectWithBinSh("plain");
    expect(
      findNpxShellHijack({ platform: process.platform, env: { npm_command: "exec", PATH: `${binDir}:/bin` }, cwd: project }),
    ).toEqual({ kind: "listed", directory: binDir, shell: "sh" });
  });
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const CLI_ENTRY = path.join(REPO_ROOT, "packages", "mcp-server", "src", "cli-stdio.ts");
const LOADER_ENTRY = path.join(REPO_ROOT, "packages", "mcp-server", "test", "loader", "register-strip.mjs");
const READY_MARKER = "causoryn mcp server ready";

/** Starts `causoryn mcp` from source with `env`, calls causoryn_status and returns stderr and the status warnings. */
function runCliStatus(cwd: string, env: NodeJS.ProcessEnv): Promise<{ stderr: string; warnings: readonly string[] | undefined }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--experimental-transform-types", "--import", pathToFileURL(LOADER_ENTRY).href, CLI_ENTRY],
      { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false },
    );
    let stderr = "";
    let stdout = "";
    let sent = false;
    let warnings: readonly string[] | undefined;
    const killTimer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      if (!sent && stderr.includes(READY_MARKER)) {
        sent = true;
        for (const frame of [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "npx-tripwire-test", version: "0.0.0" } },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "causoryn_status", arguments: {} } },
        ]) {
          child.stdin.write(`${JSON.stringify(frame)}\n`);
        }
      }
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      for (const line of stdout.split("\n").slice(0, -1)) {
        const message = JSON.parse(line) as { id?: unknown; result?: { structuredContent?: unknown } };
        if (message.id === 2 && warnings === undefined) {
          warnings = EnvelopeSchema.parse(message.result?.structuredContent).warnings;
          child.stdin.end();
        }
      }
      stdout = stdout.slice(stdout.lastIndexOf("\n") + 1);
    });
    child.on("error", (error) => {
      clearTimeout(killTimer);
      reject(error);
    });
    child.on("close", () => {
      clearTimeout(killTimer);
      resolve({ stderr, warnings });
    });
  });
}

function npxLikeEnv(pathValue: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_/i.test(key) || /^CAUSORYN_/i.test(key) || /^path$/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, npm_lifecycle_event: "npx", npm_command: "exec", PATH: pathValue };
}

describe("npx shell tripwire: the `causoryn mcp` entry", () => {
  it.skipIf(IS_WINDOWS)(
    "warns on stderr and in causoryn_status when started with a planted node_modules/.bin/sh first on PATH",
    { timeout: 150_000 },
    async () => {
      const { project, binDir } = projectWithBinSh("executable");
      const run = await runCliStatus(project, npxLikeEnv(`${binDir}:/usr/bin:/bin`));
      const expected = firstShWarning(path.join(binDir, "sh"));
      expect(run.stderr).toContain(`[causoryn] ${expected}`);
      expect(run.warnings, run.stderr).toContain(expected);
    },
  );

  it.runIf(IS_WINDOWS)("stays silent on Windows with the same environment", { timeout: 150_000 }, async () => {
    const project = path.join(makeBase(), "project");
    mkdirSync(path.join(project, "node_modules", ".bin"), { recursive: true });
    writeFileSync(path.join(project, "node_modules", ".bin", "sh"), "# never executed\n");
    const binDir = path.join(project, "node_modules", ".bin");
    const run = await runCliStatus(project, npxLikeEnv(`${binDir};${process.env["PATH"] ?? ""}`));
    expect(run.warnings, run.stderr).toBeDefined();
    expect(run.stderr).not.toContain("npx started this server");
    expect(run.warnings?.some((warning) => warning.startsWith("npx started this server"))).toBe(false);
  });
});
