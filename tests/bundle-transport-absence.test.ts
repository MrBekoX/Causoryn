/**
 * The shipped MCP server bundles carry the stdio transport only.
 *
 * The MCP SDK has HTTP adapters (`@modelcontextprotocol/express`, `/hono`, `/node`,
 * `/fastify`) built on express, hono, @hono/node-server, raw-body and cors, and its
 * `@modelcontextprotocol/server` package holds transport-neutral request handler code
 * (`createMcpHandler`, `PerRequestHTTPServerTransport`) that only runs when a host
 * wires it to a listener. None of the adapter packages and no `node:http`, `node:https`,
 * `node:http2`, `node:net`, `node:tls` or `node:dgram` import may reach a bundle that the
 * npm tarball or the Antigravity plugin ships: Causoryn is a local stdio server and never
 * listens on a socket. The handler names inside the SDK are allowed, since they do not
 * listen by themselves; the missing Node networking imports are the proof.
 *
 * Both bundle builds (packages/mcp-server/scripts/build-bundle.mjs and
 * packages/causoryn/scripts/build-package.mjs) run esbuild with `minify: false`, so
 * esbuild writes a `// <path>` comment before the code of every bundled module. The
 * bundled module set is read from those comments. Each bundle must also contain a
 * module it is known to need (sentinel), so a build that drops the comments fails here
 * instead of passing with an empty module list. A last case bundles synthetic stand-ins
 * for the HTTP adapter packages with the installed esbuild and checks that the same
 * reading flags them.
 *
 * The tree-sitter worker bundles (tree-sitter-worker.mjs) are covered by the second group below.
 *
 * The bundles are build outputs (dist/ is not committed). A bundle that is not built is
 * skipped; run `npm run build`, `npm run build:bundle --workspace packages/mcp-server`
 * and `npm run build:package --workspace packages/causoryn` to cover all of them.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MCP_SERVER_DIR = path.join(REPO_ROOT, "packages", "mcp-server");

/** Packages that exist only for HTTP serving (the SDK adapters and the libraries they use). */
const FORBIDDEN_PACKAGES = [
  "@modelcontextprotocol/express",
  "@modelcontextprotocol/hono",
  "@modelcontextprotocol/node",
  "@modelcontextprotocol/fastify",
  "hono",
  "@hono/node-server",
  "express",
  "express-rate-limit",
  "cors",
  "raw-body",
  "body-parser",
] as const;

/**
 * A static import (also a side-effect `import "node:net";`), dynamic import or require
 * (also esbuild's `__require`) of a Node module that opens a listener or a socket.
 */
const NODE_LISTENER_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|require\s*\(\s*)["'](?:node:)?(?:http2?|https|net|tls|dgram)["']/;
/** The module name inside an import line that `NODE_LISTENER_IMPORT` matched. */
const NODE_LISTENER_MODULE = /["'](?:node:)?(http2?|https|net|tls|dgram)["']/;
const NODE_LISTENER_MODULES = ["http", "https", "http2", "net", "tls", "dgram"] as const;

/** The stdio entry of the SDK server package: a fixed name, while its other modules carry hashed names. */
const SDK_STDIO_SERVER = "node_modules/@modelcontextprotocol/server/dist/stdio.mjs";

interface ShippedBundle {
  readonly relPath: string;
  /** A module path suffix the bundle must list, proving that the module comments are present. */
  readonly sentinel: string;
}

const SHIPPED_BUNDLES: readonly ShippedBundle[] = [
  { relPath: "packages/mcp-server/dist/mcp-server.mjs", sentinel: SDK_STDIO_SERVER },
  { relPath: "packages/mcp-server/dist/index-worker.mjs", sentinel: "src/index-worker-entry.ts" },
  { relPath: "packages/causoryn/dist/mcp-server.mjs", sentinel: SDK_STDIO_SERVER },
  { relPath: "packages/causoryn/dist/index-worker.mjs", sentinel: "src/index-worker-entry.ts" },
  { relPath: "integrations/antigravity/causoryn/scripts/mcp-server.mjs", sentinel: SDK_STDIO_SERVER },
];

/** esbuild's per-module comment: `// ../../node_modules/pkg/file.js`, `// src/stdio.ts`. */
const MODULE_PATH_COMMENT = /^\/\/ ((?:\.\.\/)*[\w@.-][^\s]*\.(?:[cm]?js|[cm]?ts|json))$/;

function bundledModulePaths(bundleText: string): string[] {
  const paths: string[] = [];
  for (const line of bundleText.split(/\r?\n/)) {
    const match = MODULE_PATH_COMMENT.exec(line);
    if (match?.[1] !== undefined) paths.push(match[1]);
  }
  return paths;
}

/** Every package a module path lies in, outermost first (`node_modules/a/node_modules/b/x.js` → a, b). */
function packagesOf(modulePath: string): string[] {
  return [...modulePath.matchAll(/node_modules\/((?:@[^/]+\/)?[^/]+)/g)].map((m) => m[1] ?? "");
}

interface TransportFindings {
  readonly forbiddenModules: string[];
  readonly httpImports: string[];
}

function findHttpTransport(bundleText: string): TransportFindings {
  const forbidden = new Set<string>(FORBIDDEN_PACKAGES);
  const forbiddenModules = bundledModulePaths(bundleText).filter((modulePath) =>
    packagesOf(modulePath).some((pkg) => forbidden.has(pkg)),
  );
  const httpImports = bundleText.split(/\r?\n/).filter((line) => NODE_LISTENER_IMPORT.test(line));
  return { forbiddenModules, httpImports };
}

/**
 * Other suites rebuild these bundles while this one runs (build-bundle.mjs writes
 * atomically, build-package.mjs does not), so a read is repeated until two reads agree.
 */
function readSettled(filePath: string): string {
  let previous = readFileSync(filePath, "utf8");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = readFileSync(filePath, "utf8");
    if (current === previous) return current;
    previous = current;
  }
  return previous;
}

/**
 * Resolves each forbidden package to a synthetic module that imports every Node listener
 * module the bundles must not carry. The adapter packages are not installed (that is the
 * point), so the probe cannot import the real ones.
 */
function syntheticAdapterPlugin(): Plugin {
  const names = [...FORBIDDEN_PACKAGES];
  return {
    name: "synthetic-http-adapters",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^[@\w]/ }, (args) =>
        names.includes(args.path as (typeof FORBIDDEN_PACKAGES)[number])
          ? { path: `/virtual/node_modules/${args.path}/dist/index.mjs`, namespace: "adapter-probe" }
          : undefined,
      );
      pluginBuild.onLoad({ filter: /.*/, namespace: "adapter-probe" }, () => ({
        contents: [
          'import http from "node:http";',
          'import https from "node:https";',
          'import http2 from "node:http2";',
          'import net from "node:net";',
          'import * as tls from "node:tls";',
          // esbuild drops an import nothing uses, so the side-effect form is checked on literal lines below.
          'export const listeners = [http, https, http2, net, tls, require("node:dgram")];',
        ].join("\n"),
        loader: "js",
      }));
    },
  };
}

describe("shipped MCP bundles contain no HTTP transport (SDK HTTP adapters, hono, express, node:http, node:https, node:http2, node:net, node:tls, node:dgram)", () => {
  for (const bundle of SHIPPED_BUNDLES) {
    const absPath = path.join(REPO_ROOT, ...bundle.relPath.split("/"));
    const built = existsSync(absPath);
    it.skipIf(!built)(
      `${bundle.relPath}${built ? "" : " (skipped: not built, see the file header for the build commands)"}`,
      () => {
        const text = readSettled(absPath);
        const modules = bundledModulePaths(text);
        expect(
          modules.some((modulePath) => modulePath.endsWith(bundle.sentinel)),
          `${bundle.relPath} must list ${bundle.sentinel} in its esbuild module comments (was it minified?)`,
        ).toBe(true);
        expect(findHttpTransport(text)).toEqual({ forbiddenModules: [], httpImports: [] });
      },
    );
  }

  it("matches every way to import a listener module, and no list of names inside a string", () => {
    for (const line of [
      'import "node:net";',
      "import 'tls';",
      'import http from "node:http";',
      'import { createServer } from "node:https";',
      'const net = await import("node:net");',
      'var tls = __require("node:tls");',
      'const dgram = require("dgram");',
      'import http2 from "node:http2";',
    ]) {
      expect(NODE_LISTENER_IMPORT.test(line), line).toBe(true);
    }
    for (const line of [
      'const names = ["http", "https", "net", "tls", "dgram"];',
      'const text = "http2 and net are listed here";',
      'import path from "node:path";',
      'import { Readable } from "node:stream";',
      'const url = "node:net is not imported";',
    ]) {
      expect(NODE_LISTENER_IMPORT.test(line), line).toBe(false);
    }
  });

  it("flags the SDK HTTP adapters and their libraries when a bundle does include them (detector check with the installed esbuild)", async () => {
    const result = await build({
      absWorkingDir: MCP_SERVER_DIR,
      stdin: {
        contents: [
          'export * as express from "@modelcontextprotocol/express";',
          'export * as hono from "@modelcontextprotocol/hono";',
          'export * as nodeAdapter from "@modelcontextprotocol/node";',
          'export * as honoLib from "hono";',
          'export * as honoServer from "@hono/node-server";',
          'export * as expressLib from "express";',
          'export * as rawBody from "raw-body";',
        ].join("\n"),
        resolveDir: MCP_SERVER_DIR,
        sourcefile: "http-transport-probe.ts",
        loader: "ts",
      },
      plugins: [syntheticAdapterPlugin()],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      write: false,
      minify: false,
      legalComments: "none",
      logLevel: "silent",
    });
    const text = result.outputFiles[0]?.text ?? "";
    const findings = findHttpTransport(text);
    const flaggedPackages = new Set(findings.forbiddenModules.flatMap(packagesOf));
    for (const pkg of [
      "@modelcontextprotocol/express",
      "@modelcontextprotocol/hono",
      "@modelcontextprotocol/node",
      "hono",
      "@hono/node-server",
      "express",
      "raw-body",
    ]) {
      expect(flaggedPackages.has(pkg), `${pkg} must be flagged`).toBe(true);
    }
    const importedModules = new Set(
      findings.httpImports.map((line) => NODE_LISTENER_MODULE.exec(line)?.[1]),
    );
    for (const nodeModule of NODE_LISTENER_MODULES) {
      expect(importedModules.has(nodeModule), `an import of node:${nodeModule} must be flagged`).toBe(true);
    }
  });
});

/*
 * The tree-sitter worker bundle (Java, Kotlin and PHP analysis) parses untrusted source, so it gets
 * the stricter reading: no networking or process-spawning module may be imported, and no call to
 * `fetch` may exist outside the web-tree-sitter runtime, whose browser-only loader branches contain
 * three of them. Those branches never run: the worker hands the runtime and every grammar over as
 * bytes (tests/tree-sitter-worker-protocol.test.ts replaces `fetch` with a tripwire while parsing).
 * The count is pinned, so a runtime upgrade that adds a call site has to be reviewed.
 */

/** Node modules the worker must never import (also under their `node:` names). */
const WORKER_BANNED_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(?\s*|require\s*\(\s*)["'](?:node:)?(?:http|https|http2|net|tls|dgram|dns|dns\/promises|child_process|worker_threads|cluster)["']/;

const WEB_TREE_SITTER_MODULE = "node_modules/web-tree-sitter/web-tree-sitter.js";
const WORKER_ENTRY_MODULE = "adapters/jvm-php/src/worker/main.ts";
/** `fetch(` call sites inside web-tree-sitter 0.27.2 (all in loader branches that need a browser). */
const WEB_TREE_SITTER_FETCH_SITES = 3;

const WORKER_BUNDLES: readonly ShippedBundle[] = [
  { relPath: "packages/mcp-server/dist/tree-sitter-worker.mjs", sentinel: WORKER_ENTRY_MODULE },
  { relPath: "packages/causoryn/dist/tree-sitter-worker.mjs", sentinel: WORKER_ENTRY_MODULE },
  { relPath: "integrations/antigravity/causoryn/scripts/tree-sitter-worker.mjs", sentinel: WORKER_ENTRY_MODULE },
];

interface WorkerNetworkFindings {
  readonly bannedImports: string[];
  /** The module (esbuild comment path) of every `fetch(` call, one entry per call. */
  readonly fetchModules: string[];
}

function findWorkerNetworkAccess(bundleText: string): WorkerNetworkFindings {
  const bannedImports: string[] = [];
  const fetchModules: string[] = [];
  let currentModule = "";
  for (const line of bundleText.split(/\r?\n/)) {
    const moduleMatch = MODULE_PATH_COMMENT.exec(line);
    if (moduleMatch?.[1] !== undefined) currentModule = moduleMatch[1];
    if (WORKER_BANNED_IMPORT.test(line)) bannedImports.push(line.trim());
    if (/\bfetch\s*\(/.test(line)) fetchModules.push(currentModule);
  }
  return { bannedImports, fetchModules };
}

describe("shipped tree-sitter worker bundles import no network or process module and call fetch only inside the runtime", () => {
  for (const bundle of WORKER_BUNDLES) {
    const absPath = path.join(REPO_ROOT, ...bundle.relPath.split("/"));
    const built = existsSync(absPath);
    it.skipIf(!built)(
      `${bundle.relPath}${built ? "" : " (skipped: not built, see the file header for the build commands)"}`,
      () => {
        const text = readSettled(absPath);
        const modules = bundledModulePaths(text);
        expect(modules, `${bundle.relPath} must list ${bundle.sentinel} (was it minified?)`).toContain(bundle.sentinel);
        expect(modules, "the runtime must be bundled in, not imported").toContain(WEB_TREE_SITTER_MODULE);
        const findings = findWorkerNetworkAccess(text);
        expect(findings.bannedImports).toEqual([]);
        expect(findings.fetchModules.filter((module) => module !== WEB_TREE_SITTER_MODULE)).toEqual([]);
        expect(findings.fetchModules).toHaveLength(WEB_TREE_SITTER_FETCH_SITES);
        expect(findHttpTransport(text)).toEqual({ forbiddenModules: [], httpImports: [] });
      },
    );
  }

  it("flags a networking import and a fetch call in the worker's own code (detector check)", () => {
    const synthetic = [
      `// ${WORKER_ENTRY_MODULE}`,
      'import https from "node:https";',
      'import { spawn } from "child_process";',
      'const dynamic = await import("node:net");',
      'import "node:dns";',
      "import 'node:http';",
      "const reply = await fetch(address);",
      `// ${WEB_TREE_SITTER_MODULE}`,
      "const loader = fetch(binaryFile);",
      "",
    ].join("\n");
    const findings = findWorkerNetworkAccess(synthetic);
    expect(findings.bannedImports).toHaveLength(5);
    expect(findings.fetchModules).toEqual([WORKER_ENTRY_MODULE, WEB_TREE_SITTER_MODULE]);
  });
});
