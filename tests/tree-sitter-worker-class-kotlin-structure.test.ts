/**
 * Kotlin: what the walk keeps of a file that the parser reads with an error, and the Ktor and Kotest forms that need the whole request.
 * - tree-sitter-kotlin reads a one-line class body that holds a member (`class A { fun b() = 1 }`) with a zero-width missing semicolon before the closing brace. Kotlin does not need one there, so the
 *   file is not damaged by it. Every other error (two members on one line, an unbalanced brace) keeps the file damaged.
 * - The routes of a `Route` extension function take the prefix of the routing block that calls it; a function that no read block calls has no known prefix, so its routes are not emitted and a warning says so.
 * - The tests that a Kotest spec registers are run for every concrete spec that extends it.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, names, type KotlinResponse } from "./fixtures/kotlin/session.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const one = (...lines: string[]): Promise<KotlinResponse> => kotlin.analyze([{ path: "src/main/kotlin/p/A.kt", content: [...lines, ""].join("\n") }]);
const damaged = (response: KotlinResponse): boolean => response.warnings.some((warning) => warning.includes("syntax errors"));
const routes = (response: KotlinResponse): string[] => names(response, "Endpoint");

describe("Kotlin: a one-line class body", () => {
  it.each([
    ["a class with a function", "class A { fun b() = 1 }"],
    ["an object with a function", "object O { fun z() = 2 }"],
    ["an interface with an abstract function", "interface I { fun f() }"],
    ["a class with a property", "class A { val x = 1 }"],
    ["a data class with a function", "data class D(val a: Int) { fun f() = 1 }"],
  ])("does not damage the file: %s", async (_label, text) => {
    const response = await one("package p", text);
    expect(damaged(response)).toBe(false);
    expect([...names(response, "Class"), ...names(response, "Interface")]).toHaveLength(1);
  });

  it("keeps the constructor node of the one-line form the same as the one of the written-out form", async () => {
    const short = await one("package p", "class A { val x = 1 }");
    const long = await one("package p", "class A {", "    val x = 1", "}");
    expect(names(short, "Method")).toEqual(names(long, "Method"));
    expect(names(short, "Method")).toEqual(["p.A.A"]);
  });

  it("keeps two members on one line damaged", async () => {
    const response = await one("package p", "class E { fun f() {} fun g() {} }");
    expect(damaged(response)).toBe(true);
  });

  it("keeps a file damaged when a one-line body is followed by a real error", async () => {
    const response = await one("package p", "class A { fun b() = 1 }", "class C { fun d( }");
    expect(damaged(response)).toBe(true);
  });
});

describe("Kotlin: Ktor routes of a Route extension function", () => {
  const IMPORTS = ["package p", "import io.ktor.server.application.*", "import io.ktor.server.routing.*", "import io.ktor.server.response.*", "import io.ktor.http.*"];

  it("takes the prefix of the routing block that calls it, once for every call", async () => {
    const response = await one(...IMPORTS, "fun Route.items() { get(\"/items\") { } }", "fun Application.module() { routing { route(\"/a\") { items() }; route(\"/b\") { route(\"/c\") { items() } } } }");
    expect(routes(response)).toEqual(["GET /a/items", "GET /b/c/items"]);
  });

  it("follows a call from one extension function to another", async () => {
    const response = await one(...IMPORTS, "fun Route.leaf() { get(\"/x\") { } }", "fun Route.mid() { route(\"/m\") { leaf() } }", "fun Application.module() { routing { route(\"/top\") { mid() } } }");
    expect(routes(response)).toEqual(["GET /top/m/x"]);
  });

  it("emits no route for a function that no routing block calls, and says so", async () => {
    const response = await one(...IMPORTS, "fun Route.orphan() { get(\"/lost\") { } }");
    expect(routes(response)).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("orphan") && warning.includes("not known"))).toBe(true);
  });

  it("emits no route for a name that two files declare", async () => {
    const response = await kotlin.analyze([
      { path: "src/main/kotlin/p/A.kt", content: [...IMPORTS, "fun Route.same() { get(\"/a\") { } }", "fun Application.module() { routing { same() } }", ""].join("\n") },
      { path: "src/main/kotlin/p/B.kt", content: [...IMPORTS, "fun Route.same() { get(\"/b\") { } }", ""].join("\n") },
    ]);
    expect(routes(response)).toEqual([]);
    expect(response.warnings.some((warning) => warning.includes("more than one file"))).toBe(true);
  });

  it("reads the verb of route(path, method) and of method(...)", async () => {
    const response = await one(...IMPORTS, "fun Application.module() { routing { route(\"/x\", HttpMethod.Post) { handle { } }; route(\"/m\") { method(HttpMethod.Put) { handle { } } } } }");
    expect(routes(response)).toEqual(["POST /x", "PUT /m"]);
  });

  it("does not take a look-alike routing function of the file for Ktor's", async () => {
    const response = await one("package p", "class FakeRoute { fun get(p: String, h: () -> Unit) { } }", "fun routing(b: FakeRoute.() -> Unit) { FakeRoute().b() }", "fun setup() { routing { get(\"/no\") { } } }");
    expect(routes(response)).toEqual([]);
  });
});

describe("Kotlin: Kotest specs", () => {
  const SPEC = ["package p", "import io.kotest.core.spec.style.*"];

  it("runs the tests of an abstract spec for each concrete subclass, and not for the spec itself", async () => {
    const response = await kotlin.analyze([
      { path: "src/test/kotlin/p/BaseSpec.kt", content: [...SPEC, "abstract class BaseSpec : FunSpec() {", "    init { test(\"shared\") { } }", "}", ""].join("\n") },
      { path: "src/test/kotlin/p/ChildSpec.kt", content: [...SPEC, "class ChildSpec : BaseSpec() {", "    init { test(\"own\") { } }", "}", ""].join("\n") },
    ]);
    expect(names(response, "Test")).toEqual(["p.ChildSpec.own", "p.ChildSpec.shared"]);
  });

  it("registers a disabled container as one test and nothing inside it", async () => {
    const response = await one(...SPEC, "class S : FunSpec({", "    xcontext(\"off\") { test(\"inside\") { } }", "})");
    expect(names(response, "Test")).toEqual(["p.S.off"]);
  });

  it("names the containers of FreeSpec and WordSpec by their raw label", async () => {
    const free = await one(...SPEC, "class F : FreeSpec({", "    \"outer\" - {", "        \"leaf\" { }", "    }", "})");
    expect(names(free, "Test")).toEqual(["p.F.outer > leaf"]);
    const word = await one(...SPEC, "class W : WordSpec({", "    \"calc\" When {", "        \"adds\" should {", "            \"work\" { }", "        }", "    }", "})");
    expect(names(word, "Test")).toEqual(["p.W.calc > adds > work"]);
  });
});
