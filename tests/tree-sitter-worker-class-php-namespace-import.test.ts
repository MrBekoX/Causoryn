/**
 * PHP: `use Lib\Sub;` imports a name, and the name is a namespace when no class of that name exists (PHP manual, Namespaces, Aliasing and importing: `use My\Full\NSname;`).
 * A namespace of the request is imported the way an on-demand import is, which is the existing edge rule for a namespace (the `wildcard` form of `emitImport`): one
 * heuristic IMPORTS edge to each file of the namespace, with the names it declares as candidates (a namespace does not say which file a name comes from; Java and Kotlin
 * keep only the files that declare a name the importer refers to, and PHP keeps no referenced names). It is not "not found in the request".
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

const BS = "\\";
const files = {
  declares: { path: "src/g.php", content: `<?php namespace Lib${BS}Sub; class K { public static function m() {} }` },
  other: { path: "src/h.php", content: `<?php namespace Lib${BS}Sub; class Unused {}` },
};

describe("PHP: a namespace import of a namespace of the request", () => {
  it("links the file that declares the name the importer refers to, with no warning", async () => {
    const response = await analyzePhp([files.declares, { path: "src/a.php", content: `<?php namespace A; use Lib${BS}Sub; function g() { new Sub${BS}K(); }` }]);
    expect(edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"))).toEqual(["src/a.php -> src/g.php heuristic"]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([]);
  });

  it("links every file of the namespace (PHP keeps no referenced names), and none of another namespace", async () => {
    const response = await analyzePhp([files.declares, files.other, { path: "src/o.php", content: "<?php namespace Lib; class Elsewhere {}" }, { path: "src/a.php", content: `<?php namespace A; use Lib${BS}Sub; function g() { Sub${BS}K::m(); }` }]);
    expect(edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"))).toEqual(["src/a.php -> src/g.php heuristic", "src/a.php -> src/h.php heuristic"]);
  });

  it("a namespace import with an alias", async () => {
    const response = await analyzePhp([files.declares, { path: "src/a.php", content: `<?php namespace A; use Lib${BS}Sub as S; function g() { new S${BS}K(); }` }]);
    expect(edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"))).toEqual(["src/a.php -> src/g.php heuristic"]);
    expect(response.warnings.filter((warning) => warning.includes("was not found"))).toEqual([]);
  });

  it("control: a class of that name is the import, and it is proven", async () => {
    const response = await analyzePhp([{ path: "src/g.php", content: `<?php namespace Lib; class Sub {}` }, { path: "src/a.php", content: `<?php namespace A; use Lib${BS}Sub; function g() { new Sub(); }` }]);
    expect(edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"))).toEqual(["src/a.php -> src/g.php verified"]);
  });

  it("control: a name that is neither a class nor a namespace of the request, inside a namespace of the request, is still not found", async () => {
    const response = await analyzePhp([files.declares, { path: "src/a.php", content: `<?php namespace A; use Lib${BS}Sub${BS}Missing; function g() { new Missing(); }` }]);
    expect(edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"))).toEqual([`src/a.php -> Lib${BS}Sub${BS}Missing unresolved`]);
    expect(response.warnings.some((warning) => warning.includes("was not found"))).toBe(true);
  });

  it("control: a function import of the same name is not a namespace import", async () => {
    const response = await analyzePhp([files.declares, { path: "src/a.php", content: `<?php namespace A; use function Lib${BS}Sub; function g() { Sub(); }` }]);
    expect(edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/a.php ->"))).toEqual([`src/a.php -> Lib${BS}Sub unresolved`]);
  });
});
