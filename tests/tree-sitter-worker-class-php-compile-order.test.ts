/**
 * PHP compile order and scope. PHP compiles a file top-down: a `use` statement adds to the import table of its namespace block
 * at its own position, and a function or class body resolves its names with the table in effect where the body is written (manual,
 * Namespaces, Name resolution rules; Using namespaces). The keywords `function` and `const` of a `use` are case-insensitive
 * (manual, Language reference, Keywords: reserved keywords are case-insensitive). A constructor is checked for visibility like any
 * method: `new T()` and `parent::__construct()` throw when the constructor is private (or protected) and the class scope of the
 * code that runs the call is not one that may reach it (manual, Classes and Objects, Visibility; Constructors). The class scope of
 * a method of a trait is the class that uses the trait, not the trait. A call in a part of the file that the parser could not read
 * is capped whatever its form and wherever it sits.
 */
import { describe, expect, it } from "vitest";
import { analyzePhp, edgeLines } from "./fixtures/php/harness.js";

const DAMAGED = "the call is in a part of the file that the parser could not read, so the declaration that holds it may be missing or misplaced";
const TRAIT = "the call is inside a trait, whose methods run in the class scope of the class that uses it, which may differ from the class that declares the private member";

type Response = Awaited<ReturnType<typeof analyzePhp>>;

const reasons = (response: Response): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);
const php = (files: Record<string, string>): Promise<Response> => analyzePhp(Object.entries(files).map(([path, content]) => ({ path, content })));
const calls = (response: Response): string[] => edgeLines(response, "CALLS").sort();

const LIB = "<?php\nnamespace Lib;\nclass Bar {\n  public static function make() {}\n  public function inst() {}\n}\nfunction helper() {}\n";
const APP = "<?php\nnamespace App;\nclass Bar {\n  public static function make() {}\n  public function inst() {}\n}\nfunction helper() {}\n";

describe("PHP: a use statement binds only the code written after it", () => {
  it("a use after the function (written on one line) does not bind its calls", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php namespace App; function run() { Bar::make(); helper(); } use Lib\\Bar; use function Lib\\helper;",
    });
    expect(calls(response)).toEqual(["App\\run -> App\\Bar.make verified", "App\\run -> App\\helper verified"]);
  });

  it("a use on a later line does not bind the calls above it", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php\nnamespace App;\nfunction run() {\n  Bar::make();\n  helper();\n}\nuse Lib\\Bar;\nuse function Lib\\helper;\n",
    });
    expect(calls(response)).toEqual(["App\\run -> App\\Bar.make verified", "App\\run -> App\\helper verified"]);
  });

  it("control: a use above the function binds its calls", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php\nnamespace App;\nuse Lib\\Bar;\nuse function Lib\\helper;\nfunction run() {\n  Bar::make();\n  helper();\n}\n",
    });
    expect(calls(response)).toEqual(["App\\run -> Lib\\Bar.make verified", "App\\run -> Lib\\helper verified"]);
  });

  it("a use between two functions binds the second one only", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php\nnamespace App;\nfunction first() {\n  Bar::make();\n}\nuse Lib\\Bar;\nfunction second() {\n  Bar::make();\n}\n",
    });
    expect(calls(response)).toEqual(["App\\first -> App\\Bar.make verified", "App\\second -> Lib\\Bar.make verified"]);
  });

  it("a use at the end of a braced namespace block does not bind the class above it", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php\nnamespace App {\n  class K {\n    function run() { return Bar::make(); }\n  }\n  use Lib\\Bar;\n}\n",
    });
    expect(calls(response)).toEqual(["App\\K.run -> App\\Bar.make verified"]);
  });

  it("an extends clause written before the use names the class of the namespace", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php\nnamespace App;\nclass K extends Bar {\n  function run() { return $this->inst(); }\n}\nuse Lib\\Bar;\n",
    });
    expect(edgeLines(response, "INHERITS")).toEqual(["App\\K -> App\\Bar verified"]);
    expect(calls(response)).toEqual(["App\\K.run -> App\\Bar.inst verified"]);
  });

  it("control: an extends clause written after the use names the imported class", async () => {
    const response = await php({
      "src/Lib.php": LIB,
      "src/App.php": APP,
      "src/U.php": "<?php\nnamespace App;\nuse Lib\\Bar;\nclass K extends Bar {\n  function run() { return $this->inst(); }\n}\n",
    });
    expect(edgeLines(response, "INHERITS")).toEqual(["App\\K -> Lib\\Bar verified"]);
    expect(calls(response)).toEqual(["App\\K.run -> Lib\\Bar.inst verified"]);
  });

  it("a trait used in a class body written before the use names the trait of the namespace", async () => {
    const response = await php({
      "src/Lib.php": "<?php\nnamespace Lib;\ntrait Tr {\n  public function hi() {}\n}\n",
      "src/App.php": "<?php\nnamespace App;\ntrait Tr {\n  public function hi() {}\n}\n",
      "src/U.php": "<?php\nnamespace App;\nclass K {\n  use Tr;\n  function run() { return $this->hi(); }\n}\nuse Lib\\Tr;\n",
    });
    expect(calls(response)).toEqual(["App\\K.run -> App\\Tr.hi verified"]);
  });
});

describe("PHP: the kind keywords of a use are case-insensitive", () => {
  const lines = async (use: string): Promise<string[]> =>
    calls(
      await php({
        "src/Lib.php": LIB,
        "src/App.php": APP,
        "src/U.php": `<?php\nnamespace App;\n${use}\nfunction run() {\n  return helper();\n}\n`,
      }),
    );

  it("use FUNCTION imports a function", async () => {
    expect(await lines("use FUNCTION Lib\\helper;")).toEqual(["App\\run -> Lib\\helper verified"]);
  });

  it("use Function and use fUnCtIoN import a function", async () => {
    expect(await lines("use Function Lib\\helper;")).toEqual(["App\\run -> Lib\\helper verified"]);
    expect(await lines("use fUnCtIoN Lib\\helper;")).toEqual(["App\\run -> Lib\\helper verified"]);
  });

  it("a group use with an upper-case kind imports a function", async () => {
    expect(await lines("use Lib\\{Function helper};")).toEqual(["App\\run -> Lib\\helper verified"]);
  });

  it("a function imported from outside the request is the same in every case", async () => {
    const lower = await lines("use function Ext\\helper;");
    expect(lower).not.toContain("App\\run -> App\\helper verified");
    expect(await lines("use FUNCTION Ext\\helper;")).toEqual(lower);
    expect(await lines("use Ext\\{Function helper};")).toEqual(lower);
  });

  it("use CONST imports a constant, not a class", async () => {
    const response = await php({
      "src/App.php": "<?php\nnamespace App;\nclass Foo {\n  public static function m() {}\n}\n",
      "src/U.php": "<?php\nnamespace App;\nuse CONST Lib\\Foo;\nfunction run() {\n  return Foo::m();\n}\n",
    });
    expect(calls(response)).toEqual(["App\\run -> App\\Foo.m verified"]);
  });
});

describe("PHP: the visibility of a constructor", () => {
  const SOURCE =
    "<?php\nclass T {\n  private function __construct() {}\n  public static function make() { return new T(); }\n}\nclass P {\n  private function __construct() {}\n  public static function create() { return new S(); }\n}\nclass S extends P {}\nfunction run() { return new T(); }\nclass O {\n  function m() { return new T(); }\n  function n() { return new S(); }\n}\nclass S2 extends P {\n  public function __construct() { parent::__construct(); }\n}\n";
  const from = (response: Response, caller: string): string[] => calls(response).filter((line) => line.startsWith(`${caller} -> `));

  it("a private constructor is reached only from its own class", async () => {
    const response = await php({ "src/T.php": SOURCE });
    expect(from(response, "T.make")).toEqual(["T.make -> T.__construct verified"]);
    expect(from(response, "P.create")).toEqual(["P.create -> P.__construct verified"]);
  });

  it("new T() from a top-level function, from another class, an inherited private constructor and parent::__construct() are unresolved", async () => {
    const response = await php({ "src/T.php": SOURCE });
    for (const caller of ["run", "O.m", "O.n", "S2.__construct"]) {
      expect(from(response, caller)).toEqual([expect.stringMatching(/ unresolved$/u)]);
    }
  });

  it("a protected constructor is reached from the hierarchy and from nowhere else", async () => {
    const source =
      "<?php\nclass Q {\n  protected function __construct() {}\n  public static function create() { return new R(); }\n}\nclass R extends Q {\n  public static function again() { return new Q(); }\n}\nclass X {}\nfunction run() { return new Q(); }\nclass Y {\n  function m() { return new Q(); }\n}\n";
    const response = await php({ "src/Q.php": source });
    expect(from(response, "Q.create")).toEqual(["Q.create -> Q.__construct verified"]);
    expect(from(response, "R.again")).toEqual(["R.again -> Q.__construct verified"]);
    expect(from(response, "run")).toEqual([expect.stringMatching(/ unresolved$/u)]);
    expect(from(response, "Y.m")).toEqual([expect.stringMatching(/ unresolved$/u)]);
  });

  it("a private constructor that a class gets from a trait is reached from that class", async () => {
    const source = "<?php\ntrait Tr {\n  private function __construct() {}\n}\nclass C {\n  use Tr;\n  public static function make() { return new C(); }\n}\nfunction run() { return new C(); }\n";
    const response = await php({ "src/C.php": source });
    expect(from(response, "C.make")).toEqual(["C.make -> Tr.__construct verified"]);
    expect(from(response, "run")).toEqual([expect.stringMatching(/ unresolved$/u)]);
  });
});

describe("PHP: a call in a trait method has the class that uses the trait as its class scope", () => {
  const TRAIT_SOURCE =
    "<?php\nclass D {\n  private static function hidden() {}\n  private function __construct() {}\n  public static function pub() {}\n}\ntrait T {\n  private static function priv() {}\n  public static function __callStatic($n, $a) {}\n  public function viaName() { return T::priv(); }\n  public function viaSelf() { return self::priv(); }\n  public function viaOther() { return D::hidden(); }\n  public function build() { return new D(); }\n  public function open() { return D::pub(); }\n}\nclass C {\n  use T;\n}\n";

  it("a private member reached through a name is capped: the scope is the using class", async () => {
    const response = await php({ "src/T.php": TRAIT_SOURCE });
    const lines = calls(response);
    expect(lines).toContain("T.viaName -> T.priv heuristic");
    expect(lines).toContain("T.viaOther -> D.hidden heuristic");
    expect(lines).toContain("T.build -> D.__construct heuristic");
    expect(new Set(reasons(response))).toEqual(new Set([TRAIT]));
  });

  it("self:: names the using class, so the private method of the trait stays verified", async () => {
    const response = await php({ "src/T.php": TRAIT_SOURCE });
    expect(calls(response)).toContain("T.viaSelf -> T.priv verified");
  });

  it("a public member reached through a name stays verified", async () => {
    const response = await php({ "src/T.php": TRAIT_SOURCE });
    expect(calls(response)).toContain("T.open -> D.pub verified");
  });
});

describe("PHP: the damaged cap wins over the closure and the anonymous class", () => {
  it("a closure in a part of the file that the parser could not read: every call form is capped with the damaged reason", async () => {
    const response = await php({
      "src/T.php": "<?php\nfunction ok() {}\nclass C {\n  public static function make() {}\n}\nfunction run() {\n  try {\n    ok();\n  } catch {\n    $f = function () { C::make(); new C(); ok(); };\n  }\n}\n",
    });
    expect(calls(response).filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(calls(response)).toEqual(["run -> C heuristic", "run -> C.make heuristic", "run -> ok heuristic"]);
    expect(new Set(reasons(response))).toEqual(new Set([DAMAGED]));
  });

  it("an anonymous class in a part of the file that the parser could not read: every call form is capped with the damaged reason", async () => {
    const response = await php({
      "src/T.php":
        "<?php\nfunction ok() {}\nclass C {\n  public static function make() {}\n}\nclass K {\n  function run() {\n    try {\n      ok();\n    } catch {\n      $o = new class { function m() { C::make(); new C(); } };\n    }\n  }\n}\n",
    });
    expect(calls(response).filter((line) => line.endsWith(" verified"))).toEqual([]);
    expect(new Set(reasons(response))).toEqual(new Set([DAMAGED]));
    expect(calls(response)).toEqual(expect.arrayContaining(["K.run -> C heuristic", "K.run -> C.make heuristic"]));
  });

  it("control: a closure outside a damaged part keeps its own reason, and a public member stays verified", async () => {
    const response = await php({ "src/T.php": "<?php\nclass C {\n  public static function make() {}\n}\nfunction run() {\n  $f = function () { C::make(); };\n}\n" });
    expect(calls(response)).toEqual(["run -> C.make verified"]);
  });
});
