import { z } from "zod";

import { DEFAULT_INDEXED_ADAPTERS } from "../../composition/index.js";
import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { SCHEMA_VERSION, SERVER_NAME, SERVER_VERSION, TOOL_NAMES } from "../../version.js";
import type { ServiceDeps } from "../shared/service-deps.js";

/**
 * The protocol revision this server reports in `data.protocol.revision`. It is a
 * fixed value of Causoryn's own, not the SDK's: the SDK's constant moves with the
 * SDK version, and the envelope bytes must not.
 */
export const PROTOCOL_REVISION_REPORTED = "2025-11-25";

export const GetCapabilitiesInputSchema = z.strictObject({
  workspace: z.string().min(1).optional(),
});

export const CapabilitiesDataSchema = z.strictObject({
  server: z.strictObject({
    name: z.string(),
    version: z.string(),
    schemaVersion: z.string(),
  }),
  protocol: z.strictObject({ revision: z.string() }),
  adapters: z.array(
    z.strictObject({
      language: z.string(),
      analyzerId: z.string(),
      version: z.string(),
      levels: z.strictObject({
        astParse: z.string(),
        symbolResolution: z.string(),
        frameworkLinkers: z.string(),
      }),
    }),
  ),
  limits: z.strictObject({
    maxFiles: z.number().int().positive(),
    maxFileBytes: z.number().int().positive(),
    maxNodes: z.number().int().positive(),
    maxSymbols: z.number().int().positive(),
    maxDepth: z.number().int().positive(),
    maxPaths: z.number().int().positive(),
  }),
  tools: z.array(z.string()),
});

/**
 * `activeToolNames` is the tool list of the active profile (what `tools/list`
 * advertises). Without it the static legacy catalog is returned, which is only
 * correct for direct callers that have no server profile.
 */
export function getCapabilities(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof GetCapabilitiesInputSchema>,
  activeToolNames?: readonly string[],
): Envelope {
  if (input.workspace !== undefined) {
    const decision = deps.policy.authorizeRoot(input.workspace);
    if (!decision.allowed) {
      throw new CausorynToolError(
        "WORKSPACE_NOT_AUTHORIZED",
        `workspace root not authorized (${decision.code}): ${decision.reason}`,
      );
    }
  }
  return buildEnvelope({
    requestId,
    workspaceId: deps.config.workspaceId,
    snapshotId: null,
    status: "ok",
    coverage: null,
    warnings: [],
    data: {
      server: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
        schemaVersion: SCHEMA_VERSION,
      },
      protocol: { revision: PROTOCOL_REVISION_REPORTED },
      adapters: DEFAULT_INDEXED_ADAPTERS.map((adapter) => ({
        language: adapter.language,
        analyzerId: adapter.analyzerId,
        version: adapter.version,
        levels: {
          astParse: adapter.levels.astParse,
          symbolResolution: adapter.levels.symbolResolution,
          frameworkLinkers: adapter.levels.frameworkLinkers,
        },
      })),
      limits: {
        maxFiles: deps.config.index.maxFiles,
        maxFileBytes: deps.config.maxFileBytes,
        maxNodes: deps.config.results.maxNodes,
        maxSymbols: deps.config.results.maxSymbols,
        maxDepth: deps.config.results.maxDepth,
        maxPaths: deps.config.results.maxPaths,
      },
      tools: [...(activeToolNames ?? TOOL_NAMES)],
    },
  });
}
