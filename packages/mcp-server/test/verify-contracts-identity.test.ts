import { describe, expect, it } from "vitest";

import {
  SERVICE_PATH,
  SERVICE_TS,
  registerFixtureCleanup,
  setup,
  verifyContracts,
  writeFile,
} from "./support/verify-contracts-fixture.js";

/**
 * Names that come from a spec are untrusted text. The contracts check compares them as they are written and
 * sanitises only what it prints: two operations whose paths differ only in a control character are two
 * contracts, and a breaking change in either one must be reported. Each test builds a real git repository and
 * runs the real tool.
 */

registerFixtureCleanup();

const CONTROL_OR_SEPARATOR = /[\p{Cc}\u2028\u2029]/u;
const SPEC = "specs/lookalike.yaml";

/** Every string of a value, object keys included. */
function allStrings(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const item of value) allStrings(item, found);
  else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      found.push(key);
      allStrings(item, found);
    }
  }
  return found;
}

/** One GET operation whose 200 response carries an object with the given required properties. */
function operation(pathKey: string, operationId: string, properties: readonly string[]): string {
  const required = `[${properties.join(", ")}]`;
  const lines = properties.map((name) => `                  ${name}:\n                    type: string\n`).join("");
  return `  ${pathKey}:
    get:
      operationId: ${operationId}
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema:
                type: object
                required: ${required}
                properties:
${lines}`;
}

function spec(operations: readonly string[]): string {
  return `openapi: 3.1.0\ninfo:\n  title: Lookalike\n  version: 1.0.0\npaths:\n${operations.join("")}`;
}

/** The YAML double-quoted escapes \\u0001 and \\u0002 are control characters after parsing. */
const FIRST_KEY = '"/a\\u0001"';
const SECOND_KEY = '"/a\\u0002"';
const FULL = ["id", "name"];
const WITHOUT_NAME = ["id"];

describe("contracts whose names differ only in a control character stay distinct", () => {
  it("a breaking change on the second operation is reported (not merged into the first)", async () => {
    const fixture = setup("identity-second", {
      [SPEC]: spec([operation(FIRST_KEY, "opOne", FULL), operation(SECOND_KEY, "opTwo", FULL)]),
      [SERVICE_PATH]: SERVICE_TS,
    });
    writeFile(
      fixture.root,
      SPEC,
      spec([operation(FIRST_KEY, "opOne", FULL), operation(SECOND_KEY, "opTwo", WITHOUT_NAME)]),
    );

    const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
    expect(allStrings(envelope).filter((text) => CONTROL_OR_SEPARATOR.test(text))).toEqual([]);
  }, 120_000);

  it("a breaking change on the first operation is reported too", async () => {
    const fixture = setup("identity-first", {
      [SPEC]: spec([operation(FIRST_KEY, "opOne", FULL), operation(SECOND_KEY, "opTwo", FULL)]),
      [SERVICE_PATH]: SERVICE_TS,
    });
    writeFile(
      fixture.root,
      SPEC,
      spec([operation(FIRST_KEY, "opOne", WITHOUT_NAME), operation(SECOND_KEY, "opTwo", FULL)]),
    );

    const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.verdict).toBe("blocking_findings");
    expect(allStrings(envelope).filter((text) => CONTROL_OR_SEPARATOR.test(text))).toEqual([]);
  }, 120_000);

  it("removing the second operation is reported", async () => {
    const fixture = setup("identity-removed", {
      [SPEC]: spec([operation(FIRST_KEY, "opOne", FULL), operation(SECOND_KEY, "opTwo", FULL)]),
      [SERVICE_PATH]: SERVICE_TS,
    });
    writeFile(fixture.root, SPEC, spec([operation(FIRST_KEY, "opOne", FULL)]));

    const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
    expect(allStrings(envelope).filter((text) => CONTROL_OR_SEPARATOR.test(text))).toEqual([]);
  }, 120_000);

  it("the same edit on plain paths is breaking (the edit itself is a real breaking change)", async () => {
    const fixture = setup("identity-plain", {
      [SPEC]: spec([operation("/a1", "opOne", FULL), operation("/a2", "opTwo", FULL)]),
      [SERVICE_PATH]: SERVICE_TS,
    });
    writeFile(
      fixture.root,
      SPEC,
      spec([operation("/a1", "opOne", FULL), operation("/a2", "opTwo", WITHOUT_NAME)]),
    );

    const { data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.contractDrift.map((entry) => entry.compatibility)).toContain("breaking_candidate");
    expect(data.verdict).toBe("blocking_findings");
  }, 120_000);

  it("no control character reaches any string of the report, for a name that is only a control-character variant", async () => {
    const fixture = setup("identity-names", {
      [SPEC]: spec([operation(FIRST_KEY, "opOne", FULL)]),
      [SERVICE_PATH]: SERVICE_TS,
    });
    writeFile(fixture.root, SPEC, spec([operation(FIRST_KEY, "opOne", WITHOUT_NAME)]));

    const { envelope, data } = await verifyContracts(fixture, { envelopeStatus: "any" });

    expect(data.contractDrift.length).toBeGreaterThan(0);
    const strings = allStrings(envelope);
    expect(strings.filter((text) => CONTROL_OR_SEPARATOR.test(text))).toEqual([]);
    // The printable form of the route is in the record: the control character became U+FFFD.
    expect(strings.some((text) => text.includes("/a�"))).toBe(true);
  }, 120_000);
});
