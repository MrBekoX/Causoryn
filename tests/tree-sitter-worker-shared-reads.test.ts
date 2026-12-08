/**
 * Who reads the shared, request-sized collections of the call resolution, and how each reader pays for it. A module that walks the imports of a file, the levels of a supertype graph, or the
 * declarations of one name does that work for the request, not for the call: it must charge the walk to the work budget, or keep the answer for the question, or take it from a helper that
 * does. The behaviour is proved by the scaling rows (`tree-sitter-worker-class-call-scaling.test.ts`: reads and charged steps, at two sizes of the structure and two numbers of calls); this
 * test makes a new reader visible. A module that starts to read one of the collections below fails here until it is listed with the way it pays, which is the question a reviewer asks.
 *
 * Each row names the readers (the files of the worker whose code mentions the collection) and the way they pay:
 * - `charged`: the file takes the steps of its walks from the work budget (`budget.charge(`);
 * - `memoized`: the file keeps the answer for the question (a `Map`, a `WeakMap`, `remember(`);
 * - `delegated`: the file passes the collection to a helper that is charged and kept (the helper is named);
 * - `output`: the file makes one edge for each element, so the response cap that stops the builder bounds it;
 * - `owner`: the file builds or hands out the collection (the walk is its callers').
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "adapters", "jvm-php", "src", "worker");

type How = "charged" | "memoized" | "delegated" | "output" | "owner";
interface Reader {
  readonly how: How;
  /** For `delegated`: the helper that the file calls with the collection. */
  readonly through?: string;
}

const CHARGED: Reader = { how: "charged" };
const MEMOIZED: Reader = { how: "memoized" };
const OWNER: Reader = { how: "owner" };

/** Collection (the member that hands it out or holds it) -> its readers, by path under `worker/`. */
const COLLECTIONS: Record<string, { readonly pattern: RegExp; readonly readers: Record<string, Reader> }> = {
  "imports on demand of a file (FileScope.wildcards)": {
    pattern: /\.wildcards\b/g,
    readers: {
      "common/import-tables.ts": OWNER,
      "common/java-names.ts": CHARGED,
      "common/resolve-calls.ts": CHARGED,
      "common/rivals.ts": CHARGED,
      "common/shadows.ts": CHARGED,
      "common/symbols.ts": OWNER,
      "common/type-binding.ts": CHARGED,
      "common/type-identity.ts": { how: "delegated", through: "otherUnseenStar(" },
      "java/spring-routes.ts": MEMOIZED,
      "java/tests.ts": { how: "delegated", through: "wildcards.has(" },
    },
  },
  "static imports on demand of a file (FileScope.staticWildcards)": {
    pattern: /\.staticWildcards\b/g,
    readers: {
      "common/field-doubts.ts": MEMOIZED,
      "common/import-tables.ts": OWNER,
      "common/java-names.ts": CHARGED,
      "common/resolve-calls.ts": CHARGED,
      "common/symbols.ts": OWNER,
    },
  },
  "levels of a supertype graph (Hierarchy.levels)": {
    pattern: /\.levels\(/g,
    readers: {
      "common/call-caps.ts": MEMOIZED,
      "common/field-doubts.ts": MEMOIZED,
      "common/graph-levels.ts": OWNER,
      "common/hierarchy.ts": CHARGED,
      "common/resolve-calls.ts": CHARGED,
      "common/rivals.ts": CHARGED,
      "common/shadows.ts": CHARGED,
    },
  },
  "supertype links of a type (Hierarchy.supertypesOf)": {
    pattern: /\.supertypesOf\(/g,
    readers: {
      "common/hierarchy.ts": OWNER,
      "common/lookup-order.ts": CHARGED,
      "common/runtime-validity.ts": MEMOIZED,
      "common/trait-users.ts": CHARGED,
    },
  },
  "declarations of one name (callables, extensions, properties, functions)": {
    pattern: /\.(?:callablesNamed|extensionsNamed|propertiesNamed|lookupFunctions)\(/g,
    readers: {
      "common/imports.ts": { how: "output" },
      "common/resolve-calls.ts": MEMOIZED,
      "common/rivals.ts": MEMOIZED,
      "common/shadows.ts": MEMOIZED,
      "common/unseen-imports.ts": MEMOIZED,
      "common/value-doubts.ts": { how: "delegated", through: ".length" },
    },
  },
  "files of a namespace (filesOfNamespace, filesDeclaringTopLevel)": {
    pattern: /\.(?:filesOfNamespace|filesDeclaringTopLevel)\(/g,
    readers: {
      "common/imports.ts": { how: "output" },
      "common/rivals.ts": MEMOIZED,
      "common/unseen-imports.ts": MEMOIZED,
    },
  },
  "members of a type (allMembersOf)": {
    pattern: /\.allMembersOf\(/g,
    readers: { "common/hierarchy.ts": MEMOIZED },
  },
};

function sourcesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const full = path.join(directory, name);
    return statSync(full).isDirectory() ? sourcesUnder(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/** The code of a file: comments are dropped, so a comment that names a collection is no reader. */
function codeOf(file: string): string {
  return readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
}

const SOURCES = new Map(sourcesUnder(WORKER).map((file) => [path.relative(WORKER, file).split(path.sep).join("/"), codeOf(file)]));

const PAYS: Record<How, (code: string, reader: Reader) => boolean> = {
  charged: (code) => code.includes("budget.charge("),
  memoized: (code) => /remember\(|[Mm]emo|new Map|new WeakMap/.test(code),
  delegated: (code, reader) => code.includes(reader.through ?? "\u0000"),
  output: (code) => code.includes("isStopped"),
  owner: () => true,
};

describe("the readers of the shared collections of the call resolution", () => {
  for (const [collection, { pattern, readers }] of Object.entries(COLLECTIONS)) {
    it(`${collection}: the files that read it are the listed ones, and each pays the way its row says`, () => {
      const actual = [...SOURCES].filter(([, code]) => new RegExp(pattern.source).test(code)).map(([file]) => file).sort();
      expect(actual).toEqual(Object.keys(readers).sort());
      for (const [file, reader] of Object.entries(readers)) {
        expect(PAYS[reader.how](SOURCES.get(file) ?? "", reader), `${file}: ${reader.how}${reader.through === undefined ? "" : ` through ${reader.through}`}`).toBe(true);
      }
    });
  }
});
