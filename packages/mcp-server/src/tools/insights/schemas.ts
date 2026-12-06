import {
  COMPLEXITY_LIMIT_CEILINGS,
  DEAD_CODE_LIMIT_CEILINGS,
  DEPENDENCY_LIMIT_CEILINGS,
  REFACTOR_LIMIT_CEILINGS,
} from "@causoryn/graph";
import { z } from "zod";

import type { ModeParameterTable } from "../shared/mode-parameters.js";

/**
 * Input of `causoryn_insights`: one flat strict object, `mode` selects what is read.
 * Every number is bounded by the ceiling the graph library itself enforces, so the
 * library's hard limits are the tool's hard limits. A parameter of another mode is
 * rejected by the handler (`INSIGHTS_PARAMETERS`), not silently dropped.
 */

export const INSIGHTS_MODES = ["dead_code", "dependencies", "rename_preview", "delete_preview", "complexity"] as const;
export type InsightsMode = (typeof INSIGHTS_MODES)[number];

const MAX_ID_LENGTH = 512;
const MAX_SYMBOL_LENGTH = 1024;
const MAX_NAME_LENGTH = 256;
/** `DeadCodeOptionsSchema` takes entry points of at most 1024 characters, 200 at most; pinned by a test. */
const MAX_ENTRY_POINT_LENGTH = 1024;
const MAX_ENTRY_POINTS = 200;
/** `ComplexityOptionsSchema` takes a scope of at most 1024 characters; pinned by a test. */
const MAX_SCOPE_LENGTH = 1024;

export const InsightsToolInputSchema = z.strictObject({
  mode: z
    .enum(INSIGHTS_MODES)
    .describe(
      "dead_code: symbols and files nothing in the graph reaches (candidates, not proof). dependencies: declared packages against the imports the graph recorded. rename_preview: sites a rename would touch. delete_preview: what a deletion would break. complexity: functions, methods and tests ranked by cyclomatic complexity (a metric, not a quality verdict).",
    ),
  workspaceId: z
    .string()
    .min(1)
    .max(MAX_ID_LENGTH)
    .optional()
    .describe("Authorized workspace ID. Defaults to the configured workspace."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(Math.max(DEAD_CODE_LIMIT_CEILINGS.maxResults, COMPLEXITY_LIMIT_CEILINGS.maxResults))
    .optional()
    .describe(
      `dead_code and complexity: rows to list (default 100 for dead_code, 50 for complexity; at most ${String(DEAD_CODE_LIMIT_CEILINGS.maxResults)} for dead_code, ${String(COMPLEXITY_LIMIT_CEILINGS.maxResults)} for complexity).`,
    ),
  minConfidence: z
    .enum(["low", "medium", "high"])
    .optional()
    .describe("dead_code only: lowest confidence to list (default low)."),
  includeSymbols: z.boolean().optional().describe("dead_code only: list unreferenced symbols (default true)."),
  includeFiles: z.boolean().optional().describe("dead_code only: list files nothing imports (default true)."),
  entryPoints: z
    .array(z.string().min(1).max(MAX_ENTRY_POINT_LENGTH))
    .max(MAX_ENTRY_POINTS)
    .optional()
    .describe("dead_code only: extra workspace-relative files to treat as public entry points."),
  maxFindings: z
    .number()
    .int()
    .min(1)
    .max(DEPENDENCY_LIMIT_CEILINGS.maxFindings)
    .optional()
    .describe(`dependencies only: findings to list (default 200, at most ${String(DEPENDENCY_LIMIT_CEILINGS.maxFindings)}).`),
  symbol: z
    .string()
    .min(1)
    .max(MAX_SYMBOL_LENGTH)
    .optional()
    .describe("rename_preview and delete_preview: node ID or exact qualified name of the target. Required there."),
  newName: z
    .string()
    .min(1)
    .max(MAX_NAME_LENGTH)
    .optional()
    .describe("rename_preview only: the new simple name. Required there."),
  maxSites: z
    .number()
    .int()
    .min(1)
    .max(REFACTOR_LIMIT_CEILINGS.maxSites)
    .optional()
    .describe(`rename_preview and delete_preview: sites to list (default 500, at most ${String(REFACTOR_LIMIT_CEILINGS.maxSites)}).`),
  includeImpact: z
    .boolean()
    .optional()
    .describe("delete_preview only: add a bounded summary of transitive dependents (default true)."),
  minCyclomatic: z
    .number()
    .int()
    .min(1)
    .max(COMPLEXITY_LIMIT_CEILINGS.minCyclomatic)
    .optional()
    .describe(
      `complexity only: lowest cyclomatic complexity to list (default 10, at most ${String(COMPLEXITY_LIMIT_CEILINGS.minCyclomatic)}, the value the analyzers cap at).`,
    ),
  scope: z
    .string()
    .min(1)
    .max(MAX_SCOPE_LENGTH)
    .optional()
    .describe(
      "complexity only: workspace-relative file or directory prefix the rows and totals are limited to (for example src/api). No absolute path, no '..' above the root.",
    ),
});

export type InsightsToolInput = z.infer<typeof InsightsToolInputSchema>;

/** Which modes read which parameter, and what each mode demands. */
export const INSIGHTS_PARAMETERS: ModeParameterTable<InsightsMode> = {
  owners: {
    maxResults: ["dead_code", "complexity"],
    minConfidence: ["dead_code"],
    includeSymbols: ["dead_code"],
    includeFiles: ["dead_code"],
    entryPoints: ["dead_code"],
    maxFindings: ["dependencies"],
    symbol: ["rename_preview", "delete_preview"],
    newName: ["rename_preview"],
    maxSites: ["rename_preview", "delete_preview"],
    includeImpact: ["delete_preview"],
    minCyclomatic: ["complexity"],
    scope: ["complexity"],
  },
  required: {
    dead_code: [],
    dependencies: [],
    rename_preview: ["symbol", "newName"],
    delete_preview: ["symbol"],
    complexity: [],
  },
};
