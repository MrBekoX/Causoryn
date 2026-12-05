import { describe, expect, it } from "vitest";

import {
  checkContractCompatibility,
  detectContractDrift,
  discoverAsyncApiContracts,
  discoverOpenApiContracts,
  evaluateContractPair,
  type ContractCandidate,
  type ContractCompatibilityFinding,
  type ContractPairEvaluation,
  type DiscoveryOutput,
} from "../src/index.js";
import { parseContractVersion } from "../src/compat-event-version.js";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

interface EventDocSpec {
  readonly version: string;
  readonly direction?: "publish" | "subscribe";
  readonly topic?: string;
  readonly required?: readonly string[];
  readonly properties?: Readonly<Record<string, string>>;
}

function eventDoc(spec: EventDocSpec): string {
  const direction = spec.direction ?? "publish";
  const topic = spec.topic ?? "order.created";
  const properties = spec.properties ?? { orderId: "string", amount: "integer" };
  const required = spec.required ?? ["orderId"];
  return [
    "asyncapi: 2.6.0",
    `info: { title: Events, version: "${spec.version}" }`,
    "channels:",
    `  ${topic}:`,
    `    ${direction}:`,
    "      message:",
    "        payload:",
    "          type: object",
    `          required: [${required.join(", ")}]`,
    "          properties:",
    ...Object.entries(properties).map(([name, type]) => `            ${name}: { type: ${type} }`),
  ].join("\n");
}

function onlyContract(output: DiscoveryOutput): ContractCandidate {
  expect(output.contracts).toHaveLength(1);
  return output.contracts[0] as ContractCandidate;
}

function pair(base: EventDocSpec, target: EventDocSpec): ContractPairEvaluation {
  return evaluateContractPair(
    onlyContract(discoverAsyncApiContracts("ws", "events-v1.yaml", eventDoc(base))),
    onlyContract(discoverAsyncApiContracts("ws", "events-v2.yaml", eventDoc(target))),
  );
}

function ruleIds(evaluation: ContractPairEvaluation): string[] {
  return evaluation.findings.map((finding) => finding.ruleId);
}

function findingOf(findings: readonly ContractCompatibilityFinding[], ruleId: string): ContractCompatibilityFinding | undefined {
  return findings.find((finding) => finding.ruleId === ruleId);
}

function merge(...outputs: DiscoveryOutput[]): DiscoveryOutput {
  return {
    contracts: outputs.flatMap((output) => [...output.contracts]),
    diagnostics: outputs.flatMap((output) => [...output.diagnostics]),
  };
}

const BREAKING = { required: ["orderId", "amount"], properties: { orderId: "string", amount: "integer" } };
const BREAKING_TARGET = { required: ["orderId"], properties: { orderId: "string" } };

/* ------------------------------------------------------------------ */
/* Version parsing                                                     */
/* ------------------------------------------------------------------ */

describe("parseContractVersion", () => {
  it("reads the major line (or 0.minor while major is 0) from semver-like texts", () => {
    expect(parseContractVersion("1.2.3")).toMatchObject({ line: "1", major: 1, minor: 2 });
    expect(parseContractVersion("v2")).toMatchObject({ line: "2", major: 2, minor: 0 });
    expect(parseContractVersion("  3.0 ")).toMatchObject({ line: "3", major: 3 });
    expect(parseContractVersion("0.3.1")).toMatchObject({ line: "0.3", major: 0, minor: 3 });
    expect(parseContractVersion("1.0.0-beta.1")).toMatchObject({ line: "1" });
    expect(parseContractVersion("2.1.0+build.7")).toMatchObject({ line: "2" });
  });

  it("returns undefined for texts that are not versions (never guesses)", () => {
    for (const text of ["", "   ", "abc", "1.x", "1..2", "v", "2024-05-01", "1-beta", "1.2.3.4", "1.2.3 beta", "-1.0.0"]) {
      expect(parseContractVersion(text), text).toBeUndefined();
    }
    expect(parseContractVersion("9".repeat(40) + ".0.0")).toBeUndefined();
  });

  it("handles a hostile megabyte-long text in linear time without throwing", () => {
    const started = Date.now();
    expect(parseContractVersion("1" + ".1".repeat(500_000))).toBeUndefined();
    expect(parseContractVersion(" ".repeat(1_000_000) + "x")).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

/* ------------------------------------------------------------------ */
/* AsyncAPI discovery carries the version                              */
/* ------------------------------------------------------------------ */

describe("AsyncAPI discovery — contractVersion", () => {
  it("carries info.version on every channel candidate", () => {
    const output = discoverAsyncApiContracts("ws", "events.yaml", eventDoc({ version: "1.4.0" }));
    expect(onlyContract(output).contractVersion).toBe("1.4.0");
  });

  it("omits the field when info.version is not a string", () => {
    const text = eventDoc({ version: "1.0.0" }).replace('version: "1.0.0"', "version: 7");
    expect(onlyContract(discoverAsyncApiContracts("ws", "events.yaml", text)).contractVersion).toBeUndefined();
  });
});

/* ------------------------------------------------------------------ */
/* Gate 7b rule (b): breaking change vs major bump                     */
/* ------------------------------------------------------------------ */

describe("event version rule — breaking change without a major bump (gate 7b-b)", () => {
  it("a breaking_candidate change inside the same major line is flagged", () => {
    const evaluation = pair({ version: "1.0.0", ...BREAKING }, { version: "1.1.0", ...BREAKING_TARGET });
    const flagged = findingOf(evaluation.findings, "event-breaking-without-major-bump");
    expect(flagged?.classification).toBe("breaking_candidate");
    expect(flagged?.summary).toContain("1.0.0");
    expect(flagged?.summary).toContain("1.1.0");
    expect(flagged?.evidence.map((span) => span.relativePath)).toEqual(["events-v1.yaml", "events-v2.yaml"]);
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("the same change with a major bump is not flagged by the version rule", () => {
    const evaluation = pair({ version: "1.0.0", ...BREAKING }, { version: "2.0.0", ...BREAKING_TARGET });
    expect(ruleIds(evaluation)).not.toContain("event-breaking-without-major-bump");
    expect(ruleIds(evaluation)).not.toContain("event-major-bump-without-breaking-change");
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("0.x lines: a minor step is the line change, a patch step is not", () => {
    const bumped = pair({ version: "0.1.0", ...BREAKING }, { version: "0.2.0", ...BREAKING_TARGET });
    expect(ruleIds(bumped)).not.toContain("event-breaking-without-major-bump");
    const patched = pair({ version: "0.1.0", ...BREAKING }, { version: "0.1.5", ...BREAKING_TARGET });
    expect(ruleIds(patched)).toContain("event-breaking-without-major-bump");
  });

  it("a version that goes backwards does not count as a bump", () => {
    const evaluation = pair({ version: "2.0.0", ...BREAKING }, { version: "1.0.0", ...BREAKING_TARGET });
    expect(ruleIds(evaluation)).toContain("event-breaking-without-major-bump");
  });

  it("non-breaking changes inside the same major line are not flagged", () => {
    const evaluation = pair(
      { version: "1.0.0", required: ["orderId"], properties: { orderId: "string" } },
      { version: "1.1.0", required: ["orderId"], properties: { orderId: "string", note: "string" } },
    );
    expect(ruleIds(evaluation)).toEqual(["optional-property-added"]);
    expect(evaluation.classification).toBe("backward-safe");
  });

  it("an unreadable version is unknown with a rationale, never a verdict", () => {
    const evaluation = pair({ version: "2024-05-01", ...BREAKING }, { version: "2024-06-01", ...BREAKING_TARGET });
    const note = findingOf(evaluation.findings, "event-version-unparseable");
    expect(note?.classification).toBe("unknown");
    expect(note?.summary).toContain("2024-05-01");
    expect(ruleIds(evaluation)).not.toContain("event-breaking-without-major-bump");
    expect(evaluation.classification).toBe("breaking_candidate");
  });

  it("candidates without any version (hand-built or non-AsyncAPI) get no version findings", () => {
    const openApi = (type: string): string =>
      [
        "openapi: 3.1.0",
        "info: { title: T, version: 1.0.0 }",
        "paths:",
        "  /orders:",
        "    post:",
        "      requestBody:",
        "        content:",
        "          application/json:",
        "            schema: { type: object, required: [a], properties: { a: { type: " + type + " } } }",
      ].join("\n");
    const base = onlyContract(discoverOpenApiContracts("ws", "a.yaml", openApi("integer")));
    const target = onlyContract(discoverOpenApiContracts("ws", "b.yaml", openApi("string")));
    const evaluation = evaluateContractPair(base, target);
    expect(evaluation.classification).toBe("breaking_candidate");
    expect(ruleIds(evaluation).filter((id) => id.startsWith("event-"))).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* Gate 7b inverse info note                                           */
/* ------------------------------------------------------------------ */

describe("event version rule — major bump without a breaking change (inverse note)", () => {
  it("is an informational note: changeKind stays unchanged and the result stays backward-safe", () => {
    const evaluation = pair({ version: "1.0.0" }, { version: "2.0.0" });
    const note = findingOf(evaluation.findings, "event-major-bump-without-breaking-change");
    expect(note?.classification).toBe("backward-safe");
    expect(note?.summary).toContain("1.0.0");
    expect(note?.summary).toContain("2.0.0");
    expect(evaluation.changeKind).toBe("unchanged");
    expect(evaluation.classification).toBe("backward-safe");
    expect(ruleIds(evaluation)).toContain("no-change-detected");
  });

  it("is also emitted next to non-breaking changes but never next to a breaking one", () => {
    const optional = pair(
      { version: "1.0.0", required: ["orderId"], properties: { orderId: "string" } },
      { version: "2.0.0", required: ["orderId"], properties: { orderId: "string", note: "string" } },
    );
    expect(ruleIds(optional)).toContain("event-major-bump-without-breaking-change");
    expect(optional.changeKind).toBe("modified");
    const breaking = pair({ version: "1.0.0", ...BREAKING }, { version: "2.0.0", ...BREAKING_TARGET });
    expect(ruleIds(breaking)).not.toContain("event-major-bump-without-breaking-change");
  });

  it("is not emitted for a minor or patch step", () => {
    expect(ruleIds(pair({ version: "1.0.0" }, { version: "1.5.2" }))).toEqual(["no-change-detected"]);
  });
});

/* ------------------------------------------------------------------ */
/* Gate 7b rule (a): producer/consumer alignment                       */
/* ------------------------------------------------------------------ */

describe("event version rule — producer/consumer alignment (gate 7b-a)", () => {
  const baseOutput = merge(
    discoverAsyncApiContracts("ws", "services/billing/events.yaml", eventDoc({ version: "1.0.0", direction: "publish" })),
    discoverAsyncApiContracts("ws", "services/shipping/events.yaml", eventDoc({ version: "1.2.0", direction: "subscribe" })),
  );

  it("same channel, producer and consumer on different majors: a risk finding in unattachedFindings", () => {
    const target = merge(
      discoverAsyncApiContracts("ws", "services/billing/events.yaml", eventDoc({ version: "2.0.0", direction: "publish" })),
      discoverAsyncApiContracts("ws", "services/shipping/events.yaml", eventDoc({ version: "1.2.0", direction: "subscribe" })),
    );
    const report = checkContractCompatibility(baseOutput, target);
    const mismatch = findingOf(report.unattachedFindings, "event-version-mismatch");
    expect(mismatch?.classification).toBe("risk");
    expect(mismatch?.summary).toContain("order.created");
    expect(mismatch?.summary).toContain("2.0.0");
    expect(mismatch?.summary).toContain("1.2.0");
    expect(mismatch?.evidence.map((span) => span.relativePath).sort()).toEqual([
      "services/billing/events.yaml",
      "services/shipping/events.yaml",
    ]);
    expect(report.classification).toBe("risk");
  });

  it("the same major on both sides is aligned (minor/patch differences are fine)", () => {
    const report = checkContractCompatibility(baseOutput, baseOutput);
    expect(report.unattachedFindings.filter((finding) => finding.ruleId.startsWith("event-version"))).toEqual([]);
  });

  it("different channels never mismatch each other", () => {
    const target = merge(
      discoverAsyncApiContracts("ws", "a.yaml", eventDoc({ version: "1.0.0", direction: "publish", topic: "a.created" })),
      discoverAsyncApiContracts("ws", "b.yaml", eventDoc({ version: "5.0.0", direction: "subscribe", topic: "b.created" })),
    );
    expect(checkContractCompatibility(baseOutput, target).unattachedFindings).toEqual([]);
  });

  it("an unreadable version on one side is unknown, not a mismatch claim", () => {
    const target = merge(
      discoverAsyncApiContracts("ws", "a.yaml", eventDoc({ version: "2024-05-01", direction: "publish" })),
      discoverAsyncApiContracts("ws", "b.yaml", eventDoc({ version: "1.0.0", direction: "subscribe" })),
    );
    const report = checkContractCompatibility(baseOutput, target);
    expect(findingOf(report.unattachedFindings, "event-version-mismatch")).toBeUndefined();
    const unknown = findingOf(report.unattachedFindings, "event-version-unparseable");
    expect(unknown?.classification).toBe("unknown");
    expect(unknown?.summary).toContain("order.created");
  });

  it("many documents on one channel stay one bounded finding per channel", () => {
    const docs: DiscoveryOutput[] = [];
    for (let index = 0; index < 60; index += 1) {
      docs.push(
        discoverAsyncApiContracts("ws", `p${String(index)}.yaml`, eventDoc({ version: `${String(index + 1)}.0.0`, direction: "publish" })),
        discoverAsyncApiContracts("ws", `c${String(index)}.yaml`, eventDoc({ version: `${String(index + 100)}.0.0`, direction: "subscribe" })),
      );
    }
    const report = checkContractCompatibility(baseOutput, merge(...docs));
    const mismatches = report.unattachedFindings.filter((finding) => finding.ruleId === "event-version-mismatch");
    expect(mismatches).toHaveLength(1);
    expect((mismatches[0] as ContractCompatibilityFinding).summary.length).toBeLessThan(1_500);
  });

  it("is independent of the input order and reaches detectContractDrift's unattached findings", () => {
    const targetDocs = [
      discoverAsyncApiContracts("ws", "services/billing/events.yaml", eventDoc({ version: "2.0.0", direction: "publish" })),
      discoverAsyncApiContracts("ws", "services/shipping/events.yaml", eventDoc({ version: "1.2.0", direction: "subscribe" })),
    ];
    const forward = checkContractCompatibility(baseOutput, merge(...targetDocs));
    const reversed = checkContractCompatibility(baseOutput, merge(...[...targetDocs].reverse()));
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(forward));

    const drift = detectContractDrift({
      base: baseOutput,
      target: merge(...targetDocs),
      baseEdges: [],
      targetEdges: [],
    });
    expect(drift.unattachedFindings.some((finding) => finding.ruleId === "event-version-mismatch")).toBe(true);
  });
});
