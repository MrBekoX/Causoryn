import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { locateWorker } from "../src/worker-locate.js";
import { makeTempDir, removeTempDirs } from "./helpers/stub-workers.js";

afterEach(removeTempDirs);

function touch(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "// bundle\n", "utf8");
  return file;
}

describe("locateWorker", () => {
  it("finds the packaged bundle next to the adapter code (production layout)", () => {
    const root = makeTempDir();
    const bundle = touch(path.join(root, "dist", "tree-sitter-worker.mjs"));
    mkdirSync(path.join(root, "dist", "tree-sitter"));
    const located = locateWorker({}, pathToFileURL(path.join(root, "dist", "index-worker.mjs")).href);
    expect(located).toEqual({ workerPath: bundle });
  });

  it("finds the development build from the source tree and from the compiled tree", () => {
    const root = makeTempDir();
    const bundle = touch(path.join(root, "native", "tree-sitter-worker", "dist", "worker.mjs"));
    for (const sub of ["src", "dist"]) {
      const module = path.join(root, "adapters", "jvm-php", sub, "worker-locate.js");
      expect(locateWorker({}, pathToFileURL(module).href)).toEqual({ workerPath: bundle });
    }
  });

  it("prefers the packaged bundle over a development build", () => {
    const root = makeTempDir();
    touch(path.join(root, "native", "tree-sitter-worker", "dist", "worker.mjs"));
    const packaged = touch(path.join(root, "dist", "tree-sitter-worker.mjs"));
    const located = locateWorker({}, pathToFileURL(path.join(root, "dist", "mcp-server.mjs")).href);
    expect(located).toEqual({ workerPath: packaged });
  });

  it("lets an explicit workerPath win and resolves it", () => {
    const root = makeTempDir();
    touch(path.join(root, "dist", "tree-sitter-worker.mjs"));
    const custom = touch(path.join(makeTempDir(), "custom.mjs"));
    const located = locateWorker({ workerPath: custom }, pathToFileURL(path.join(root, "dist", "x.mjs")).href);
    expect(located).toEqual({ workerPath: custom });
  });

  it("reports an explicit worker path that is missing, relative or a directory", () => {
    const root = makeTempDir();
    const module = pathToFileURL(path.join(root, "dist", "x.mjs")).href;
    expect(locateWorker({ workerPath: path.join(root, "nope.mjs") }, module)).toHaveProperty("detail");
    const relative = locateWorker({ workerPath: "dist/worker.mjs" }, module);
    expect("detail" in relative && relative.detail).toMatch(/absolute/);
    const directory = locateWorker({ workerPath: root }, module);
    expect("detail" in directory && directory.detail).toMatch(/regular file/);
  });

  it("reports no worker when neither layout has a bundle", () => {
    const root = makeTempDir();
    const located = locateWorker({}, pathToFileURL(path.join(root, "adapters", "jvm-php", "src", "x.js")).href);
    expect("detail" in located && located.detail).toMatch(/worker bundle was not found/);
  });

  it("accepts an assetsDir that is the tree-sitter directory next to the bundle", () => {
    const dir = makeTempDir();
    const bundle = touch(path.join(dir, "worker.mjs"));
    const located = locateWorker({ workerPath: bundle, assetsDir: path.join(dir, "tree-sitter") });
    expect(located).toEqual({ workerPath: bundle });
  });

  it("rejects an assetsDir elsewhere: the worker only reads the assets next to its bundle", () => {
    const dir = makeTempDir();
    const bundle = touch(path.join(dir, "worker.mjs"));
    const other = makeTempDir();
    const located = locateWorker({ workerPath: bundle, assetsDir: path.join(other, "tree-sitter") });
    expect("detail" in located && located.detail).toMatch(/next to the worker bundle/);
  });
});
