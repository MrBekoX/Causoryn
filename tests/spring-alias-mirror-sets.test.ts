/**
 * The attributes of a composed Spring mapping annotation, placed as `AnnotationTypeMapping` does it: the elements that alias one attribute (at any level of composition) form one mirror set at the root,
 * the written value of a set wins over its defaults, and every route rests on attributes the algorithm places without doubt. A form whose meaning differs between Spring 6.2 and 7 (an element that
 * overrides a meta attribute by name), a mapping annotation that the request does not declare, and several mapping annotations on one declaration are guesses, never `verified`.
 */
import { describe, expect, it } from "vitest";
import { analyzeJava, edges } from "./fixtures/java/harness.js";

const HEAD = "package p;\nimport java.lang.annotation.*;\nimport org.springframework.core.annotation.AliasFor;\nimport org.springframework.web.bind.annotation.*;\n\n@Target({ElementType.METHOD, ElementType.TYPE, ElementType.ANNOTATION_TYPE})\n@Retention(RetentionPolicy.RUNTIME)\n";
const file = (name: string, body: string): { path: string; content: string } => ({ path: `src/main/java/p/${name}.java`, content: `${body}\n` });
const controller = (index: number, use: string): { path: string; content: string } =>
  file(`A${String(index)}`, `package p;\nimport org.springframework.web.bind.annotation.*;\n\n@RestController\n@RequestMapping("/a${String(index)}")\npublic class A${String(index)} {\n  ${use}\n  public String h() { return ""; }\n}`);

/** `VERB path resolution` for every route of the request, from the endpoint nodes and their ROUTES_TO edges. */
async function routes(files: readonly { path: string; content: string }[]): Promise<string[]> {
  const response = await analyzeJava(files);
  const found: string[] = [];
  for (const endpoint of response.nodes.filter((candidate) => candidate.kind === "Endpoint")) {
    for (const edge of edges(response, "ROUTES_TO", endpoint.qualifiedName)) found.push(`${String(endpoint.attributes["method"])} ${String(endpoint.attributes["path"])} ${edge.resolution}`);
  }
  return found.sort();
}

const JSON_GET = file("JsonGet", `${HEAD}@RequestMapping(method = RequestMethod.GET, produces = "application/json")\npublic @interface JsonGet {\n  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] value() default {};\n  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] path() default {};\n}`);

describe("the mirror sets of a composed mapping annotation", () => {
  const admin = file("AdminGet", `${HEAD}@JsonGet\npublic @interface AdminGet {\n  @AliasFor(annotation = JsonGet.class) String[] value() default {};\n  @AliasFor(annotation = RequestMapping.class) String[] path() default {};\n}`);

  it("joins an element that aliases a meta-annotation and one that aliases the root attribute into one set", async () => {
    const found = await routes([JSON_GET, admin, controller(0, "@AdminGet"), controller(1, '@AdminGet("/x")'), controller(2, '@AdminGet(path = "/y")'), controller(3, '@AdminGet(value = "/z")')]);
    expect(found).toEqual(["GET /a0 verified", "GET /a1/x verified", "GET /a2/y verified", "GET /a3/z verified"]);
  });

  it("replaces the value that a meta-annotation writes with the written value of the set, or with the default", async () => {
    const meta = file("AdminGet", `${HEAD}@JsonGet(path = "/admin")\npublic @interface AdminGet {\n  @AliasFor(annotation = JsonGet.class) String[] value() default {};\n  @AliasFor(annotation = RequestMapping.class) String[] path() default {};\n}`);
    const found = await routes([JSON_GET, meta, controller(0, "@AdminGet"), controller(1, '@AdminGet("/x")'), controller(2, '@AdminGet(path = "/y")')]);
    expect(found).toEqual(["GET /a0 verified", "GET /a1/x verified", "GET /a2/y verified"]);
  });

  it("treats a written value that equals the default as the default", async () => {
    const level = file("C1", `${HEAD}@RequestMapping(method = RequestMethod.GET, path = "/base")\npublic @interface C1 {\n  @AliasFor(annotation = RequestMapping.class, attribute = "path") String[] value() default {};\n}`);
    const top = file("C2", `${HEAD}@C1("/mid")\npublic @interface C2 {\n  @AliasFor(annotation = C1.class) String[] value() default {"/d2"};\n}`);
    const found = await routes([level, top, controller(0, "@C2"), controller(1, '@C2("/u")'), controller(2, '@C2("/d2")')]);
    expect(found).toEqual(["GET /a0/d2 verified", "GET /a1/u verified", "GET /a2/d2 verified"]);
  });

  it("makes a guess of an element that overrides a meta attribute by its name (Spring 6.2 and 7 differ)", async () => {
    const convention = file("Q1", `${HEAD}@RequestMapping(method = RequestMethod.GET)\npublic @interface Q1 {\n  String[] path() default {};\n}`);
    const found = await routes([convention, controller(0, '@Q1(path = "/x")'), controller(1, "@Q1")]);
    expect(found).toEqual(["GET /a0 heuristic", "GET /a1 heuristic"]);
  });

  it("makes a guess of a declaration that carries two mapping annotations", async () => {
    const found = await routes([controller(0, '@GetMapping("/a") @PostMapping("/b")')]);
    expect(found.every((line) => line.endsWith(" heuristic"))).toBe(true);
    expect(found.length).toBeGreaterThan(0);
  });

  it("makes a guess of an alias to an annotation that the request does not declare", async () => {
    const outside = file("Ext", `${HEAD}@com.example.Mapping\npublic @interface Ext {\n  @AliasFor(annotation = com.example.Mapping.class, attribute = "path") String[] value() default {};\n}`);
    const found = await routes([outside, controller(0, '@Ext("/x")')]);
    expect(found.every((line) => !line.endsWith(" verified"))).toBe(true);
  });
});
