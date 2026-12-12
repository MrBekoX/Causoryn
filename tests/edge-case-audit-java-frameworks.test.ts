/**
 * Spec-grounded edge-case mock project tests for Java frameworks (Spring MVC 6.2/7.x,
 * Jakarta REST 3.1/4.0, JUnit 4/5, TestNG) and host-to-worker adapter diagnostics.
 *
 * Tests prefixed `GAP-nn:` or `GAP-Ann:` assert the spec-correct honest behaviour for
 * confirmed defects (expected to fail red until fixed in production code).
 * Tests prefixed `NG-nn:` assert documented syntactic-L2 non-goal degradation.
 */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeJavaWorkspace } from "../adapters/jvm-php/src/index.js";
import { analyzeJava, edgeLines, edges, names, node, runProductionWorker } from "./fixtures/java/harness.js";
import { WORKER_DIST_DIR } from "./helpers/tree-sitter-worker-process.js";

const WORKER_PATH = path.join(WORKER_DIST_DIR, "worker.mjs");

describe("Java frameworks & host adapter — GAP defects", () => {
  // Spec: Jakarta REST 3.1 / 4.0 §3.3.1 (Visibility: only public instance methods may be exposed as resource methods)
  // URL: https://jakarta.ee/specifications/restful-ws/4.0/jakarta-restful-ws-spec-4.0.html
  it("GAP-09: Jakarta REST non-public and static @GET resource methods must not emit endpoints", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/UserResource.java",
        content: [
          "package app;",
          "import jakarta.ws.rs.*;",
          "@Path(\"/users\")",
          "public class UserResource {",
          "  @GET @Path(\"/priv\") private String hidden() { return \"\"; }",
          "  @GET @Path(\"/pkg\") String pkgPrivate() { return \"\"; }",
          "  @GET @Path(\"/prot\") protected String protMethod() { return \"\"; }",
          "  @GET @Path(\"/stat\") public static String staticMethod() { return \"\"; }",
          "  @GET @Path(\"/ok\") public String valid() { return \"ok\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      names(response, "Endpoint"),
      "GAP-09: only public non-static resource method GET /users/ok may be emitted",
    ).toEqual(["GET /users/ok"]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["GET /users/ok -> app.UserResource.valid verified"]);
  });

  // Spec: Jakarta REST 3.1 / 4.0 §3.6 (Annotation Inheritance — conflicting interfaces precedence is implementation-specific)
  // URL: https://jakarta.ee/specifications/restful-ws/4.0/jakarta-restful-ws-spec-4.0.html
  it("GAP-10A: Jakarta REST §3.6 conflicting multi-interface @GET/@POST must be heuristic, never verified", async () => {
    const response = await analyzeJava([
      { path: "src/main/java/app/ApiA.java", content: "package app;\nimport jakarta.ws.rs.*;\npublic interface ApiA { @GET String handle(); }\n" },
      { path: "src/main/java/app/ApiB.java", content: "package app;\nimport jakarta.ws.rs.*;\npublic interface ApiB { @POST String handle(); }\n" },
      {
        path: "src/main/java/app/ItemResource.java",
        content: [
          "package app;",
          "import jakarta.ws.rs.*;",
          "@Path(\"/items\")",
          "public class ItemResource implements ApiA, ApiB {",
          "  @Override public String handle() { return \"x\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    const itemRoutes = edges(response, "ROUTES_TO").filter((e) => e.to.qualifiedName === "app.ItemResource.handle");
    expect(
      itemRoutes.some((e) => e.resolution === "verified"),
      `GAP-10A: conflicting multi-interface @GET/@POST must be heuristic, got: ${itemRoutes.map((e) => `${e.from.qualifiedName} ${e.resolution}`).join(", ")}`,
    ).toBe(false);
  });

  // Spec: Jakarta REST 3.1 / 4.0 §3.6 ("inheritance of class or interface annotations is not supported" — Jersey extension diverges from portable spec)
  // URL: https://jakarta.ee/specifications/restful-ws/4.0/jakarta-restful-ws-spec-4.0.html
  it("GAP-10B: Jakarta REST §3.6 non-portable interface @Path inheritance (Jersey-only) must not be verified", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/BaseApi.java",
        content: [
          "package app;",
          "import jakarta.ws.rs.*;",
          "@Path(\"/v1\")",
          "public interface BaseApi { @GET String ping(); }",
        ].join("\n"),
      },
      {
        path: "src/main/java/app/PingResource.java",
        content: [
          "package app;",
          "public class PingResource implements BaseApi {",
          "  @Override public String ping() { return \"ok\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    const pingRoutes = edges(response, "ROUTES_TO").filter((e) => e.to.qualifiedName === "app.PingResource.ping");
    expect(pingRoutes).toHaveLength(1);
    expect(
      pingRoutes.some((e) => e.resolution === "verified"),
      `GAP-10B: non-portable class/interface @Path inheritance violates Jakarta REST §3.6 and must not be verified, got: ${pingRoutes.map((e) => `${e.from.qualifiedName} ${e.resolution}`).join(", ")}`,
    ).toBe(false);
    expect(pingRoutes[0]?.resolution).toBe("heuristic");
    expect(pingRoutes[0]?.ambiguity?.reason).toMatch(/Jakarta REST 3\.6|non-portable|Jersey/i);
  });

  // Spec: JUnit 4.13.2 BlockJUnit4ClassRunner.validateTestMethods (TestClass scans superclasses; any invalid @Test aborts subclass)
  // URL: https://junit.org/junit4/javadoc/4.13.2/org/junit/runners/BlockJUnit4ClassRunner.html
  it("GAP-16: JUnit 4 inherited invalid @Test method fails validation for the entire concrete subclass", async () => {
    const response = await analyzeJava([
      {
        path: "src/test/java/app/BaseTest.java",
        content: [
          "package app;",
          "import org.junit.Test;",
          "public abstract class BaseTest {",
          "  @Test public void bad(int x) {}",
          "}",
        ].join("\n"),
      },
      {
        path: "src/test/java/app/SubTest.java",
        content: [
          "package app;",
          "import org.junit.Test;",
          "public class SubTest extends BaseTest {",
          "  @Test public void good() {}",
          "}",
        ].join("\n"),
      },
    ]);

    expect(
      names(response, "Test"),
      "GAP-16: BlockJUnit4ClassRunner fails validation for SubTest when BaseTest declares an invalid @Test(int)",
    ).toEqual([]);
  });

  // Refuted by live Spring oracle SPR-MISC-03 (tests/fixtures/standard/jvm/SPR-MISC-03/expected.json):
  // spring-webmvc 6.2.19 and 7.1.0 RequestMappingHandlerMapping DO register static @GetMapping handler methods.
  // URL: https://docs.spring.io/spring-framework/reference/web/webmvc/mvc-controller/ann-requestmapping.html
  it("GAP-17 (refuted by oracle SPR-MISC-03): Spring MVC static @GetMapping method is registered as a verified Endpoint and ROUTES_TO", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/HealthController.java",
        content: [
          "package app;",
          "import org.springframework.web.bind.annotation.*;",
          "@RestController",
          "public class HealthController {",
          "  @GetMapping(\"/ping\") public static String ping() { return \"pong\"; }",
          "  @GetMapping(\"/ok\") public String ok() { return \"ok\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Endpoint")).toEqual(["GET /ok", "GET /ping"]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual([
      "GET /ok -> app.HealthController.ok verified",
      "GET /ping -> app.HealthController.ping verified",
    ]);
  });

  // Spec: Spring PathPattern Javadoc (/{id:[0-9]+}) vs Causoryn PROTOCOL.md:273 unsupportedConstructs
  // URL: https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/web/util/pattern/PathPattern.html
  it("GAP-18: Spring regex path segment must not silently emit verified without warning while listed in unsupportedConstructs", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/ItemController.java",
        content: [
          "package app;",
          "import org.springframework.web.bind.annotation.*;",
          "@RestController",
          "@RequestMapping(\"/items\")",
          "public class ItemController {",
          "  @GetMapping(\"/{id:[0-9]+}\")",
          "  public String get(@PathVariable String id) { return id; }",
          "}",
        ].join("\n"),
      },
    ]);

    const listsUnsupported = response.unsupportedConstructs.includes("route-paths-with-regular-expression-segments");
    const regexRoutes = edges(response, "ROUTES_TO").filter((e) => e.from.qualifiedName.includes("{id:[0-9]+}"));
    const silentlyVerified = listsUnsupported && regexRoutes.some((e) => e.resolution === "verified") && response.warnings.length === 0;
    expect(
      silentlyVerified,
      "GAP-18: doc-vs-code contradiction — route-paths-with-regular-expression-segments is listed unsupported yet emitted verified with zero warnings",
    ).toBe(false);
  });

  // Audit finding A-11 (part a): Spring composed annotation via wildcard import under incomplete:true
  // Spec: Spring MergedAnnotations / JLS §7.5.2 (wildcard imports under incomplete analysis)
  // URL: https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/core/annotation/AliasFor.html
  it("GAP-A11a: Spring composed annotation imported via wildcard under incomplete:true must downgrade to heuristic", async () => {
    const meta = {
      path: "src/main/java/meta/ApiGet.java",
      content: [
        "package meta;",
        "import org.springframework.core.annotation.AliasFor;",
        "import org.springframework.web.bind.annotation.*;",
        "@RequestMapping(method = RequestMethod.GET)",
        "public @interface ApiGet {",
        "  @AliasFor(annotation = RequestMapping.class, attribute = \"path\")",
        "  String[] value() default {};",
        "}",
      ].join("\n"),
    };
    const controller = {
      path: "src/main/java/web/OrderController.java",
      content: [
        "package web;",
        "import meta.*;",
        "import org.springframework.web.bind.annotation.RestController;",
        "@RestController",
        "public class OrderController {",
        "  @ApiGet(\"/orders\") public String list() { return \"\"; }",
        "}",
      ].join("\n"),
    };

    const incomplete = await analyzeJava([meta, controller], { incomplete: true });
    const incompleteEdge = edges(incomplete, "ROUTES_TO", "GET /orders", "web.OrderController.list")[0];
    expect(incompleteEdge).toBeDefined();
    expect(
      incompleteEdge?.resolution,
      "GAP-A11a: wildcard-imported composed @ApiGet under incomplete:true must downgrade to heuristic",
    ).toBe("heuristic");
  });

  // Audit finding A-11 (part b): Duplicate composed annotation declarations across two files
  it("GAP-A11b: duplicate Spring composed @ApiGet declarations across two files must not emit verified ROUTES_TO", async () => {
    const meta = {
      path: "src/main/java/meta/ApiGet.java",
      content: [
        "package meta;",
        "import org.springframework.core.annotation.AliasFor;",
        "import org.springframework.web.bind.annotation.*;",
        "@RequestMapping(method = RequestMethod.GET)",
        "public @interface ApiGet {",
        "  @AliasFor(annotation = RequestMapping.class, attribute = \"path\")",
        "  String[] value() default {};",
        "}",
      ].join("\n"),
    };
    const dupMeta = {
      path: "src/main/java/meta/ApiGetDup.java",
      content: [
        "package meta;",
        "import org.springframework.core.annotation.AliasFor;",
        "import org.springframework.web.bind.annotation.*;",
        "@RequestMapping(method = RequestMethod.POST)",
        "public @interface ApiGet {",
        "  @AliasFor(annotation = RequestMapping.class, attribute = \"path\")",
        "  String[] value() default {};",
        "}",
      ].join("\n"),
    };
    const controller = {
      path: "src/main/java/web/OrderController.java",
      content: [
        "package web;",
        "import meta.*;",
        "import org.springframework.web.bind.annotation.RestController;",
        "@RestController",
        "public class OrderController {",
        "  @ApiGet(\"/orders\") public String list() { return \"\"; }",
        "}",
      ].join("\n"),
    };
    const duplicated = await analyzeJava([meta, dupMeta, controller]);
    const dupEdges = edges(duplicated, "ROUTES_TO").filter((e) => e.to.qualifiedName === "web.OrderController.list");
    expect(
      dupEdges.some((e) => e.resolution === "verified"),
      `GAP-A11b: duplicate @ApiGet declarations must not emit verified ROUTES_TO, got: ${dupEdges.map((e) => `${e.from.qualifiedName} ${e.resolution}`).join(", ")}`,
    ).toBe(false);
  });

  // Audit finding A-12: Host adapter omits FILES_NOT_SENT and misreports workerAvailable:false when all files are withheld
  // Spec: docs/en/language-analyzers.md §3.1 (Incomplete requests) & adapters/jvm-php/README.md
  it("GAP-A12: analyzeJavaWorkspace when all files are withheld (>2 MiB) must emit FILES_NOT_SENT and not misreport workerAvailable:false", async () => {
    const oversized = `package app;\npublic class Huge {\n  // ${"x".repeat(2_000_100)}\n}\n`;
    const result = await analyzeJavaWorkspace({
      workspaceId: "ws-audit-a12",
      files: [{ path: "src/main/java/app/Huge.java", content: oversized }],
      options: { workerPath: WORKER_PATH },
    });

    expect(result.state).toBe("partial");
    expect(result.warnings.join("\n")).toContain("was not sent to the Java worker");
    expect(
      result.diagnostics.map((d) => d.code),
      "GAP-A12: all-withheld run must still emit FILES_NOT_SENT diagnostic",
    ).toContain("FILES_NOT_SENT");
    expect(
      result.workerAvailable,
      "GAP-A12: withholding oversized files must not falsely claim workerAvailable: false",
    ).toBe(true);
  });
});

describe("Java documented framework non-goals (NG-03, NG-06)", () => {
  // Spec: Antoniadis et al. PLDI 2020 (JackEE) & Spring Functional Endpoints (RouterFunction)
  it("NG-03: Lombok-generated getters and Spring RouterFunction degrade honestly without fabricated edges", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/Model.java",
        content: [
          "package app;",
          "import lombok.Getter;",
          "@Getter",
          "public class Model { private String name; }",
        ].join("\n"),
      },
      {
        path: "src/main/java/app/App.java",
        content: [
          "package app;",
          "import org.springframework.web.servlet.function.RouterFunctions;",
          "public class App {",
          "  void use(Model m) { m.getName(); }",
          "  Object routes() { return RouterFunctions.route(); }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(edgeLines(response, "CALLS")).toContain("app.App.use -> m.getName unresolved");
    expect(names(response, "Endpoint")).toEqual([]);
    expect(response.unsupportedConstructs).toContain("annotation-processors-and-generated-sources (Lombok, MapStruct, Dagger)");
    expect(response.unsupportedConstructs).toContain("spring-functional-endpoints (RouterFunction)");
  });

  // Spec: Spring @AliasFor Javadoc (6.2 implicit name override removed in Spring 7.0)
  // URL: https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/core/annotation/AliasFor.html
  it("NG-06: Spring meta-annotation overriding path by attribute name without @AliasFor downgrades to heuristic", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/LegacyGet.java",
        content: [
          "package app;",
          "import org.springframework.web.bind.annotation.*;",
          "@RequestMapping(method = RequestMethod.GET)",
          "public @interface LegacyGet { String[] path() default {}; }",
        ].join("\n"),
      },
      {
        path: "src/main/java/app/LegacyController.java",
        content: [
          "package app;",
          "import org.springframework.web.bind.annotation.RestController;",
          "@RestController",
          "public class LegacyController {",
          "  @LegacyGet(path = \"/legacy\") public String handle() { return \"ok\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    const route = edges(response, "ROUTES_TO").find((e) => e.to.qualifiedName === "app.LegacyController.handle");
    expect(route?.resolution).toBe("heuristic");
  });
});

describe("Java extra framework spec edge cases (Spring 6+, JAX-RS §3.6, JUnit 5, TestNG, production worker)", () => {
  // Spec: Spring 6.0+ RequestMappingHandlerMapping.isHandler — @RequestMapping alone without @Controller is NOT a handler
  it("ignores type-level @RequestMapping without @Controller/@RestController stereotype (Spring 6+)", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/NotAHandler.java",
        content: [
          "package app;",
          "import org.springframework.web.bind.annotation.*;",
          "@RequestMapping(\"/ghost\")",
          "public class NotAHandler {",
          "  @GetMapping(\"/x\") public String x() { return \"\"; }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Endpoint")).toEqual([]);
  });

  // Spec: Jakarta REST §3.6 all-or-nothing method inheritance & §3.3 sub-resource locators
  it("suppresses inherited JAX-RS @GET when override adds @PathParam, and omits sub-resource locators", async () => {
    const response = await analyzeJava([
      {
        path: "src/main/java/app/BaseRes.java",
        content: [
          "package app;",
          "import jakarta.ws.rs.*;",
          "public interface BaseRes {",
          "  @GET @Path(\"/{id}\") String fetch(@PathParam(\"id\") String id);",
          "  @GET @Path(\"/clean\") String clean();",
          "}",
        ].join("\n"),
      },
      {
        path: "src/main/java/app/ConcreteRes.java",
        content: [
          "package app;",
          "import jakarta.ws.rs.*;",
          "@Path(\"/res\")",
          "public class ConcreteRes implements BaseRes {",
          "  @Override public String fetch(@PathParam(\"id\") String id) { return id; }",
          "  @Override public String clean() { return \"ok\"; }",
          "  @Path(\"/sub\") public Object subLocator() { return null; }",
          "}",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Endpoint")).toEqual(["GET /res/clean"]);
    expect(edgeLines(response, "ROUTES_TO")).toEqual(["GET /res/clean -> app.ConcreteRes.clean verified"]);
  });

  // Spec: JUnit 5 @Nested in abstract base + overridden @Test skipped; TestNG class-level @Test, @Ignore, main() excluded
  it("handles JUnit 5 abstract @Nested and overridden @Test, plus TestNG class-level @Test, @Ignore, and main() exclusion", async () => {
    const response = await analyzeJava([
      {
        path: "src/test/java/app/AbstractJ5.java",
        content: [
          "package app;",
          "import org.junit.jupiter.api.*;",
          "public abstract class AbstractJ5 {",
          "  @Test void overridden() {}",
          "  @Nested class InnerSuite { @Test void nestedRuns() {} }",
          "}",
        ].join("\n"),
      },
      {
        path: "src/test/java/app/ConcreteJ5.java",
        content: [
          "package app;",
          "public class ConcreteJ5 extends AbstractJ5 {",
          "  @Override void overridden() {}",
          "}",
        ].join("\n"),
      },
      {
        path: "src/test/java/app/NgSuite.java",
        content: [
          "package app;",
          "import org.testng.annotations.*;",
          "@Test",
          "public class NgSuite {",
          "  public void runs() {}",
          "  public static void main(String[] args) {}",
          "  @Test @Ignore public void skippedOwnTest() {}",
          "}",
        ].join("\n"),
      },
      {
        path: "src/test/java/app/NgIgnoredClass.java",
        content: [
          "package app;",
          "import org.testng.annotations.*;",
          "@Ignore @Test",
          "public class NgIgnoredClass {",
          "  public void disabledByClass() {}",
          "}",
        ].join("\n"),
      },
    ]);

    expect(names(response, "Test")).toContain("app.AbstractJ5.InnerSuite.nestedRuns");
    expect(names(response, "Test")).not.toContain("app.AbstractJ5.overridden");
    expect(names(response, "Test")).toContain("app.NgSuite.runs");
    expect(names(response, "Test")).not.toContain("app.NgSuite.main");
    expect(names(response, "Test")).not.toContain("app.NgSuite.skippedOwnTest");
    expect(names(response, "Test")).not.toContain("app.NgIgnoredClass.disabledByClass");
    expect(node(response, "Test", "app.NgSuite.runs")?.attributes["framework"]).toBe("testng");
  });

  // Verify the real production child-process worker matches on a multi-file mock project.
  it("runs a multi-file Java mock project through the production worker child process", async () => {
    const files = [
      { path: "src/main/java/app/Service.java", content: "package app;\npublic class Service { public String hi() { return \"hi\"; } }\n" },
      {
        path: "src/main/java/app/ApiController.java",
        content: [
          "package app;",
          "import org.springframework.web.bind.annotation.*;",
          "@RestController",
          "public class ApiController {",
          "  private final Service svc = new Service();",
          "  @GetMapping(\"/hi\") public String hi() { return svc.hi(); }",
          "}",
        ].join("\n"),
      },
    ];
    const run = await runProductionWorker(files);
    expect(run.exitCode).toBe(0);
    expect(run.stderr).toBe("");
    const resp = run.responses[0] as { status: string; nodes: { kind: string; qualifiedName: string }[] };
    expect(resp.status).toBe("ready");
    expect(resp.nodes.some((n) => n.kind === "Endpoint" && n.qualifiedName === "GET /hi")).toBe(true);
  });
});
