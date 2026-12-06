import { describe, expect, it } from "vitest";
import { mapWorkerResponse, type MapContext } from "../src/response-mapper.js";
import { nodeSpanSources } from "../src/node-span.js";

const HASH = "a".repeat(64);

function context(overrides: Partial<MapContext> = {}): MapContext {
  const entries = [
    { relativePath: "src/A.java", content: "class A {\n  void m() {}\n}\n", sourceHash: HASH },
    { relativePath: "src/B.java", content: "class B {}\n", sourceHash: HASH },
  ];
  return {
    expectedId: "analyze:ws",
    language: "java",
    analyzerId: "java-worker",
    analyzerVersion: "0.1.0",
    paths: new Set(entries.map((entry) => entry.relativePath)),
    spanSources: nodeSpanSources(entries),
    ...overrides,
  };
}

function fileNode(path: string): Record<string, unknown> {
  return { kind: "File", qualifiedName: path, language: "java", relativePath: path, attributes: { sourceHash: HASH } };
}

function classNode(path: string, name: string, span?: unknown): Record<string, unknown> {
  return {
    kind: "Class",
    qualifiedName: name,
    language: "java",
    relativePath: path,
    ...(span === undefined ? {} : { span }),
    attributes: {},
  };
}

function response(parts: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "analyze:ws",
    protocolVersion: "1",
    status: "ready",
    worker: { analyzerId: "java-worker", analyzerVersion: "0.1.0" },
    capabilities: { astParse: true, symbolResolution: true, containsEdges: true, callEdges: true, importEdges: true, routeDetection: "x", frameworkLinkers: false },
    coverageRatio: 1,
    unsupportedConstructs: ["reflection"],
    warnings: ["worker warning"],
    diagnostics: [],
    nodes: [fileNode("src/A.java"), fileNode("src/B.java")],
    edges: [],
    evidence: [],
    ...parts,
  };
}

const EVIDENCE = [
  { kind: "ast", analyzerId: "java-worker", analyzerVersion: "0.1.0", rationale: "declared", span: { relativePath: "src/A.java", startLine: 1, endLine: 1, sourceHash: HASH } },
];

describe("mapWorkerResponse", () => {
  it("maps a valid response and carries capabilities, warnings and unsupported constructs", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      response({
        nodes: [fileNode("src/A.java"), fileNode("src/B.java"), classNode("src/A.java", "A", { startLine: 1, endLine: 3 })],
        edges: [{ kind: "CONTAINS", from: { kind: "File", qualifiedName: "src/A.java", relativePath: "src/A.java" }, to: { kind: "Class", qualifiedName: "A", relativePath: "src/A.java" }, resolution: "verified", evidence: EVIDENCE }],
      }),
      context(),
      warnings,
    );
    expect(mapped).not.toBeNull();
    expect(mapped?.state).toBe("ready");
    expect(mapped?.nodes).toHaveLength(3);
    expect(mapped?.edges).toHaveLength(1);
    expect(mapped?.unsupportedConstructs).toEqual(["reflection"]);
    expect(mapped?.workerWarnings).toEqual(["worker warning"]);
    expect(mapped?.capabilities.routeDetection).toBe("x");
    expect(mapped?.nodes.find((node) => node.kind === "Class")?.location).toEqual({
      relativePath: "src/A.java",
      startLine: 1,
      endLine: 3,
      sourceHash: HASH,
    });
    expect(warnings).toEqual([]);
  });

  it("never invents ids: an id the worker sends is not copied", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      response({
        nodes: [{ ...fileNode("src/A.java"), id: "worker-chosen-id" }, fileNode("src/B.java")],
        edges: [
          {
            id: "edge-id",
            kind: "CONTAINS",
            from: { kind: "File", qualifiedName: "src/A.java", relativePath: "src/A.java", id: "x" },
            to: { kind: "File", qualifiedName: "src/B.java", relativePath: "src/B.java" },
            resolution: "heuristic",
            evidence: [],
          },
        ],
      }),
      context(),
      warnings,
    );
    expect(JSON.stringify(mapped)).not.toContain("worker-chosen-id");
    expect(JSON.stringify(mapped)).not.toContain("edge-id");
    for (const node of mapped?.nodes ?? []) expect(Object.keys(node)).not.toContain("id");
    for (const edge of mapped?.edges ?? []) {
      expect(Object.keys(edge)).not.toContain("id");
      expect(Object.keys(edge.from)).not.toContain("id");
    }
  });

  it("rejects node kinds outside the catalog with a warning", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      response({ nodes: [fileNode("src/A.java"), { kind: "Spaceship", qualifiedName: "x", language: "java", relativePath: "src/A.java", attributes: {} }] }),
      context(),
      warnings,
    );
    expect(mapped?.nodes.map((node) => node.kind)).toEqual(["File"]);
    expect(warnings.join("\n")).toContain("kind outside the catalog: Spaceship");
  });

  it("rejects edge kinds and resolutions outside the catalog and endpoints that are not response nodes", () => {
    const warnings: string[] = [];
    const ref = (path: string) => ({ kind: "File", qualifiedName: path, relativePath: path });
    const mapped = mapWorkerResponse(
      response({
        edges: [
          { kind: "TELEPORTS", from: ref("src/A.java"), to: ref("src/B.java"), resolution: "verified", evidence: EVIDENCE },
          { kind: "IMPORTS", from: ref("src/A.java"), to: ref("src/B.java"), resolution: "certain", evidence: [] },
          { kind: "IMPORTS", from: ref("src/A.java"), to: ref("src/Missing.java"), resolution: "heuristic", evidence: [] },
          { kind: "IMPORTS", from: ref("src/A.java"), to: ref("src/B.java"), resolution: "verified", evidence: [] },
          { kind: "IMPORTS", from: ref("src/A.java"), to: ref("src/B.java"), resolution: "heuristic", evidence: [] },
        ],
      }),
      context(),
      warnings,
    );
    expect(mapped?.edges).toHaveLength(1);
    expect(mapped?.edges[0]?.resolution).toBe("heuristic");
    const text = warnings.join("\n");
    expect(text).toContain("edge with a kind outside the catalog: TELEPORTS");
    expect(text).toContain("invalid resolution value: certain");
    expect(text).toContain("endpoint that is not a node of the response");
    expect(text).toContain("verified edge without evidence");
  });

  it("drops nodes of another language or bound to a file that was not sent", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      response({
        nodes: [
          fileNode("src/A.java"),
          { ...classNode("src/A.java", "Py"), language: "python" },
          classNode("src/Other.java", "Ghost"),
          { kind: "UnknownExternal", qualifiedName: "java.util.List", language: "java", attributes: {} },
        ],
      }),
      context(),
      warnings,
    );
    expect(mapped?.nodes.map((node) => node.qualifiedName)).toEqual(["src/A.java", "java.util.List"]);
    expect(warnings.join("\n")).toContain("language python");
    expect(warnings.join("\n")).toContain("file that was not part of the request");
  });

  it("drops an invalid span and says so once, keeping the node", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      response({ nodes: [fileNode("src/A.java"), classNode("src/A.java", "A", { startLine: 2, endLine: 99 })] }),
      context(),
      warnings,
    );
    const node = mapped?.nodes.find((candidate) => candidate.kind === "Class");
    expect(node).toBeDefined();
    expect(node?.location).toBeUndefined();
    expect(warnings.filter((line) => line.includes("invalid node span"))).toHaveLength(1);
  });

  it("returns null for a response id mismatch, a malformed payload or a status outside ready/partial", () => {
    for (const payload of [response({ id: "other" }), null, "text", [], response({ status: "odd" }), response({ nodes: "x" }), response({ edges: undefined })]) {
      expect(mapWorkerResponse(payload, context(), [])).toBeNull();
    }
  });

  it("turns a protocol error response into a null result with the code and message in the skipped list", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      { id: "analyze:ws", protocolVersion: "1", status: "error", error: { code: "GRAMMAR_INTEGRITY_FAILED", message: "asset x does not match the locked SHA-256" } },
      context(),
      warnings,
    );
    expect(mapped).toBeNull();
    expect(warnings[0]).toContain("worker error GRAMMAR_INTEGRITY_FAILED: asset x does not match the locked SHA-256");
  });

  it("reports an error response with a null id (the worker's answer to an oversized request line) by its code and message", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      { id: null, protocolVersion: "1", status: "error", error: { code: "LIMIT_EXCEEDED", message: "the request line is longer than 64000000 bytes" } },
      context(),
      warnings,
    );
    expect(mapped).toBeNull();
    expect(warnings).toEqual(["worker error LIMIT_EXCEEDED: the request line is longer than 64000000 bytes"]);
  });

  it("still reports an id mismatch for an error response that names another request, and for a null id on a non-error response", () => {
    const other: string[] = [];
    expect(
      mapWorkerResponse({ id: "analyze:other", protocolVersion: "1", status: "error", error: { code: "LIMIT_EXCEEDED", message: "x" } }, context(), other),
    ).toBeNull();
    expect(other).toEqual(["worker response id did not match the request id"]);
    const nullReady: string[] = [];
    expect(mapWorkerResponse(response({ id: null }), context(), nullReady)).toBeNull();
    expect(nullReady).toEqual(["worker response id did not match the request id"]);
  });

  it("warns about a worker identity that differs from the adapter but still maps", () => {
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(
      response({ worker: { analyzerId: "java-worker", analyzerVersion: "9.9.9" } }),
      context(),
      warnings,
    );
    expect(mapped).not.toBeNull();
    expect(warnings.join("\n")).toContain("worker identity java-worker@9.9.9 differs from the adapter java-worker@0.1.0");
  });

  it("keeps the partial state and the diagnostics of the worker", () => {
    const mapped = mapWorkerResponse(
      response({ status: "partial", diagnostics: [{ relativePath: "src/A.java", code: "PARSE_BUDGET_EXCEEDED", message: "m", line: 0 }, { nope: 1 }] }),
      context(),
      [],
    );
    expect(mapped?.state).toBe("partial");
    expect(mapped?.diagnostics).toEqual([{ relativePath: "src/A.java", code: "PARSE_BUDGET_EXCEEDED", message: "m", line: 0 }]);
  });

  it("keeps the diagnostics of the two wall-clock guards and maps the response as partial, without an abort", () => {
    const diagnostics = [
      { relativePath: "src/A.java", code: "PARSE_TIME_EXCEEDED", message: "the parse took longer than its time budget", line: 0 },
      { relativePath: "src/B.java", code: "REQUEST_DEADLINE_EXCEEDED", message: "the request deadline was reached", line: 0 },
    ];
    const warnings: string[] = [];
    const mapped = mapWorkerResponse(response({ status: "partial", diagnostics }), context(), warnings);
    expect(mapped?.state).toBe("partial");
    expect(mapped?.diagnostics).toEqual(diagnostics);
    expect(warnings).toEqual([]);
  });

  it("uses a defensive capability set when the worker sends none", () => {
    const mapped = mapWorkerResponse(response({ capabilities: undefined }), context(), []);
    expect(mapped?.capabilities.astParse).toBe(false);
    expect(mapped?.capabilities.routeDetection).toBe("unknown");
  });
});
