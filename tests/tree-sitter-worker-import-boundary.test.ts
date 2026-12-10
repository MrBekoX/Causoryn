/**
 * The tree-sitter worker code (adapters/jvm-php/src/worker/**) is the part that parses untrusted
 * source. It may import only Node built-ins that do no networking or process spawning, web-tree-sitter
 * and its own files; it must not import any @causoryn/* package, so the host and the worker share a JSON
 * protocol and nothing else. These tests lint virtual files to prove the eslint rule fires.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const eslint = new ESLint({
  cwd: REPO_ROOT,
  overrideConfigFile: path.join(REPO_ROOT, "eslint.config.js"),
});

async function lintVirtual(relPath: string, code: string) {
  const results = await eslint.lintText(code, {
    filePath: path.join(REPO_ROOT, ...relPath.split("/")),
  });
  return results[0]?.messages ?? [];
}

const WORKER_FILE = "adapters/jvm-php/src/worker/__fake.ts";

const FORBIDDEN_IMPORTS = [
  "@causoryn/domain",
  "@causoryn/sidecar-ipc",
  "@causoryn/workspace",
  "node:net",
  "node:http",
  "node:https",
  "node:http2",
  "node:dns",
  "node:dns/promises",
  "node:tls",
  "node:dgram",
  "node:child_process",
  "node:worker_threads",
  "net",
  "http",
  "https",
  "dns",
  "tls",
  "dgram",
  "child_process",
  "worker_threads",
];

const ALLOWED_IMPORTS = [
  "node:fs",
  "node:fs/promises",
  "node:path",
  "node:crypto",
  "node:url",
  "node:process",
  "node:stream",
  "node:readline",
  "web-tree-sitter",
  "./sibling.js",
];

describe("adapters/jvm-php worker import boundary", () => {
  // The first lint of a run loads the TypeScript parser, which can take long on a cold disk.
  beforeAll(async () => {
    await lintVirtual(WORKER_FILE, "export const warm = 1;\n");
  }, 120_000);

  it.each(FORBIDDEN_IMPORTS)("rejects a static import of %s", async (specifier) => {
    const messages = await lintVirtual(WORKER_FILE, `import * as dep from "${specifier}";\nexport const x = dep;\n`);
    expect(messages.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);
  });

  it.each(["@causoryn/domain", "node:net", "node:child_process"])(
    "rejects a dynamic import() of %s",
    async (specifier) => {
      const messages = await lintVirtual(WORKER_FILE, `export const x = import("${specifier}");\n`);
      expect(messages.some((m) => m.ruleId === "no-restricted-syntax")).toBe(true);
    },
  );

  it("rejects require()", async () => {
    const messages = await lintVirtual(WORKER_FILE, `declare const require: (name: string) => unknown;\nexport const x = require("node:net");\n`);
    expect(messages.some((m) => m.ruleId === "no-restricted-syntax")).toBe(true);
  });

  it("rejects deep imports into other packages", async () => {
    const messages = await lintVirtual(WORKER_FILE, `import { x } from "@causoryn/domain/src/index";\nexport const y = x;\n`);
    expect(messages.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);
  });

  it.each(ALLOWED_IMPORTS)("allows %s", async (specifier) => {
    const messages = await lintVirtual(WORKER_FILE, `import * as dep from "${specifier}";\nexport const x = dep;\n`);
    expect(messages.filter((m) => m.ruleId === "no-restricted-imports" || m.ruleId === "no-restricted-syntax")).toEqual([]);
  });

  it("applies to nested worker directories", async () => {
    const messages = await lintVirtual(
      "adapters/jvm-php/src/worker/java/__fake.ts",
      'import { x } from "@causoryn/domain";\nexport const y = x;\n',
    );
    expect(messages.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);
  });

  it("leaves the host side of the adapter free to import @causoryn/domain and @causoryn/sidecar-ipc", async () => {
    for (const specifier of ["@causoryn/domain", "@causoryn/sidecar-ipc"]) {
      const messages = await lintVirtual(
        "adapters/jvm-php/src/__fake.ts",
        `import * as dep from "${specifier}";\nexport const x = dep;\n`,
      );
      expect(messages.filter((m) => m.ruleId === "no-restricted-imports"), specifier).toEqual([]);
    }
  });

  it("keeps the host-side restrictions that every adapter has", async () => {
    const messages = await lintVirtual(
      "adapters/jvm-php/src/__fake.ts",
      'import { x } from "@causoryn/indexing";\nexport const y = x;\n',
    );
    expect(messages.some((m) => m.ruleId === "no-restricted-imports")).toBe(true);
  });
});
