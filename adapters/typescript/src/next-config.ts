/**
 * The `basePath` of a Next.js application. Next.js 16 prefixes every route of the application with `basePath`
 * (`next/dist/server/config.js`: it must be a string; `''` is no prefix; otherwise it starts with `/`, is not `/` and does not
 * end with `/`, else the configuration throws and the application does not start). The configuration is the file
 * `next.config.js`, `.mjs`, `.ts` or `.mts` of the project root (`shared/lib/constants.js` `CONFIG_FILES`, the first one that
 * exists). The worker reads it only where it exports an object literal; a function, a wrapper call, a spread that may set the
 * key, a computed value or an invalid value leaves the prefix unknown, so no path of the application is proven.
 */

import { lazySlot, type AnalysisContext } from "./analyzer-graph.js";
import { exportedConfigObject, objectLiteralConfig } from "./test-config-objects.js";

export type NextBasePath =
  | { readonly kind: "prefix"; readonly prefix: string }
  | { readonly kind: "unreadable"; readonly reason: string };

const CONFIG_FILES = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.mts"];
const IGNORED_CONFIG_FILES = ["next.config.cjs", "next.config.cts"];

function joinPrefix(projectRoot: string, fileName: string): string {
  return projectRoot === "" ? fileName : `${projectRoot}/${fileName}`;
}

function readBasePath(context: AnalysisContext, projectRoot: string): NextBasePath {
  const name = CONFIG_FILES.map((candidate) => joinPrefix(projectRoot, candidate)).find((candidate) =>
    context.entryByRelativePath.has(candidate),
  );
  if (name === undefined) {
    const ignored = IGNORED_CONFIG_FILES.map((candidate) => joinPrefix(projectRoot, candidate)).find((candidate) =>
      context.entryByRelativePath.has(candidate),
    );
    return ignored === undefined ? { kind: "prefix", prefix: "" } : { kind: "unreadable", reason: `${ignored} is not a configuration file name Next.js 16 loads` };
  }
  const entry = context.entryByRelativePath.get(name);
  if (entry === undefined) return { kind: "prefix", prefix: "" };
  const object = exportedConfigObject(entry.content, name);
  if (object === "unreadable") return { kind: "unreadable", reason: `${name} does not export a plain object` };
  const config = objectLiteralConfig(object);
  if (config.spreads && config.spreadNote !== "spreads another object") return { kind: "unreadable", reason: `${name} ${config.spreadNote}` };
  const option = config.option("basePath");
  if (option.kind === "absent") return { kind: "prefix", prefix: "" };
  if (option.kind === "unreadable") return { kind: "unreadable", reason: `${name} sets a basePath that is not a string literal, spreads an object that may set it, or changes it after the literal` };
  const value = option.value;
  if (typeof value !== "string") return { kind: "unreadable", reason: `${name} sets a basePath that is not a string` };
  if (value === "") return { kind: "prefix", prefix: "" };
  if (!value.startsWith("/") || value === "/" || value.endsWith("/")) return { kind: "unreadable", reason: `${name} sets a basePath that Next.js rejects` };
  return { kind: "prefix", prefix: value };
}

/** The base path of the Next.js configuration under `projectRoot` (`""` for workspace root), cached per root. */
export function nextBasePathOf(context: AnalysisContext, projectRoot = ""): NextBasePath {
  const cache = lazySlot(context, "nextBasePathByRoot", () => new Map<string, NextBasePath>());
  const known = cache.get(projectRoot);
  if (known !== undefined) return known;
  const resolved = readBasePath(context, projectRoot);
  cache.set(projectRoot, resolved);
  return resolved;
}
