/**
 * The PHP standard: one fixture per row of the table of rules that were checked with the real tools (Laravel 13 and 12, Symfony 8.2, 7.4 and 6.4, PHPUnit 12.5 to 9.6, Pest 4).
 * `fixtures/standard/php/<ROW-ID>/` holds the files of the row (the paths a project has) and `expected.json`: the rule, the source it comes from, the tools that were run, the model
 * and the facts the primary tool printed (`VERB path -> Class::method` for a route, `Class :: name` for a test).
 *
 * The model says what the worker is held to for the input:
 * - `positive`: the worker emits exactly the expected facts, every one of them verified;
 * - `outside`: the form is not read as the tool reads it (a form that depends on the version, on the configuration or on a file the request does not show, or one that is not read yet):
 *   the worker never emits a verified fact that the tool does not register for the input (a fact that is not read is heuristic or absent; a verified fact in the same files that
 *   the tool registers too, the `routes/web.php` route of a loader row, is right and allowed); `notVerified` lists the facts the tool registers only in some runs (a guard that is not taken, a class that
 *   may not be declared), which the worker must not call verified either;
 * - `negative`: the tool registers no route and no test for the input, and the worker emits none.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { acceptedPhpTests, analyzePhpWithOutlines, type PhpFile } from "./fixtures/php/harness.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "standard", "php");
const MODELS = ["positive", "outside", "negative"] as const;

interface Expected {
  readonly rule: string;
  readonly source: string;
  readonly oracle: readonly string[];
  readonly model: (typeof MODELS)[number];
  readonly routes?: readonly string[];
  readonly tests?: readonly string[];
  /** For an `outside` fixture: facts the tool registers that the worker must not call verified either (the input is read only in part: a guard that is not taken, a class that may not be declared). */
  readonly notVerified?: readonly string[];
}

interface Fact {
  readonly text: string;
  readonly classification: "verified" | "heuristic";
}

function filesOf(directory: string, base = directory): PhpFile[] {
  const found: PhpFile[] = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...filesOf(full, base));
    else if (entry.isFile() && (directory !== base || (entry.name !== "expected.json" && entry.name !== "oracle.txt"))) {
      found.push({ path: path.relative(base, full).split(path.sep).join("/"), content: readFileSync(full, "utf8") });
    }
  }
  return found;
}

const FIXTURES = readdirSync(ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();
/** The rows of the table, and the fixtures that a fix round added (`<FAMILY>-R<nn>`): a form that a review found and that no row has, run with the real tool and kept with its output (`oracle.txt`). */
const ROUND = /-R\d+$/u;
const ROWS = FIXTURES.filter((entry) => !ROUND.test(entry));
const ROUNDS = FIXTURES.filter((entry) => ROUND.test(entry));

function expectedOf(row: string): Expected {
  return JSON.parse(readFileSync(path.join(ROOT, row, "expected.json"), "utf8")) as Expected;
}

/** The handler of a route as the table prints it: `Class::method`, or `closure` when the route has no handler. */
function handlerText(handler: { readonly kind: string; readonly typeName?: string; readonly member?: string; readonly qualifiedName?: string } | undefined): string {
  if (handler === undefined) return "closure";
  if (handler.kind === "member") return `${(handler.typeName ?? "").replace(/^\\/u, "")}::${handler.member ?? ""}`;
  const name = handler.qualifiedName ?? "";
  const cut = name.lastIndexOf(".");
  return `${name.slice(0, cut)}::${name.slice(cut + 1)}`;
}

/** The bootstrap that the tool gives a Laravel row that has none (`withRouting(web: ...)` of the stock skeleton): the code that loads `routes/web.php` is a part of the application. */
const STOCK_BOOTSTRAP = `<?php

use Illuminate\\Foundation\\Application;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(web: __DIR__.'/../routes/web.php')
    ->create();
`;

/**
 * The files of a row as the tool boots them: a Laravel row without `bootstrap/app.php` gets the stock one, as the oracle run gives it.
 * A row that holds several applications (each below its own directory, without a loader) is run once per application, so no bootstrap belongs to the request: the stock one loads `routes/web.php` of the root only.
 */
function requestOf(row: string): PhpFile[] {
  const files = filesOf(path.join(ROOT, row));
  const rootRoutes = files.some((file) => file.path === "routes/web.php");
  return row.startsWith("LAR-") && rootRoutes && !files.some((file) => file.path === "bootstrap/app.php") ? [...files, { path: "bootstrap/app.php", content: STOCK_BOOTSTRAP }] : files;
}

/** The `Class::method` text of the handler a ROUTES_TO edge points to. */
function edgeHandlerText(qualifiedName: string): string {
  const cut = qualifiedName.lastIndexOf(".");
  return `${qualifiedName.slice(0, cut)}::${qualifiedName.slice(cut + 1)}`;
}

async function factsOf(row: string): Promise<{ routes: Fact[]; tests: Fact[] }> {
  const { response, outlines } = await analyzePhpWithOutlines(requestOf(row));
  const endpoints = new Set(response.nodes.filter((node) => node.kind === "Endpoint").map((node) => node.qualifiedName));
  const routes: Fact[] = [];
  const written = new Set<string>();
  for (const outline of outlines) {
    for (const route of outline.routes) {
      if (!endpoints.has(`${route.verb} ${route.path}`)) continue;
      written.add(`${outline.path}\u0000${route.verb} ${route.path}`);
      routes.push({ text: `${route.verb} ${route.path} -> ${handlerText(route.handler)}`, classification: route.classification });
    }
  }
  // A route that a class has by a method it inherits, or by an attribute class that extends `Route`, is not written in any outline: the graph edge to its handler is the fact.
  for (const edge of response.edges) {
    if (edge.kind !== "ROUTES_TO" || written.has(`${edge.from.relativePath ?? ""}\u0000${edge.from.qualifiedName}`)) continue;
    routes.push({ text: `${edge.from.qualifiedName} -> ${edgeHandlerText(edge.to.qualifiedName)}`, classification: edge.resolution === "verified" ? "verified" : "heuristic" });
  }
  const accepted = acceptedPhpTests(outlines);
  // A Pest test has no TESTS edge, so the CONTAINS edge from its file is where the response shows whether its name is proven.
  const contained = new Map<string, string>(response.edges.filter((edge) => edge.kind === "CONTAINS" && edge.to.kind === "Test").map((edge) => [`${edge.to.relativePath ?? ""}\u0000${edge.to.qualifiedName}`, edge.resolution]));
  const tests: Fact[] = response.nodes
    .filter((node) => node.kind === "Test")
    .map((node) => {
      const cut = node.qualifiedName.lastIndexOf(".");
      const key = `${node.relativePath ?? ""}\u0000${node.qualifiedName}`;
      const own = accepted.get(key) ?? "heuristic";
      return { text: `${node.qualifiedName.slice(0, cut)} :: ${node.qualifiedName.slice(cut + 1)}`, classification: own === "verified" && contained.get(key) === "verified" ? "verified" : "heuristic" };
    });
  return { routes, tests };
}

describe("the PHP standard: the fixtures", () => {
  it("has one fixture for each of the 172 rows, each with a complete expected.json", () => {
    expect(ROWS).toHaveLength(172);
    for (const row of FIXTURES) {
      const expected = expectedOf(row);
      expect(typeof expected.rule, row).toBe("string");
      expect(expected.source.length, row).toBeGreaterThan(0);
      expect(expected.oracle.length, row).toBeGreaterThan(0);
      expect(MODELS, row).toContain(expected.model);
      expect(expected.routes !== undefined || expected.tests !== undefined, row).toBe(true);
      expect(filesOf(path.join(ROOT, row)).length, row).toBeGreaterThan(0);
    }
  });

  it("says in expected.json nothing that belongs to a machine: no absolute path, no scratch area", () => {
    for (const row of FIXTURES) {
      const text = readFileSync(path.join(ROOT, row, "expected.json"), "utf8");
      expect(text, row).not.toMatch(/(?:^|[\s"'])\/(?:home|tmp|root|Users|var)\//u);
      expect(text, row).not.toMatch(/scratch[a-z]*|\.claude/u);
    }
  });

  it("classifies every row with a model, and the tallies are those of the standard", () => {
    const count = (model: string): number => ROWS.filter((row) => expectedOf(row).model === model).length;
    expect([count("positive"), count("outside"), count("negative")]).toEqual([132, 28, 12]);
  });

  it("keeps the output of the tool next to each fixture that a fix round added, with nothing of a machine in it", () => {
    expect(ROUNDS.length).toBeGreaterThan(0);
    for (const fixture of ROUNDS) {
      const text = readFileSync(path.join(ROOT, fixture, "oracle.txt"), "utf8");
      expect(text.trim().length, fixture).toBeGreaterThan(0);
      expect(text, fixture).not.toMatch(/(?:^|[\s"'])\/(?:home|tmp|root|Users|var)\//u);
      expect(text, fixture).not.toMatch(/\r/u);
    }
  });
});

describe("the PHP standard: the worker agrees with the tools", () => {
  it.each(FIXTURES)("%s", async (row) => {
    const expected = expectedOf(row);
    const { routes, tests } = await factsOf(row);
    const facts = [...routes, ...tests];
    const wanted = [...(expected.routes ?? []), ...(expected.tests ?? [])];
    if (expected.model === "positive") {
      expect(facts.map((fact) => fact.text).sort(), `${row}: ${expected.rule}`).toEqual([...wanted].sort());
      expect(facts.filter((fact) => fact.classification !== "verified").map((fact) => fact.text), `${row}: every fact is verified`).toEqual([]);
    } else if (expected.model === "outside") {
      const verifiedHere = facts.filter((fact) => fact.classification === "verified").map((fact) => fact.text);
      expect(verifiedHere.filter((text) => !wanted.includes(text)), `${row}: nothing is verified that the tool does not register`).toEqual([]);
      expect(verifiedHere.filter((text) => (expected.notVerified ?? []).includes(text)), `${row}: nothing is verified that the tool registers only in some runs`).toEqual([]);
    } else {
      expect(wanted, `${row}: a negative row lists no fact`).toEqual([]);
      expect(facts.map((fact) => fact.text), `${row}: the tools register nothing`).toEqual([]);
    }
  });
});
