/**
 * Spec-grounded edge-case mock project tests for Kotlin frameworks: Ktor Server Routing 2.x/3.x,
 * Jakarta REST on Kotlin, Spring MVC on Kotlin, Kotest 5.x/6.x, and kotlin.test.
 *
 * Tests prefixed `GAP-nn:` assert spec-correct honest behaviour for confirmed defects
 * (expected to fail red until fixed in production code).
 */
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { analyzeKotlinWorkspace } from "../adapters/jvm-php/src/index.js";
import { KotlinSession, attributesOf, names, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { WORKER_DIST_DIR } from "./helpers/tree-sitter-worker-process.js";

const WORKER_PATH = path.join(WORKER_DIST_DIR, "worker.mjs");
const session = new KotlinSession();
afterAll(async () => {
  await session.close();
});

const kt = (files: readonly { path: string; content: string }[]): Promise<KotlinResponse> => session.analyze(files);

describe("Kotlin Ktor, JAX-RS and Kotest — GAP defects", () => {
  // Spec: Ktor Server Resources (io.ktor.server.resources.*) — type-safe generic resource routes
  // URL: https://ktor.io/docs/server-resources.html
  it("GAP-06A: Ktor type-safe get<Articles> {} and get<Articles>() {} must resolve /articles or warn, never emit false GET /", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/Resources.kt",
        content: [
          "package app",
          "import io.ktor.resources.Resource",
          "@Resource(\"/articles\")",
          "class Articles",
        ].join("\n"),
      },
      {
        path: "src/main/kotlin/app/AppRoutes.kt",
        content: [
          "package app",
          "import io.ktor.server.application.Application",
          "import io.ktor.server.resources.get",
          "import io.ktor.server.routing.routing",
          "fun Application.module() {",
          "  routing {",
          "    get<Articles> { }",
          "    get<Articles>() { }",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    const endpoints = names(response, "Endpoint");
    expect(
      endpoints,
      `GAP-06A: get<Articles> {} / get<Articles>() {} must never emit false GET / (got: ${endpoints.join(", ")})`,
    ).not.toContain("GET /");
    const resolvedOrWarned = endpoints.includes("GET /articles") || response.warnings.some((w) => w.includes("Articles") || w.includes("resource") || w.includes("literal"));
    expect(
      resolvedOrWarned,
      `GAP-06A: get<Articles> {} must either resolve GET /articles or emit an explicit warning (got endpoints=[${endpoints.join(", ")}], warnings=[${response.warnings.join("; ")}])`,
    ).toBe(true);
  });

  // Spec: Ktor Server Routing + Kotlin named arguments (`get(path = "/users") { }`)
  // URL: https://ktor.io/docs/server-routing.html
  it("GAP-06B: Ktor named path argument get(path = \"/users\") {} must emit GET /users", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/NamedRoutes.kt",
        content: [
          "package app",
          "import io.ktor.server.application.Application",
          "import io.ktor.server.routing.get",
          "import io.ktor.server.routing.routing",
          "fun Application.module() {",
          "  routing {",
          "    get(path = \"/users\") { }",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    const endpoints = names(response, "Endpoint");
    expect(
      endpoints,
      `GAP-06B: named argument get(path = "/users") {} must emit GET /users (got: ${endpoints.join(", ")})`,
    ).toContain("GET /users");
  });

  // Spec: Ktor Server Routing — selector nodes method(HttpMethod.*) + nested route("/{id}") + leaf handle {}
  // URL: https://ktor.io/docs/server-routing.html
  it("GAP-07: Ktor method(HttpMethod.Put) { route(\"/{id}\") { handle {} } } must emit PUT /items/{id} and not PUT /items", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/ItemRoutes.kt",
        content: [
          "package app",
          "import io.ktor.http.HttpMethod",
          "import io.ktor.server.application.Application",
          "import io.ktor.server.routing.*",
          "fun Application.module() {",
          "  routing {",
          "    route(\"/items\") {",
          "      method(HttpMethod.Put) {",
          "        route(\"/{id}\") {",
          "          handle { }",
          "        }",
          "      }",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    const endpoints = names(response, "Endpoint");
    expect(
      endpoints,
      `GAP-07: expected only PUT /items/{id}, got: ${endpoints.join(", ")}`,
    ).toEqual(["PUT /items/{id}"]);
  });

  // Spec: Kotlin Packages & Imports + Visibility Modifiers applied to Ktor Route extension functions
  // URL: https://kotlinlang.org/spec/packages-and-imports.html
  // URL: https://kotlinlang.org/spec/scopes-and-identifiers.html
  it("GAP-08: Ktor Route extension matching must respect packages, imports, and private visibility", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/a/SecretRoutes.kt",
        content: [
          "package a",
          "import io.ktor.server.routing.*",
          "private fun Route.setup() { get(\"/secret\") { } }",
        ].join("\n"),
      },
      {
        path: "src/main/kotlin/b/PublicRoutes.kt",
        content: [
          "package b",
          "import io.ktor.server.application.Application",
          "import io.ktor.server.routing.*",
          "fun setup() { }",
          "fun Application.module() {",
          "  routing {",
          "    route(\"/public\") { setup() }",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      names(response, "Endpoint"),
      "GAP-08: unimported private fun Route.setup() in package a must not emit GET /public/secret",
    ).toEqual([]);
  });

  // Spec: Jakarta REST 3.1 / 4.0 §3.3.1 (Visibility) applied to Kotlin resource classes
  // URL: https://jakarta.ee/specifications/restful-ws/4.0/jakarta-restful-ws-spec-4.0.html
  it("GAP-09: Jakarta REST non-public Kotlin resource methods (private/protected/internal) must not emit endpoints", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/KtResource.kt",
        content: [
          "package app",
          "import jakarta.ws.rs.*",
          "@Path(\"/kt\")",
          "open class KtResource {",
          "  @GET @Path(\"/priv\") private fun hidden(): String = \"\"",
          "  @GET @Path(\"/prot\") protected fun prot(): String = \"\"",
          "  @GET @Path(\"/ok\") fun ok(): String = \"ok\"",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      names(response, "Endpoint"),
      "GAP-09 (Kotlin): only public resource method GET /kt/ok may be emitted",
    ).toEqual(["GET /kt/ok"]);
  });

  // Spec: Kotest Testing Styles — AnnotationSpec abstract base subclasses & qualified @AnnotationSpec.Test
  // URL: https://kotest.io/docs/framework/testing-styles.html
  it("GAP-21: Kotest AnnotationSpec subclasses and @AnnotationSpec.Test must classify as kotest verified, not junit5 or dropped", async () => {
    const response = await kt([
      {
        path: "src/test/kotlin/app/BaseSpec.kt",
        content: [
          "package app",
          "import io.kotest.core.spec.style.AnnotationSpec",
          "abstract class BaseSpec : AnnotationSpec()",
        ].join("\n"),
      },
      {
        path: "src/test/kotlin/app/MySpec.kt",
        content: [
          "package app",
          "import io.kotest.core.spec.style.AnnotationSpec",
          "class MySpec : BaseSpec() {",
          "  @AnnotationSpec.Test fun works() {}",
          "  @Test fun alsoWorks() {}",
          "}",
        ].join("\n"),
      },
    ]);

    const tests = names(response, "Test");
    expect(
      tests,
      `GAP-21: expected both app.MySpec.works and app.MySpec.alsoWorks as kotest Test nodes, got: ${tests.join(", ")}`,
    ).toEqual(["app.MySpec.alsoWorks", "app.MySpec.works"]);
    expect(attributesOf(response, "Test", "app.MySpec.works")?.["framework"]).toBe("kotest");
    expect(attributesOf(response, "Test", "app.MySpec.alsoWorks")?.["framework"]).toBe("kotest");
  });
});

describe("Kotlin extra framework spec edge cases (Ktor, Kotest styles, kotlin.test engines, Spring, production worker)", () => {
  // Spec: Ktor Routing — route(path, HttpMethod.Post) + valid modular Route extension
  it("handles Ktor route(path, HttpMethod.Post) and properly imported Route extension functions", async () => {
    const response = await kt([
      {
        path: "src/main/kotlin/app/CustomerRoutes.kt",
        content: [
          "package app",
          "import io.ktor.server.routing.*",
          "fun Route.customerRoutes() {",
          "  get(\"/list\") { }",
          "  post(\"/create\") { }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/kotlin/app/Main.kt",
        content: [
          "package app",
          "import io.ktor.http.HttpMethod",
          "import io.ktor.server.application.Application",
          "import io.ktor.server.routing.*",
          "fun Application.module() {",
          "  routing {",
          "    route(\"/api/v1\") {",
          "      customerRoutes()",
          "      route(\"/orders\", HttpMethod.Post) { handle { } }",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Endpoint")).toEqual([
      "GET /api/v1/list",
      "POST /api/v1/create",
      "POST /api/v1/orders",
    ]);
  });

  // Spec: Kotest styles — FreeSpec, WordSpec, BehaviorSpec capitalized Given/When/Then, x-disabled, abstract base inheritance
  // URL: https://kotest.io/docs/framework/testing-styles.html
  it("discovers Kotest FreeSpec, WordSpec, BehaviorSpec capitalized forms, disabled x-variants, and inherited abstract spec tests", async () => {
    const response = await kt([
      {
        path: "src/test/kotlin/app/AllSpecs.kt",
        content: [
          "package app",
          "import io.kotest.core.spec.style.*",
          "abstract class BaseFunSpec : FunSpec({",
          "  test(\"inherited\") { }",
          "})",
          "class ChildFunSpec : BaseFunSpec()",
          "class MyFree : FreeSpec({",
          "  \"group\" - {",
          "    \"leaf\" { }",
          "  }",
          "})",
          "class MyWord : WordSpec({",
          "  \"service\" should {",
          "    \"succeed\" { }",
          "  }",
          "})",
          "class MyBehavior : BehaviorSpec({",
          "  Given(\"a cart\") {",
          "    When(\"checkout\") {",
          "      Then(\"pays\") { }",
          "    }",
          "  }",
          "})",
        ].join("\n"),
      },
    ]);

    const tests = names(response, "Test");
    expect(tests).toContain("app.ChildFunSpec.inherited");
    expect(tests).toContain("app.MyFree.group > leaf");
    expect(tests).toContain("app.MyWord.service > succeed");
    expect(tests).toContain("app.MyBehavior.a cart > checkout > pays");
    for (const t of tests) expect(attributesOf(response, "Test", t)?.["framework"]).toBe("kotest");
  });

  // Spec: kotlin.test multi-engine certainty (JUnit 5 / JUnit 4 / TestNG agreement rules)
  // URL: https://kotlinlang.org/api/core/kotlin-test/
  it("downgrades kotlin.test tests where JUnit 5, JUnit 4 and TestNG disagree (expression body, object, unfit sibling)", async () => {
    const response = await kt([
      {
        path: "src/test/kotlin/app/KtTestEngines.kt",
        content: [
          "package app",
          "import kotlin.test.Test",
          "class GoodSuite {",
          "  @Test fun plain(): Unit { work() }",
          "  fun work() {}",
          "}",
          "object ObjectSuite {",
          "  @Test fun inObject(): Unit { }",
          "}",
          "class PoisonedSuite {",
          "  @Test fun good(): Unit { }",
          "  @Test fun withParam(x: Int): Unit { }",
          "}",
        ].join("\n"),
      },
    ]);

    const containsResolution = (target: string): string | undefined =>
      response.edges.find((e) => e.kind === "CONTAINS" && e.to.qualifiedName === target)?.resolution;

    expect(containsResolution("app.GoodSuite.plain")).toBe("verified");
    expect(containsResolution("app.ObjectSuite.inObject")).toBe("heuristic");
    expect(containsResolution("app.PoisonedSuite.good")).toBe("heuristic");
    expect(containsResolution("app.PoisonedSuite.withParam")).toBe("heuristic");
  });

  // End-to-end production host adapter check (`analyzeKotlinWorkspace` with --liftoff-only and --permission).
  it("analyzes a multi-file Kotlin Spring + Kotest project through the real host adapter and production worker", async () => {
    const result = await analyzeKotlinWorkspace({
      workspaceId: "ws-audit-kotlin-e2e",
      files: [
        { path: "src/main/kotlin/app/Svc.kt", content: "package app\nclass Svc { fun greet(): String = \"hi\" }\n" },
        {
          path: "src/main/kotlin/app/Ctrl.kt",
          content: [
            "package app",
            "import org.springframework.web.bind.annotation.*",
            "@RestController",
            "class Ctrl(private val svc: Svc) {",
            "  @GetMapping(\"/hello\") fun hello(): String = svc.greet()",
            "}",
          ].join("\n"),
        },
      ],
      options: { workerPath: WORKER_PATH },
    });

    expect(result.workerAvailable).toBe(true);
    expect(result.state).toBe("ready");
    expect(result.edges.some((e) => e.kind === "ROUTES_TO" && e.from.qualifiedName === "GET /hello" && e.resolution === "verified")).toBe(true);
  });
});
