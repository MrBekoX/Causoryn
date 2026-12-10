/**
 * PHP: a namespace import names a namespace of the request whatever the case of its name, and a namespace that only has sub-namespaces is a namespace of the request too.
 * `use Lib;` followed by `Lib\Sub\K` names a class of a namespace below `Lib` (PHP manual, Namespaces: Aliasing and importing; names of namespaces ignore ASCII case, Name
 * resolution rules). The import is the on-demand one: heuristic IMPORTS edges to the files that declare a name in the namespace tree, never a silent import and never "not found".
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

const BS = "\\";
const sub = { path: "src/g.php", content: `<?php namespace Lib${BS}Sub; class K { public static function m() {} }` };
const importsOf = (response: Awaited<ReturnType<typeof analyzePhp>>): string[] => edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"));

describe("PHP: a namespace import folds the case of the namespace", () => {
  it("`use lib\sub;` names the namespace `Lib\Sub`", async () => {
    const response = await analyzePhp([sub, { path: "src/a.php", content: `<?php namespace A; use lib${BS}sub; function g() { new sub${BS}K(); }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/g.php heuristic"]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([]);
  });

  it("an aliased import with another case", async () => {
    const response = await analyzePhp([sub, { path: "src/a.php", content: `<?php namespace A; use LIB${BS}SUB as S; function g() { new S${BS}K(); }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/g.php heuristic"]);
  });
});

describe("PHP: a namespace that has only sub-namespaces is a namespace of the request", () => {
  it("`use Lib;` links the files of the namespaces below it", async () => {
    const response = await analyzePhp([sub, { path: "src/a.php", content: `<?php namespace A; use Lib; function g() { new Lib${BS}Sub${BS}K(); }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/g.php heuristic"]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([]);
  });

  it("the files of the namespace itself and of the ones below it, and no file of a namespace that only starts with the name", async () => {
    const response = await analyzePhp([
      sub,
      { path: "src/h.php", content: "<?php namespace Lib; class Top {}" },
      { path: "src/o.php", content: "<?php namespace Library; class Other {}" },
      { path: "src/a.php", content: `<?php namespace A; use Lib; function g() { new Lib${BS}Top(); }` },
    ]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/g.php heuristic", "src/a.php -> src/h.php heuristic"]);
  });

  it("a tree in which no file declares a name gets the external edge, so the import is not silent", async () => {
    const response = await analyzePhp([{ path: "src/g.php", content: `<?php namespace Lib${BS}Sub; const X = 1;` }, { path: "src/a.php", content: `<?php namespace A; use Lib; function g() { }` }]);
    expect(importsOf(response)).toEqual(["Lib heuristic"].map((line) => `src/a.php -> ${line}`));
  });

  it("control: a namespace that no file of the request has is an import from outside the request", async () => {
    const response = await analyzePhp([sub, { path: "src/a.php", content: `<?php namespace A; use Vendor${BS}Lib; function g() { }` }]);
    expect(importsOf(response)).toEqual([`src/a.php -> Vendor${BS}Lib heuristic`]);
  });
});

describe("PHP: more shapes of a namespace import", () => {
  const deep = { path: "src/d.php", content: `<?php namespace Lib${BS}A${BS}B; class Deep {}` };

  it("a namespace two levels above the declaring one", async () => {
    const response = await analyzePhp([deep, { path: "src/a.php", content: `<?php namespace A; use Lib; function g() { new Lib${BS}A${BS}B${BS}Deep(); }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/d.php heuristic"]);
  });

  it("an alias of the prefix namespace, written in another case", async () => {
    const response = await analyzePhp([deep, { path: "src/a.php", content: `<?php namespace A; use LIB as L; function g() { new L${BS}A${BS}B${BS}Deep(); }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/d.php heuristic"]);
  });

  it("a group `use` of namespaces", async () => {
    const response = await analyzePhp([sub, deep, { path: "src/a.php", content: `<?php namespace A; use Lib${BS}{Sub, A${BS}B}; function g() { new Sub${BS}K(); new B${BS}Deep(); }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/d.php heuristic", "src/a.php -> src/g.php heuristic"]);
  });

  it("a namespace with the same first letters is not below the imported one", async () => {
    const response = await analyzePhp([{ path: "src/o.php", content: "<?php namespace LibraryOfThings; class Other {}" }, { path: "src/a.php", content: `<?php namespace A; use Lib; function g() { }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> Lib heuristic"]);
  });

  it("the same namespace imported in two cases is one edge to the file", async () => {
    const response = await analyzePhp([sub, { path: "src/a.php", content: `<?php namespace A; use Lib; use lib; function g() { }` }]);
    expect(importsOf(response)).toEqual(["src/a.php -> src/g.php heuristic"]);
  });
});
