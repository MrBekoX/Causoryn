import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { MAX_WORKSPACE_MANIFESTS } from "../adapters/typescript/src/index.js";
import { EnvelopeSchema, createCausorynContext, createCausorynMcpServer } from "../packages/mcp-server/src/index.js";
import { buildRoslynWorkerBinary } from "./roslyn-worker-build.js";

/**
 * WP5 (gate 8), end to end: the history tools analyze a commit from its git
 * objects, and the build files the analyzers read (here the TypeScript
 * workspace package.json manifests) come from that commit too, never from the
 * working tree. The same commits compared in a repository whose working tree
 * matches them and in one whose working tree has other manifests give the same
 * result, and the cache stays valid only for the restore state it was made in.
 */

/**
 * The MCP client gives every request 60 s by default and fails it with
 * `MCP error -32001: Request timed out` after that, whatever the server is
 * doing. A history call that analyzes commits can legitimately run longer on a
 * loaded machine (the server's own deadlines are 120 s per analysis and 300 s
 * per call), so the tests give a call as long as the tests themselves have.
 */
const CALL_TIMEOUT_MS = 240_000;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

interface Repo {
  readonly root: string;
  readonly git: (...args: string[]) => string;
  readonly write: (relativePath: string, content: string) => void;
  readonly commit: (message: string, tag: string) => string;
}

function makeRepo(): Repo {
  const root = makeTempDir("causoryn-history-build-inputs-e2e-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: root, stdio: "pipe", encoding: "utf8" });
  const write = (relativePath: string, content: string): void => {
    const target = path.join(root, relativePath);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  };
  git("init", "-b", "main");
  git("config", "user.email", "fixture@causoryn.local");
  git("config", "user.name", "Causoryn Fixture");
  git("config", "commit.gpgsign", "false");
  const commit = (message: string, tag: string): string => {
    git("add", "-A");
    git("commit", "-m", message);
    git("tag", tag);
    return git("rev-parse", "HEAD").trim();
  };
  return { root, git, write, commit };
}

const ROOT_MANIFEST = JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] });
const LIB_MANIFEST = JSON.stringify({ name: "@acme/lib", version: "1.0.0", main: "src/index.ts", types: "src/index.ts" });
const APP_MANIFEST = JSON.stringify({ name: "@acme/app", version: "1.0.0" });
const LIB_SOURCE = 'export function libHello(): string {\n  return "hello";\n}\n';
const APP_BEFORE = 'export function run(): string {\n  return "standalone";\n}\n';
const APP_AFTER = 'import { libHello } from "@acme/lib";\n\nexport function run(): string {\n  return libHello();\n}\n';

/** base: the app does not use the library; head: it imports it through the workspace package name. */
function makeWorkspaceRepo(): Repo {
  const repo = makeRepo();
  repo.write("package.json", ROOT_MANIFEST);
  repo.write("packages/lib/package.json", LIB_MANIFEST);
  repo.write("packages/lib/src/index.ts", LIB_SOURCE);
  repo.write("packages/app/package.json", APP_MANIFEST);
  repo.write("packages/app/src/main.ts", APP_BEFORE);
  repo.commit("base", "base");
  repo.write("packages/app/src/main.ts", APP_AFTER);
  repo.commit("head", "head");
  return repo;
}

interface Session {
  readonly dataDir: string;
  readonly call: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

async function openSession(root: string): Promise<Session> {
  const dataDir = makeTempDir("causoryn-history-build-inputs-data-");
  const context = createCausorynContext(
    {
      workspaceId: "history-build-inputs",
      allowRoots: [root],
      autoIndex: false,
      storage: { dataDbPath: path.join(dataDir, "graph.sqlite") },
    },
    { logger: () => {} },
  );
  const server = createCausorynMcpServer(context, { toolProfile: "history" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "history-build-inputs-test", version: "0.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanups.push(() => {
    void client.close();
    void server.close();
    context.close();
  });
  return {
    dataDir,
    call: async (name, args) => {
      const result = (await client.callTool({ name, arguments: args }, undefined, {
        timeout: CALL_TIMEOUT_MS,
      })) as CallToolResult;
      const parsed = EnvelopeSchema.safeParse(result.structuredContent);
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? result.content)).toBe(true);
      const envelope = (parsed as { success: true; data: Record<string, unknown> }).data;
      expect(envelope.status, JSON.stringify(envelope)).not.toBe("error");
      return envelope;
    },
  };
}

interface EdgeLike {
  readonly kind: string;
  readonly from: { readonly qualifiedName: string };
  readonly to: { readonly qualifiedName: string };
}

function diffOf(envelope: Record<string, unknown>): { edges: { added: EdgeLike[] }; summary: Record<string, number> } {
  return (envelope.data as { diff: { edges: { added: EdgeLike[] }; summary: Record<string, number> } }).diff;
}

function edgeNames(edges: readonly EdgeLike[]): string[] {
  return edges.map((edge) => `${edge.kind} ${edge.from.qualifiedName} -> ${edge.to.qualifiedName}`).sort();
}

function cacheEntries(dataDir: string): string[] {
  const dir = path.join(dataDir, "history");
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).sort() : [];
}

describe("history tools read workspace manifests from the commit (TypeScript)", { timeout: 240_000 }, () => {
  it("links a workspace package import through the commit's manifest although the working tree's manifest differs", async () => {
    const clean = makeWorkspaceRepo();
    const dirty = makeWorkspaceRepo();
    // The working tree of `dirty` renames the library package and removes the app manifest (uncommitted).
    dirty.write("packages/lib/package.json", JSON.stringify({ name: "@acme/renamed", version: "9.9.9" }));
    rmSync(path.join(dirty.root, "packages", "app", "package.json"));
    expect(dirty.git("status", "--porcelain")).toContain("packages/lib/package.json");

    const cleanEnvelope = await (await openSession(clean.root)).call("causoryn_compare_architecture", {
      baseRef: "base",
      targetRef: "head",
    });
    const dirtyEnvelope = await (await openSession(dirty.root)).call("causoryn_compare_architecture", {
      baseRef: "base",
      targetRef: "head",
    });

    // The commit's manifests resolve `@acme/lib`: the call from run() to libHello() exists.
    const added = edgeNames(diffOf(cleanEnvelope).edges.added);
    expect(added).toContain("CALLS run -> libHello");
    // The renamed working-tree manifest changes nothing: the diffs are identical.
    expect(diffOf(dirtyEnvelope)).toEqual(diffOf(cleanEnvelope));
    // (the two repositories have different commit ids; the notes are otherwise identical)
    const withoutIds = (envelope: Record<string, unknown>): string[] =>
      (envelope.warnings as string[]).map((warning) => warning.replace(/\(commit [0-9a-f]{12}\)/, "(commit <id>)"));
    expect(withoutIds(dirtyEnvelope)).toEqual(withoutIds(cleanEnvelope));
    // A commit analysis never writes into the workspace.
    expect(dirty.git("status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual([
      " D packages/app/package.json",
      " M packages/lib/package.json",
    ]);
  });

  it("resolves the workspace package of a commit that has more manifests than the analyzers use, and says what was left out", async () => {
    // The smallest tree that is over the limit: the root, packages/app, packages/lib and enough apps/ manifests
    // for one more than the analyzers use. Every apps/ manifest sorts before packages/lib, so a plain path order
    // (the first 256) would keep all of apps/ and lose exactly the workspace package. The base commit has only the
    // three real manifests: it is cheap, and every manifest of the head commit costs one git read.
    const appManifests = MAX_WORKSPACE_MANIFESTS + 1 - 3;
    const repo = makeRepo();
    repo.write("package.json", ROOT_MANIFEST);
    repo.write("packages/lib/package.json", LIB_MANIFEST);
    repo.write("packages/lib/src/index.ts", LIB_SOURCE);
    repo.write("packages/app/package.json", APP_MANIFEST);
    repo.write("packages/app/src/main.ts", APP_BEFORE);
    repo.commit("base", "base");
    for (let index = 0; index < appManifests; index += 1) {
      repo.write(`apps/a${String(index).padStart(3, "0")}/package.json`, "{}");
    }
    repo.write("packages/app/src/main.ts", APP_AFTER);
    repo.commit("head", "head");

    const envelope = await (await openSession(repo.root)).call("causoryn_compare_architecture", {
      baseRef: "base",
      targetRef: "head",
    });
    expect(edgeNames(diffOf(envelope).edges.added)).toContain("CALLS run -> libHello");
    const headNote = (envelope.warnings as string[]).find((warning) => warning.startsWith("'head' (commit "));
    // `@acme/lib` resolves (an unresolved workspace import is an analyzer diagnostic: a partial analysis).
    expect(headNote).not.toContain("the analysis is partial");
    // One manifest over the limit: counted and named, never dropped silently (the last app, by depth and path).
    expect(headNote).toMatch(/build inputs: 1 package\.json file\(s\) were not used/);
    expect(headNote).toContain(`apps/a${String(appManifests - 1).padStart(3, "0")}/package.json`);
  });

  it("takes the module format of a source from the commit's package.json \"type\", not the working tree's", async () => {
    // `import.meta` in a CommonJS scope is an analyzer diagnostic under module nodenext (TS1470): the analysis is partial.
    // In an ES module scope it is not. The "type" of the commit's package.json decides, in both directions.
    const TSCONFIG = JSON.stringify({
      compilerOptions: { module: "nodenext", moduleResolution: "nodenext", target: "es2022", strict: true },
    });
    const BEFORE = 'export function run(): string {\n  return "standalone";\n}\n';
    const AFTER = 'export const where = import.meta.url;\n\nexport function run(): string {\n  return where;\n}\n';
    const build = (commitManifest: Record<string, unknown>): Repo => {
      const repo = makeRepo();
      repo.write("package.json", JSON.stringify(commitManifest));
      repo.write("tsconfig.json", TSCONFIG);
      repo.write("src/main.ts", BEFORE);
      repo.commit("base", "base");
      repo.write("src/main.ts", AFTER);
      repo.commit("head", "head");
      return repo;
    };
    const headNote = async (repo: Repo): Promise<string> => {
      const envelope = await (await openSession(repo.root)).call("causoryn_compare_architecture", {
        baseRef: "base",
        targetRef: "head",
      });
      return (envelope.warnings as string[]).find((warning) => warning.startsWith("'head' (commit ")) ?? "";
    };

    // The commit is an ES module package; the working tree's package.json is not (uncommitted).
    const esmCommit = build({ name: "root", private: true, type: "module" });
    esmCommit.write("package.json", JSON.stringify({ name: "root", private: true }));
    expect(esmCommit.git("status", "--porcelain")).toContain("package.json");
    expect(await headNote(esmCommit)).not.toContain("the analysis is partial");

    // The commit is a CommonJS package; the working tree's package.json says "module" (uncommitted).
    const cjsCommit = build({ name: "root", private: true });
    cjsCommit.write("package.json", JSON.stringify({ name: "root", private: true, type: "module" }));
    expect(cjsCommit.git("status", "--porcelain")).toContain("package.json");
    expect(await headNote(cjsCommit)).toContain("the analysis is partial");
  });

  it("keeps reading tsconfig path aliases from the commit (characterization: they come from the inventory)", async () => {
    const build = (): Repo => {
      const repo = makeRepo();
      repo.write("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": ["src/lib/*"] } } }));
      repo.write("src/lib/util.ts", 'export function helper(): string {\n  return "h";\n}\n');
      repo.write("src/app.ts", 'export function run(): string {\n  return "standalone";\n}\n');
      repo.commit("base", "base");
      repo.write("src/app.ts", 'import { helper } from "@lib/util";\n\nexport function run(): string {\n  return helper();\n}\n');
      repo.commit("head", "head");
      return repo;
    };
    const clean = build();
    const dirty = build();
    // The working tree of `dirty` has a tsconfig without the alias (uncommitted).
    dirty.write("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: "." } }));

    const args = { baseRef: "base", targetRef: "head" };
    const cleanEnvelope = await (await openSession(clean.root)).call("causoryn_compare_architecture", args);
    const dirtyEnvelope = await (await openSession(dirty.root)).call("causoryn_compare_architecture", args);
    expect(edgeNames(diffOf(cleanEnvelope).edges.added)).toContain("CALLS run -> helper");
    expect(diffOf(dirtyEnvelope)).toEqual(diffOf(cleanEnvelope));
  });

  it("states what comes from the commit and what does not in the envelope notes", async () => {
    const repo = makeWorkspaceRepo();
    const envelope = await (await openSession(repo.root)).call("causoryn_compare_architecture", {
      baseRef: "base",
      targetRef: "head",
    });
    const warnings = envelope.warnings as string[];
    const baseNote = warnings.find((warning) => warning.startsWith("'base' (commit "));
    expect(baseNote).toContain("source files and build files from the commit");
    expect(baseNote).toContain("NuGet restore outputs are used only when they match the commit's package references");
    expect(baseNote).not.toContain("project files and installed packages from the working tree");
  });

  it("serves the second call from the cache and keys the cache by the restore state of the working tree", async () => {
    const repo = makeWorkspaceRepo();
    const session = await openSession(repo.root);
    const args = { baseRef: "base", targetRef: "head" };
    const first = await session.call("causoryn_compare_architecture", args);
    const entries = cacheEntries(session.dataDir);
    expect(entries).toHaveLength(2);

    const second = await session.call("causoryn_compare_architecture", args);
    expect(diffOf(second)).toEqual(diffOf(first));
    expect((second.warnings as string[]).filter((warning) => warning.includes("served from the history cache"))).toHaveLength(2);
    expect(cacheEntries(session.dataDir)).toEqual(entries);
  });

  it("analyzes again after a restore changes the working tree's restore state (new cache key)", async () => {
    const repo = makeWorkspaceRepo();
    const session = await openSession(repo.root);
    const args = { baseRef: "base", targetRef: "head" };
    await session.call("causoryn_compare_architecture", args);
    const before = cacheEntries(session.dataDir);
    expect(before).toHaveLength(2);

    // A restore output appears (untracked, as `dotnet restore` leaves it): another restore state.
    mkdirSync(path.join(repo.root, "tools", "obj"), { recursive: true });
    writeFileSync(path.join(repo.root, "tools", "obj", "project.assets.json"), '{"version":3}\n', "utf8");

    const again = await session.call("causoryn_compare_architecture", args);
    expect((again.warnings as string[]).some((warning) => warning.includes("served from the history cache"))).toBe(false);
    const after = cacheEntries(session.dataDir);
    expect(after).toHaveLength(4);
    expect(before.every((name) => after.includes(name))).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Go: go.mod comes from the commit (characterization)                 */
/* ------------------------------------------------------------------ */

// Go missing is the only legitimate skip (the same rule as the other live Go suites).
const goReady = spawnSync(process.env["CAUSORYN_GO_BINARY"]?.trim() || "go", ["version"], { encoding: "utf8", shell: false }).status === 0;

describe.skipIf(!goReady)("history tools read go.mod from the commit (Go)", { timeout: 240_000 }, () => {
  const UTIL = (name: string): string => `package util\n\nfunc Format() string { return "${name}" }\n`;
  const MAIN_BEFORE = 'package main\n\nfunc main() {\n}\n';
  const MAIN_AFTER = 'package main\n\nimport "example.com/demo/a/util"\n\nfunc main() {\n\tutil.Format()\n}\n';

  /** Two packages named util: only the module path in go.mod tells which one `example.com/demo/a/util` is. */
  function makeGoRepo(): Repo {
    const repo = makeRepo();
    repo.write("go.mod", "module example.com/demo\n\ngo 1.22\n");
    repo.write("a/util/util.go", UTIL("a"));
    repo.write("b/util/util.go", UTIL("b"));
    repo.write("cmd/app/main.go", MAIN_BEFORE);
    repo.commit("base", "base");
    repo.write("cmd/app/main.go", MAIN_AFTER);
    repo.commit("head", "head");
    return repo;
  }

  it("resolves a module-path import through the commit's go.mod although the working tree's go.mod differs", async () => {
    const clean = makeGoRepo();
    const dirty = makeGoRepo();
    // The working tree of `dirty` is another module (uncommitted).
    dirty.write("go.mod", "module example.com/other\n\ngo 1.22\n");
    expect(dirty.git("status", "--porcelain")).toContain("go.mod");

    const args = { baseRef: "base", targetRef: "head" };
    const cleanEnvelope = await (await openSession(clean.root)).call("causoryn_compare_architecture", args);
    const dirtyEnvelope = await (await openSession(dirty.root)).call("causoryn_compare_architecture", args);

    const added = diffOf(cleanEnvelope).edges.added;
    const call = added.find((edge) => edge.kind === "CALLS" && edge.to.qualifiedName === "util.Format");
    expect(call, JSON.stringify(edgeNames(added))).toBeDefined();
    // Verified, not heuristic: the module path of the commit's go.mod makes the import exact.
    expect(call).toMatchObject({ targetResolution: "verified" });
    expect(JSON.stringify(call)).toContain("a/util/util.go");
    expect(JSON.stringify(call)).not.toContain("b/util/util.go");
    // The renamed working-tree module changes nothing.
    expect(diffOf(dirtyEnvelope)).toEqual(diffOf(cleanEnvelope));
  });
});

/* ------------------------------------------------------------------ */
/* C#: the restore outputs of the working tree versus the commit        */
/* ------------------------------------------------------------------ */

// dotnet missing is the only legitimate skip (the same rule as the other live C# suites).
const dotnetReady = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;

const APP_CSPROJ = '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n';
const GREETER_V1 = 'namespace Demo\n{\n    public class Greeter\n    {\n        public string Hello() { return "hi"; }\n    }\n}\n';
const GREETER_V2 =
  'namespace Demo\n{\n    public class Greeter\n    {\n        public string Hello() { return "hi"; }\n\n        public string Bye() { return "bye"; }\n    }\n}\n';

/** A restore output that claims Newtonsoft.Json was restored for app/app.csproj, which the commit does not reference. */
function foreignRestoreOutput(root: string): string {
  const projectPath = path.join(root, "app", "app.csproj");
  return JSON.stringify({
    version: 3,
    targets: { "net10.0": {} },
    libraries: {},
    packageFolders: {},
    project: {
      version: "1.0.0",
      restore: {
        projectUniqueName: projectPath,
        projectName: "app",
        projectPath,
        projectStyle: "PackageReference",
        frameworks: { "net10.0": { targetAlias: "net10.0", projectReferences: {} } },
      },
      frameworks: {
        "net10.0": {
          targetAlias: "net10.0",
          dependencies: { "Newtonsoft.Json": { target: "Package", version: "[13.0.3, )" } },
        },
      },
    },
  });
}

describe.skipIf(!dotnetReady)("history tools verify restore outputs against the commit (C#)", { timeout: 360_000 }, () => {
  beforeAll(() => {
    const build = buildRoslynWorkerBinary();
    if (build.status !== 0) {
      throw new Error(`the Roslyn worker did not build (exit ${String(build.status)}): ${build.stdout.slice(-400)}`);
    }
  }, 360_000);

  function makeCSharpRepo(): Repo {
    const repo = makeRepo();
    repo.write("app/app.csproj", APP_CSPROJ);
    repo.write("app/Greeter.cs", GREETER_V1);
    repo.commit("base", "base");
    repo.write("app/Greeter.cs", GREETER_V2);
    repo.commit("head", "head");
    return repo;
  }

  it("analyzes the commit's C# sources and tells that a restore output of the working tree was not used", async () => {
    const repo = makeCSharpRepo();
    // `dotnet restore` was run on a different version of the project (untracked output, not in either commit).
    repo.write("app/obj/project.assets.json", foreignRestoreOutput(repo.root));
    const session = await openSession(repo.root);

    const first = await session.call("causoryn_compare_architecture", { baseRef: "base", targetRef: "head" });
    const added = (first.data as { diff: { added: Array<{ node: { qualifiedName: string } }> } }).diff.added;
    expect(added.map((change) => change.node.qualifiedName).some((name) => name.endsWith("Bye"))).toBe(true);

    const warnings = first.warnings as string[];
    const headNote = warnings.find((warning) => warning.startsWith("'head' (commit "));
    expect(headNote).toContain("build inputs: app/obj/project.assets.json was not used: its package references differ from the commit's");
    expect(headNote).toContain("Newtonsoft.Json was restored (13.0.3) but is not declared");
    // No machine path in an envelope note.
    expect(headNote).not.toContain(repo.root);
    expect(headNote).not.toContain(os.tmpdir());

    // A second call is served from the cache with the same degradation notes.
    const second = await session.call("causoryn_compare_architecture", { baseRef: "base", targetRef: "head" });
    const cachedNote = (second.warnings as string[]).find((warning) => warning.startsWith("'head' (commit "));
    expect(cachedNote).toContain("served from the history cache");
    expect(cachedNote).toContain("build inputs: app/obj/project.assets.json was not used");
    expect(second.data).toEqual(first.data);
  });

  it("gives no build input note when the working tree has no restore output", async () => {
    const repo = makeCSharpRepo();
    const session = await openSession(repo.root);
    const envelope = await session.call("causoryn_compare_architecture", { baseRef: "base", targetRef: "head" });
    expect((envelope.warnings as string[]).some((warning) => warning.includes("build inputs:"))).toBe(false);
  });
});
