import {
  CHURN_CEILINGS,
  COUPLING_CEILINGS,
  GIT_HISTORY_CEILINGS,
  OWNERSHIP_CEILINGS,
} from "@causoryn/graph";
import { z } from "zod";

import type { ModeParameterTable } from "../shared/mode-parameters.js";

/**
 * Input of `causoryn_git_insights`: one flat strict object, `mode` selects what is read.
 * Every number is bounded by the ceiling of the library that enforces it. The git timeout
 * and the output byte budget are not exposed: they stay at the library defaults.
 */

export const GIT_INSIGHTS_MODES = ["churn", "coupling", "ownership"] as const;
export type GitInsightsMode = (typeof GIT_INSIGHTS_MODES)[number];

const MAX_ID_LENGTH = 512;
const MAX_GIT_REF_LENGTH = 200;

export const GitInsightsToolInputSchema = z.strictObject({
  mode: z
    .enum(GIT_INSIGHTS_MODES)
    .describe(
      "churn: files that change most. coupling: files that change together. ownership: who owns which files according to CODEOWNERS, and which files nobody owns.",
    ),
  workspaceId: z
    .string()
    .min(1)
    .max(MAX_ID_LENGTH)
    .optional()
    .describe("Authorized workspace ID. Defaults to the configured workspace."),
  ref: z
    .string()
    .min(1)
    .max(MAX_GIT_REF_LENGTH)
    .optional()
    .describe("Commit, branch or tag the history ends at (default HEAD); ownership also accepts working-tree."),
  maxCommits: z
    .number()
    .int()
    .min(1)
    .max(GIT_HISTORY_CEILINGS.maxCommits)
    .optional()
    .describe(`churn and coupling: newest change sets to read (default 1000, at most ${String(GIT_HISTORY_CEILINGS.maxCommits)}).`),
  maxAgeDays: z
    .number()
    .int()
    .min(1)
    .max(GIT_HISTORY_CEILINGS.maxAgeDays)
    .optional()
    .describe(`churn and coupling: days back from the ref's commit (default 365, at most ${String(GIT_HISTORY_CEILINGS.maxAgeDays)}).`),
  mergePolicy: z
    .enum(["skip-merges", "first-parent"])
    .optional()
    .describe("churn and coupling: skip-merges (default) or first-parent (mainline only, needs git 2.31)."),
  minRevisions: z
    .number()
    .int()
    .min(1)
    .max(Math.min(CHURN_CEILINGS.minRevisions, COUPLING_CEILINGS.minRevisions))
    .optional()
    .describe("churn and coupling: least change sets a file needs to be listed (default 2 for churn, 5 for coupling)."),
  maxResults: z
    .number()
    .int()
    .min(1)
    .max(Math.min(CHURN_CEILINGS.maxResults, COUPLING_CEILINGS.maxResults))
    .optional()
    .describe("churn and coupling: entries to list (default 50)."),
  sizeProxy: z
    .enum(["symbols", "bytes"])
    .optional()
    .describe("churn only: size that weights the score, symbol count (default) or file bytes."),
  minSharedRevisions: z
    .number()
    .int()
    .min(1)
    .max(COUPLING_CEILINGS.minSharedRevisions)
    .optional()
    .describe("coupling only: least change sets two files must share (default 5)."),
  minDegree: z
    .number()
    .min(0)
    .max(100)
    .optional()
    .describe("coupling only: least coupling degree in percent (default 30)."),
  maxChangeSetSize: z
    .number()
    .int()
    .min(1)
    .max(COUPLING_CEILINGS.maxChangeSetSize)
    .optional()
    .describe("coupling only: change sets with more files are ignored (default 30)."),
  directoryDepth: z
    .number()
    .int()
    .min(1)
    .max(OWNERSHIP_CEILINGS.directoryDepth)
    .optional()
    .describe("ownership only: directory levels of the per-directory roll-up (default 1)."),
  maxUnownedFiles: z
    .number()
    .int()
    .min(1)
    .max(OWNERSHIP_CEILINGS.maxUnownedFiles)
    .optional()
    .describe("ownership only: unowned files to list (default 200)."),
  maxFileEntries: z
    .number()
    .int()
    .min(0)
    .max(OWNERSHIP_CEILINGS.maxFileEntries)
    .optional()
    .describe("ownership only: per-file owner entries to list (default 100)."),
});

export type GitInsightsToolInput = z.infer<typeof GitInsightsToolInputSchema>;

/** Which modes read which parameter, and what each mode demands. */
export const GIT_INSIGHTS_PARAMETERS: ModeParameterTable<GitInsightsMode> = {
  owners: {
    maxCommits: ["churn", "coupling"],
    maxAgeDays: ["churn", "coupling"],
    mergePolicy: ["churn", "coupling"],
    minRevisions: ["churn", "coupling"],
    maxResults: ["churn", "coupling"],
    sizeProxy: ["churn"],
    minSharedRevisions: ["coupling"],
    minDegree: ["coupling"],
    maxChangeSetSize: ["coupling"],
    directoryDepth: ["ownership"],
    maxUnownedFiles: ["ownership"],
    maxFileEntries: ["ownership"],
  },
  required: { churn: [], coupling: [], ownership: [] },
};
