/**
 * PHP: a `use` and a `use function` match the declaration with ASCII case ignored, as class, function and namespace names do (manual, Namespaces, Name resolution rules).
 * The IMPORTS edge and the "was not found" warning follow the same match as the calls written through the import, so the two kinds of fact do not contradict each other.
 * A name that the package really does not declare is still reported, whatever case it is written in, and `use const` keeps the case of the constant.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const BS = "\\";
const php = (...lines: string[]): string => ["<?php", ...lines].join("\n");
const run = (declaration: string, importing: string): Promise<Response> =>
  analyzePhp([
    { path: "src/Lib.php", content: declaration },
    { path: "src/main.php", content: importing },
  ]);
const imports = (response: Response): string[] => edgeLines(response, "IMPORTS").filter((line) => line.startsWith("src/main.php ->"));
const notFound = (response: Response): string[] => response.warnings.filter((warning) => warning.includes("was not found in the package"));

const models = php(`namespace App${BS}Models;`, "class User { public static function make() {} }", "class Post {}");
const util = php(`namespace App${BS}Util;`, "function helper() {}");

describe("PHP: the case of an import", () => {
  it("control: an import written like the declaration links to the file", async () => {
    const response = await run(models, php("namespace Other;", `use App${BS}Models${BS}User;`, "function f() { return User::make(); }"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("a class name written in another case links to the file", async () => {
    const response = await run(models, php("namespace Other;", `use App${BS}Models${BS}USER;`, "function f() { return USER::make(); }"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("a namespace written in another case links to the file", async () => {
    const response = await run(models, php("namespace Other;", `use app${BS}models${BS}User;`, "function f() { return User::make(); }"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("an alias of a name written in another case links to the file", async () => {
    const response = await run(models, php("namespace Other;", `use APP${BS}MODELS${BS}USER as U;`, "function f() { return U::make(); }"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
  });

  it("a grouped use with names in another case links to the file", async () => {
    const response = await run(models, php("namespace Other;", `use app${BS}models${BS}{USER, post};`, "function f() {}"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("a `use function` written in another case links to the file", async () => {
    const response = await run(util, php("namespace Other;", `use function App${BS}Util${BS}HELPER;`, "function f() { return HELPER(); }"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("a `use function` with a namespace in another case links to the file", async () => {
    const response = await run(util, php("namespace Other;", `use function app${BS}util${BS}helper;`, "function f() { return helper(); }"));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("a name that the package does not declare is reported, whatever the case of the package", async () => {
    const same = await run(models, php("namespace Other;", `use App${BS}Models${BS}Missing;`, "function f() {}"));
    expect(imports(same)).toEqual([`src/main.php -> App${BS}Models${BS}Missing unresolved`]);
    expect(notFound(same)).toHaveLength(1);
    const other = await run(models, php("namespace Other;", `use app${BS}models${BS}Missing;`, "function f() {}"));
    expect(imports(other)).toEqual([`src/main.php -> app${BS}models${BS}Missing unresolved`]);
    expect(notFound(other)).toHaveLength(1);
  });

  it("a function that the package does not declare is reported as well", async () => {
    const response = await run(util, php("namespace Other;", `use function app${BS}util${BS}nothere;`, "function f() {}"));
    expect(imports(response)).toEqual([`src/main.php -> app${BS}util${BS}nothere unresolved`]);
    expect(notFound(response)).toHaveLength(1);
  });

  it("a package outside the request stays an external, heuristic import, in any case", async () => {
    const response = await run(models, php("namespace Other;", `use Vendor${BS}Pkg${BS}Thing;`, `use function VENDOR${BS}pkg${BS}go;`, "function f() {}"));
    expect(imports(response)).toEqual([`src/main.php -> VENDOR${BS}pkg${BS}go heuristic`, `src/main.php -> Vendor${BS}Pkg${BS}Thing heuristic`]);
    expect(notFound(response)).toEqual([]);
  });
});

describe("PHP: the fallback of an import matches the kind of the import", () => {
  const onlyFunction = php(`namespace B;`, "function foo() {}");
  const onlyClass = php(`namespace B;`, "class Foo {}");

  it("`use const` of a name that B declares only as a function is not found", async () => {
    const response = await run(onlyFunction, php("namespace A;", `use const B${BS}FOO;`));
    expect(imports(response)).toEqual([`src/main.php -> B${BS}FOO unresolved`]);
    expect(notFound(response)).toHaveLength(1);
  });

  it("`use` of a name that B declares only as a function is not found: a class is not a function", async () => {
    const response = await run(onlyFunction, php("namespace A;", `use B${BS}FOO;`));
    expect(imports(response)).toEqual([`src/main.php -> B${BS}FOO unresolved`]);
    expect(notFound(response)).toHaveLength(1);
  });

  it("`use function` of a name that B declares only as a class is not found: a function is not a class", async () => {
    const response = await run(onlyClass, php("namespace A;", `use function B${BS}FOO;`));
    expect(imports(response)).toEqual([`src/main.php -> B${BS}FOO unresolved`]);
    expect(notFound(response)).toHaveLength(1);
  });

  it("`use const` keeps the case: a constant written in another case is not found", async () => {
    const response = await run(php(`namespace B;`, "const FOO = 1;"), php("namespace A;", `use const B${BS}foo;`));
    expect(imports(response)).toEqual([`src/main.php -> B${BS}foo unresolved`]);
  });

  it("control: `use function` of the function in another case links to the file", async () => {
    const response = await run(onlyFunction, php("namespace A;", `use function B${BS}FOO;`));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("control: `use` of the class in another case links to the file", async () => {
    const response = await run(onlyClass, php("namespace A;", `use B${BS}FOO;`));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
    expect(notFound(response)).toEqual([]);
  });

  it("control: the namespace written in another case still links, for each kind", async () => {
    const response = await run(onlyFunction, php("namespace A;", `use function b${BS}Foo;`));
    expect(imports(response)).toEqual(["src/main.php -> src/Lib.php verified"]);
  });
});
