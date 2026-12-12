/**
 * Who reads the shared, request-sized collections of the call resolution, and how each reader pays for it. A module that walks the imports of a file, the levels of a supertype graph, or the
 * declarations of one name does that work for the request, not for the call: it must charge the walk to the work budget, or keep the answer for the question, or take it from a helper that
 * does. The behaviour is proved by the scaling rows (`tree-sitter-worker-class-call-scaling.test.ts`: reads and charged steps, at two sizes of the structure and two numbers of calls); this
 * test makes a new reader visible. A module that starts to read one of the collections below fails here until it is listed with the way it pays, which is the question a reviewer asks.
 *
 * Each row names the readers (the files of the worker whose code mentions the collection) and the way they pay. The way is checked for each place that reads the collection, not for the file: the
 * function (or method) that holds the read has to show it, so a new uncharged walk in a file that pays elsewhere fails here:
 * - `charged`: the function takes the steps of its walks from the work budget (`budget.charge(`);
 * - `memoized`: the function keeps the answer for the question (`remember(`, a memo, or a table it fills with `has(` and `set(`);
 * - `delegated`: the function passes the collection to a helper that is charged and kept (the helper is named, and it is checked), or reads one element or the length of a kept collection (the text is
 *   named: `.length`, `[0]`). A text that names no helper is checked for each read itself, not for the function: the call that matched has to be followed directly by `.length` or `[0]`, or be
 *   assigned to a variable that the function reads only that way, so a function that also walks the collection fails;
 * - `output`: the function makes one edge for each element, so the response cap that stops the builder bounds it;
 * - `owner`: the function builds or hands out the collection, or a function that the walks call once for each type they charge (the walk is its callers').
 * A function that holds a read pays when its own text shows the way, or when every function of the file that calls it does (a helper under a charged or memoized caller is bounded by that caller,
 * through at most `MAX_CALLERS_UP` calls). A function that no function of its file calls (an entry the other files call), or that pays another way than its file does, is listed under `sites`,
 * by the name of the function.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "adapters", "jvm-php", "src", "worker");

type How = "charged" | "memoized" | "delegated" | "output" | "consumer" | "owner";
interface Reader {
  readonly how: How;
  /** For `delegated`: the helper that the function calls with the collection. */
  readonly through?: string;
  /** The functions of the file that pay another way than the file does, by name (`Class.method` for a method). */
  readonly sites?: Readonly<Record<string, Reader>>;
}

const CHARGED: Reader = { how: "charged" };
const MEMOIZED: Reader = { how: "memoized" };
const OWNER: Reader = { how: "owner" };

/** Collection (the member that hands it out or holds it) -> its readers, by path under `worker/`. */
const COLLECTIONS: Record<string, { readonly pattern: RegExp; readonly readers: Record<string, Reader> }> = {
  "the files of the request (SymbolIndex.files)": {
    pattern: /\b(?:index|this)\.files\b(?!\()/g,
    readers: {
      "assemble.ts": { how: "output" },
      "common/concrete-subtypes.ts": CHARGED,
      "common/derived-tests.ts": CHARGED,
      "common/field-doubts.ts": MEMOIZED,
      "common/heritage-edges.ts": { how: "output" },
      "common/imports.ts": { how: "output" },
      "common/inherited-specs.ts": CHARGED,
      "common/jaxrs-handlers.ts": CHARGED,
      // `anyDeclares` is one pass over the declarations of the request, paid from the work budget; `concreteClasses` is the walk that the request deadline ends (`shouldStop`).
      "common/php-inherited.ts": { how: "consumer" },
      "common/php-levels.ts": CHARGED,
      "common/resolve-calls.ts": { how: "consumer" },
      "common/routes.ts": { how: "output" },
      "common/spring-handlers.ts": CHARGED,
      "common/spring-mappings.ts": MEMOIZED,
      "common/symbols.ts": OWNER,
      "common/testng-ignore.ts": MEMOIZED,
      "common/tests.ts": { how: "consumer" },
      "common/trait-users.ts": MEMOIZED,
      "common/virtual-dispatch.ts": CHARGED,
    },
  },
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
      "common/annotation-evidence.ts": { how: "delegated", through: "importIndex(" },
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
      "common/resolve-calls.ts": { ...CHARGED, sites: { "CallResolver.resolveConstruct": { how: "delegated", through: ".levels(owner, false)[0]" } } },
      "common/rivals.ts": { ...CHARGED, sites: { "Rivals.explicitTypes": { how: "delegated", through: ".levels(owner, false)[0]" } } },
      "common/shadows.ts": CHARGED,
    },
  },
  "supertype links of a type (Hierarchy.supertypesOf)": {
    pattern: /\.supertypesOf\(/g,
    readers: {
      "common/concrete-subtypes.ts": CHARGED,
      "common/hierarchy.ts": OWNER,
      "common/jaxrs-handlers.ts": CHARGED,
      // `inheritedAccess` charges each type it climbs through, for the visibility that an override takes from the member it overrides.
      "common/jvm-names.ts": CHARGED,
      "common/lookup-order.ts": { ...CHARGED, sites: { "OrderedSearch.walk": { how: "delegated", through: "this.distinct(" }, "OrderedSearch.interfaces": { how: "delegated", through: "this.distinct(" } } },
      // `build` and `addTraits` charge each type they put among the levels of a class; `inheritsAny` charges the question it asks of each class (the links are kept by `supertypesOf`).
      "common/php-levels.ts": CHARGED,
      // The links of the classes between an attribute and `Route`: asked once for each attribute usage (the answer is kept in `answers`).
      "common/php-route-attributes.ts": MEMOIZED,
      "common/runtime-validity.ts": MEMOIZED,
      "common/spring-handlers.ts": CHARGED,
      // `closureOf` charges each type it puts into the closure of a test class (the closure is kept for the class).
      "common/test-inheritance.ts": CHARGED,
      "common/trait-users.ts": CHARGED,
      "common/virtual-dispatch.ts": CHARGED,
    },
  },
  "declarations of one name (callables, extensions, properties, functions)": {
    pattern: /\.(?:callablesNamed|extensionsNamed|propertiesNamed|lookupFunctions)\(/g,
    readers: {
      "common/imports.ts": { how: "output" },
      "common/resolve-calls.ts": MEMOIZED,
      "common/rivals.ts": MEMOIZED,
      "common/shadows.ts": MEMOIZED,
      "common/unseen-imports.ts": { how: "delegated", through: ".length" },
      "common/value-doubts.ts": { how: "delegated", through: ".length" },
    },
  },
  "files of a namespace (filesOfNamespace, filesDeclaringTopLevel)": {
    pattern: /\.(?:filesOfNamespace|filesDeclaringTopLevel)\(/g,
    readers: {
      "common/imports.ts": { how: "output" },
      "common/rivals.ts": MEMOIZED,
      "common/unseen-imports.ts": { how: "delegated", through: ".length" },
    },
  },
  "types that declare a member of one name (typesDeclaring)": {
    pattern: /\.typesDeclaring\(/g,
    readers: {
      // `declaringFor` hands the row to the search of the language (`OrderedSearch`), which charges what it walks of it.
      "common/hierarchy.ts": { ...MEMOIZED, sites: { "Hierarchy.declaringFor": OWNER } },
      "common/parent-bodies.ts": MEMOIZED,
      "common/trait-users.ts": CHARGED,
    },
  },
  "the table row of the types that declare a name (DeclaringTypes.list, ids, keys)": {
    pattern: /\bdeclaring\.(?:list|ids|keys)\b/g,
    readers: {
      "common/hierarchy.ts": MEMOIZED,
      "common/lookup-order.ts": CHARGED,
      "common/parent-bodies.ts": MEMOIZED,
      "common/trait-users.ts": CHARGED,
    },
  },
  "members of one type with one name (membersOf, memberTypesNamed)": {
    pattern: /\.(?:membersOf|memberTypesNamed)\(/g,
    readers: {
      // The members of a class that the file declares twice are read once for the file, the class, the name and the arity (kept in `paths`).
      "common/call-caps.ts": MEMOIZED,
      // The collector is a function that a walk calls once for each type it visits, and every walk that calls it charges each type (`OrderedSearch.distinct`, `buildShared`).
      "common/hierarchy.ts": { ...MEMOIZED, sites: { "Hierarchy.memberCollector": OWNER } },
      // Java inherited member-type lookup charges each visited supertype against the work budget.
      "common/inherited-member-types.ts": CHARGED,
      // The members that an override may override, one read for each supertype `inheritedAccess` climbs through (each type is charged).
      "common/jvm-names.ts": CHARGED,
      "common/member-types.ts": OWNER,
      "common/symbols.ts": OWNER,
      // The constructor of an attribute class: one read of the members named `__construct` of each class between the attribute and `Route` (`readClass`, kept in `answers`).
      "common/php-route-attributes.ts": CHARGED,
      // The binding of a name asks it once for the name (`tree-sitter-worker-class-call-scaling.test.ts`, the row of the member type probes).
      "common/type-identity.ts": { how: "delegated", through: ".length" },
      // Virtual-dispatch override lookup is memoized per (type, method, arity) and charges each scanned subtype.
      "common/virtual-dispatch.ts": MEMOIZED,
    },
  },
  "members of a type (allMembersOf)": {
    pattern: /\.allMembersOf\(/g,
    // `methodsOf` groups the methods of a type once for the request.
    readers: { "common/hierarchy.ts": MEMOIZED, "common/php-levels.ts": MEMOIZED },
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

/** A function of a file that holds a read: its name, the first read and its text. */
interface Site {
  readonly unit: string;
  /** The line of the first read in the function, as written. */
  readonly read: string;
  readonly text: string;
}

const FUNCTION_LIKE = new Set([ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.Constructor, ts.SyntaxKind.GetAccessor, ts.SyntaxKind.SetAccessor, ts.SyntaxKind.ArrowFunction, ts.SyntaxKind.FunctionExpression]);

/** The name of a function-like node: `name`, or `Class.name` for a member of a class; an unnamed function takes the name of the variable it is assigned to. */
function unitName(node: ts.Node): string {
  const own = (node as { name?: ts.Node }).name;
  const name = own !== undefined && ts.isIdentifier(own) ? own.text : undefined;
  const owner = node.parent !== undefined && ts.isClassLike(node.parent) && node.parent.name !== undefined ? `${node.parent.name.text}.` : "";
  if (name !== undefined) return `${owner}${name}`;
  const variable = node.parent;
  return variable !== undefined && ts.isVariableDeclaration(variable) && ts.isIdentifier(variable.name) ? variable.name.text : "(anonymous)";
}

/** The text of `node` as code: printed without its comments, so a word in a comment (`// not memoized`) proves nothing. */
function codeText(node: ts.Node, source: ts.SourceFile): string {
  return ts.createPrinter({ removeComments: true }).printNode(ts.EmitHint.Unspecified, node, source);
}

/** The outermost functions of a file (a callback inside a method is part of the method: the method is what pays for the walk it makes), each with its text. */
function unitsOf(source: ts.SourceFile): Map<string, { readonly node: ts.Node; readonly text: string }> {
  const units = new Map<string, { readonly node: ts.Node; readonly text: string }>();
  const visit = (node: ts.Node): void => {
    if (FUNCTION_LIKE.has(node.kind)) {
      units.set(unitName(node), { node, text: codeText(node, source) });
      return;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return units;
}

/**
 * The places of `code` that match `pattern`, each with the outermost function that holds it. A read outside any function (a field initializer) is a site named `(module)`, whose text is the
 * statement.
 */
function sitesOf(source: ts.SourceFile, code: string, pattern: RegExp): Site[] {
  const units = unitsOf(source);
  const found = new Map<string, Site>();
  for (const match of code.matchAll(new RegExp(pattern.source, "g"))) {
    const at = match.index ?? 0;
    const unit = [...units.entries()].find(([, { node }]) => at >= node.getStart(source) && at < node.getEnd());
    const name = unit === undefined ? "(module)" : unit[0];
    if (!found.has(name)) found.set(name, { unit: name, read: (code.slice(code.lastIndexOf("\n", at) + 1, code.indexOf("\n", at) < 0 ? undefined : code.indexOf("\n", at))).trim().slice(0, 110), text: unit === undefined ? codeText(findNode(source, at), source) : unit[1].text });
  }
  return [...found.values()];
}

/** The innermost node of `source` that holds `position`. */
function findNode(source: ts.SourceFile, position: number): ts.Node {
  let best: ts.Node = source;
  const visit = (node: ts.Node): void => {
    if (position >= node.getStart(source) && position < node.getEnd()) {
      best = node;
      ts.forEachChild(node, visit);
    }
  };
  ts.forEachChild(source, visit);
  return best;
}

const PAYS: Record<How, (text: string, reader: Reader) => boolean> = {
  charged: (text) => text.includes("budget.charge("),
  // A memo is written: `remember(`, or a `get` or `has` followed by a `set` of the same map (the receiver of the `set` is the one of the `get`: a back-reference). A word (`memo`, `MAX_PROPERTY_MEMO`) is no memo.
  memoized: (text) => /remember\(|(\b[\w.]+)\.(?:has|get)\([^)]*\)[\s\S]*\1\.set\(/.test(text),
  delegated: (text, reader) => text.includes(reader.through ?? "\u0000"),
  output: (text) => text.includes("isStopped"),
  // The walk is the outer loop of a request: it ends when the one that asked for it says so (`visit` returns false, `shouldStop()` is true), so it costs the calls it was asked to make.
  consumer: (text) => /\bshouldStop\(\)|\bif \(!visit\(/.test(text),
  owner: () => true,
};

/** When `through` names a function of the file (`this.distinct(`, `importIndex(`), that function itself charges the work budget or keeps its answer; any other text (`.length`, `[0]`) names a read that costs nothing. */
function helperPays(units: ReadonlyMap<string, { readonly text: string }>, through: string): boolean {
  const name = /(\w+)\($/.exec(through)?.[1];
  const helper = name === undefined ? undefined : [...units].find(([unit]) => unit === name || unit.endsWith(`.${name}`));
  return helper === undefined || PAYS.charged(helper[1].text, { how: "charged" }) || PAYS.memoized(helper[1].text, { how: "memoized" });
}

/** How many calls up a helper looks for the function that pays for it. */
const MAX_CALLERS_UP = 4;

/**
 * Whether the function `unit` pays the way `reader` says: its own text shows it (a charge or a memo pays for either row, a walk that is charged or kept is bounded), or, for those two, every
 * function of the file that calls it pays. A function that nothing in the file calls has no caller to pay for it and has to show the way itself.
 */
function pays(units: ReadonlyMap<string, { readonly text: string }>, unit: string, reader: Reader, up: number, path: readonly string[] = []): boolean {
  const text = units.get(unit)?.text ?? "";
  if (reader.how === "delegated") return PAYS.delegated(text, reader) && helperPays(units, reader.through ?? "");
  if (PAYS[reader.how](text, reader)) return true;
  if (reader.how === "charged" || reader.how === "memoized") {
    if (PAYS.charged(text, reader) || PAYS.memoized(text, reader)) return true;
  } else if (reader.how !== "output") return false;
  if (up === 0) return false;
  const short = unit.split(".").pop() ?? unit;
  const call = new RegExp(`\\b${short}\\(`);
  const callers = [...units].filter(([name, { text: body }]) => name !== unit && !path.includes(name) && call.test(body));
  return callers.length > 0 && callers.every(([name]) => pays(units, name, reader, up - 1, [...path, unit]));
}

/** Whether `through` is a text that names no function of the file (`.length`, `[0]`, `.levels(owner, false)[0]`): a helper is named by a text that ends in `(`. */
function isTextThrough(through: string | undefined): boolean {
  return through !== undefined && !through.endsWith("(");
}

/** Every place of `code` that matches `pattern`, with the function that holds it and the end of the match. */
function readsOf(source: ts.SourceFile, code: string, pattern: RegExp): { readonly unit: string; readonly end: number; readonly line: string }[] {
  const units = unitsOf(source);
  return [...code.matchAll(new RegExp(pattern.source, "g"))].map((match) => {
    const at = match.index ?? 0;
    const unit = [...units.entries()].find(([, { node }]) => at >= node.getStart(source) && at < node.getEnd());
    const lineEnd = code.indexOf("\n", at);
    return { unit: unit === undefined ? "(module)" : unit[0], end: at + match[0].length, line: code.slice(code.lastIndexOf("\n", at) + 1, lineEnd < 0 ? undefined : lineEnd).trim().slice(0, 110) };
  });
}

/** The call whose method name ends just before the `(` at `open`. */
function callOpenedAt(source: ts.SourceFile, open: number): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.getEnd() === open) found = node;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The node that carries the value of `node` up through parentheses, `!`, `as` and the branches of a conditional (the value is still the collection). */
function carrier(node: ts.Node): ts.Node {
  let current = node;
  for (;;) {
    const parent = current.parent;
    const passes = ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent) || (ts.isConditionalExpression(parent) && parent.condition !== current);
    if (!passes) return current;
    current = parent;
  }
}

/** Whether the value of `node` is used only as `.length` or `[0]` (`?.` and spaces allowed). */
function readsOneThing(node: ts.Node): boolean {
  const use = carrier(node);
  const parent = use.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === use) return parent.name.text === "length";
  return ts.isElementAccessExpression(parent) && parent.expression === use && ts.isNumericLiteral(parent.argumentExpression) && parent.argumentExpression.text === "0";
}

/**
 * Whether the collection that `call` returns is read for its length or its first element only: the call is followed directly by `.length` or `[0]`, or it is assigned to a variable that the
 * function `scope` reads only that way. Anything else (a loop, a spread, a callback, an argument) may walk it.
 */
function readsLengthOrFirst(call: ts.CallExpression, scope: ts.Node): boolean {
  if (readsOneThing(call)) return true;
  const use = carrier(call);
  const declaration = use.parent;
  if (!ts.isVariableDeclaration(declaration) || declaration.initializer !== use || !ts.isIdentifier(declaration.name)) return false;
  const name = declaration.name;
  let every = true;
  const visit = (node: ts.Node): void => {
    const member = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node;
    if (ts.isIdentifier(node) && node.text === name.text && node !== name && !member) every = every && readsOneThing(node);
    ts.forEachChild(node, visit);
  };
  visit(scope);
  return every;
}

describe("the readers of the shared collections of the call resolution", () => {
  for (const [collection, { pattern, readers }] of Object.entries(COLLECTIONS)) {
    it(`${collection}: the files that read it are the listed ones, and each function that reads it pays the way its row says`, () => {
      const actual = [...SOURCES].filter(([, code]) => new RegExp(pattern.source).test(code)).map(([file]) => file).sort();
      expect(actual).toEqual(Object.keys(readers).sort());
      const unpaid: string[] = [];
      for (const [file, reader] of Object.entries(readers)) {
        if (reader.how === "owner") continue;
        const code = SOURCES.get(file) ?? "";
        const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
        const units = unitsOf(source);
        const sites = sitesOf(source, code, pattern);
        expect(sites.length, `${file}: the listed file has no read of the collection`).toBeGreaterThan(0);
        for (const site of sites) {
          const way = reader.sites?.[site.unit] ?? reader;
          if (way.how === "owner") continue;
          const ok = site.unit === "(module)" ? PAYS[way.how](site.text, way) : pays(units, site.unit, way, MAX_CALLERS_UP);
          if (!ok) unpaid.push(`${file} ${site.unit} (${site.read}) does not show ${way.how}${way.through === undefined ? "" : ` through ${way.through}`}, and not every caller of it does`);
        }
        for (const read of readsOf(source, code, pattern)) {
          const way = reader.sites?.[read.unit] ?? reader;
          if (read.unit === "(module)" || way.how !== "delegated" || !isTextThrough(way.through)) continue;
          const call = callOpenedAt(source, read.end - 1);
          const scope = units.get(read.unit)?.node;
          if (call === undefined || scope === undefined || !readsLengthOrFirst(call, scope)) unpaid.push(`${file} ${read.unit} (${read.line}) is not followed directly by .length or [0], and is not kept in a variable that is read only that way`);
        }
        for (const unit of Object.keys(reader.sites ?? {})) expect(sites.some((site) => site.unit === unit), `${file}: ${unit} is listed under sites and does not read the collection`).toBe(true);
      }
      expect(unpaid).toEqual([]);
    });
  }
});

describe("the guards read code, not comments, and the files of the request are a guarded collection", () => {
  const textOf = (body: string): string => {
    const source = ts.createSourceFile("probe.ts", `function walk() {\n${body}\n}`, ts.ScriptTarget.Latest, true);
    return unitsOf(source).get("walk")?.text ?? "";
  };

  it("a comment that says memoized or charged is no memo and no charge", () => {
    expect(PAYS.memoized(textOf("// not memoized: walks the files each time\nfor (const file of this.index.files) {}"), MEMOIZED)).toBe(false);
    expect(PAYS.memoized(textOf("/* memo */ for (const file of this.index.files) {}"), MEMOIZED)).toBe(false);
    expect(PAYS.charged(textOf("// this.budget.charge(1) would be here\nfor (const file of this.index.files) {}"), CHARGED)).toBe(false);
  });

  it("a constant or a variable that is named memo is no memo; a map that is read and then written, and remember(), are", () => {
    expect(PAYS.memoized(textOf("const limit = MAX_PROPERTY_MEMO;\nfor (const file of this.index.files) {}"), MEMOIZED)).toBe(false);
    expect(PAYS.memoized(textOf("const cached = this.answers.get(key);\nif (cached !== undefined) return cached;\nthis.answers.set(key, 1);"), MEMOIZED)).toBe(true);
    expect(PAYS.memoized(textOf("return remember(key, () => 1);"), MEMOIZED)).toBe(true);
    // The map that is read and the map that is written are one: a `get` of an option map and a `set` of another map is no memo of a walk.
    expect(PAYS.memoized(textOf("const mode = this.settings.get(\"x\");\nfor (const file of this.index.files) {}\nresult.set(key, 1);"), MEMOIZED)).toBe(false);
  });

  it("a charge in code pays, and the request-sized list `index.files` is a read of its own collection (this.files() is not)", () => {
    expect(PAYS.charged(textOf("if (!this.budget.charge(1)) return;"), CHARGED)).toBe(true);
    const row = COLLECTIONS["the files of the request (SymbolIndex.files)"];
    expect(row?.pattern.source).toBeDefined();
    const matches = (code: string): boolean => new RegExp(row?.pattern.source ?? "", "g").test(code);
    expect(matches("for (const file of this.index.files) {}")).toBe(true);
    expect(matches("for (const file of index.files) {}")).toBe(true);
    expect(matches("for (const file of this.files) {}")).toBe(true);
    expect(matches("for (const file of this.files()) {}")).toBe(false);
  });
});
