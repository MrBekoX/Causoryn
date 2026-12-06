import { z } from "zod";

/**
 * Structural SARIF 2.1.0 validator for the `causoryn check` tests.
 *
 * The official OASIS JSON schema (`sarif-schema-2.1.0.json`, errata01) is kept as a
 * reference in raw/context-inject/standards/, but it is governed by the OASIS IPR
 * policy ("RF on RAND Terms"), not by a plain permissive licence, so it is not
 * vendored into this MIT repository. This Zod schema is derived from it by hand and is
 * deliberately stricter than the official one: every object is strict, so a property
 * the emitter adds without a decision fails the test. It covers exactly the SARIF
 * objects `causoryn check` may emit (sarifLog, run, tool, toolComponent,
 * reportingDescriptor, result, location, physicalLocation, artifactLocation, region,
 * message, suppression, invocation, notification).
 */

const LEVEL = z.enum(["none", "note", "warning", "error"]);

const MESSAGE = z.strictObject({ text: z.string().min(1) });

const ARTIFACT_LOCATION = z
  .strictObject({
    uri: z.string().min(1).optional(),
    uriBaseId: z.string().min(1).optional(),
    description: MESSAGE.optional(),
  })
  .superRefine((value, ctx) => {
    // SARIF 3.4.4: a relative reference needs uriBaseId; an absolute URI forbids it.
    if (value.uri === undefined) return;
    const absolute = /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value.uri);
    if (!absolute && value.uriBaseId === undefined) {
      ctx.addIssue({ code: "custom", message: "a relative uri needs uriBaseId" });
    }
    if (absolute && value.uriBaseId !== undefined) {
      ctx.addIssue({ code: "custom", message: "an absolute uri forbids uriBaseId" });
    }
  });

const REGION = z.strictObject({
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1).optional(),
  startColumn: z.number().int().min(1).optional(),
  endColumn: z.number().int().min(1).optional(),
});

const PHYSICAL_LOCATION = z.strictObject({
  artifactLocation: ARTIFACT_LOCATION,
  region: REGION.optional(),
});

const LOCATION = z.strictObject({ physicalLocation: PHYSICAL_LOCATION });

const SUPPRESSION = z.strictObject({
  kind: z.enum(["inSource", "external"]),
  status: z.enum(["accepted", "underReview", "rejected"]).optional(),
  justification: z.string().optional(),
});

const RESULT = z.strictObject({
  ruleId: z.string().min(1),
  ruleIndex: z.number().int().min(0),
  level: LEVEL,
  message: MESSAGE,
  locations: z.array(LOCATION).optional(),
  partialFingerprints: z.record(z.string(), z.string().min(1)).optional(),
  suppressions: z.array(SUPPRESSION).optional(),
});

const REPORTING_DESCRIPTOR = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1).optional(),
  shortDescription: MESSAGE.optional(),
  defaultConfiguration: z.strictObject({ level: LEVEL }).optional(),
  helpUri: z.string().url().optional(),
});

const NOTIFICATION = z.strictObject({
  message: MESSAGE,
  level: LEVEL,
  descriptor: z.strictObject({ id: z.string().min(1) }).optional(),
});

const INVOCATION = z.strictObject({
  executionSuccessful: z.boolean(),
  toolExecutionNotifications: z.array(NOTIFICATION).optional(),
});

const RUN = z.strictObject({
  tool: z.strictObject({
    driver: z.strictObject({
      name: z.string().min(1),
      version: z.string().min(1).optional(),
      informationUri: z.string().url().optional(),
      rules: z.array(REPORTING_DESCRIPTOR).optional(),
    }),
  }),
  originalUriBaseIds: z.record(z.string(), ARTIFACT_LOCATION).optional(),
  invocations: z.array(INVOCATION).optional(),
  results: z.array(RESULT).optional(),
});

export const SARIF_LOG = z.strictObject({
  $schema: z.string().url().optional(),
  version: z.literal("2.1.0"),
  runs: z.array(RUN).min(1),
});

export type SarifLogShape = z.infer<typeof SARIF_LOG>;

/** Parses `text` as JSON and validates it; throws a readable error on any violation. */
export function parseSarifOrThrow(text: string): SarifLogShape {
  const parsed: unknown = JSON.parse(text);
  const checked = SARIF_LOG.safeParse(parsed);
  if (!checked.success) {
    throw new Error(`SARIF structure invalid: ${checked.error.message}`);
  }
  const log = checked.data;
  for (const run of log.runs) {
    const rules = run.tool.driver.rules ?? [];
    const ids = rules.map((rule) => rule.id);
    if (new Set(ids).size !== ids.length) throw new Error("duplicate rule ids in tool.driver.rules");
    for (const result of run.results ?? []) {
      if (rules[result.ruleIndex]?.id !== result.ruleId) {
        throw new Error(`ruleIndex ${String(result.ruleIndex)} does not point at rule ${result.ruleId}`);
      }
    }
  }
  return log;
}
