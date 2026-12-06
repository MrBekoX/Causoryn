import type { CausorynContext } from "./context.js";
import { envelopeOutputSchema } from "./envelope.js";
import { READ_ONLY_TOOL_ANNOTATIONS, type ToolRegistration } from "./server-types.js";
import {
  GitInsightsDataSchema,
  GitInsightsToolInputSchema,
  gitInsightsTool,
  type GitInsightsToolInput,
} from "./tools/git-insights/index.js";
import {
  InsightsDataSchema,
  InsightsToolInputSchema,
  insightsTool,
  type InsightsToolInput,
} from "./tools/insights/index.js";

/**
 * The two consolidated analysis tools of the `insights` profile (also part of `full`).
 * Both are read-only over the latest published snapshot; neither is in the legacy
 * `TOOL_NAMES` list, so `core` and the other profiles keep their exact tool sets.
 */
export function buildInsightsRegistrations(context: CausorynContext): ToolRegistration[] {
  return [
    {
      name: "causoryn_insights",
      title: "Graph Insights",
      description:
        "Read-only graph analysis with a mode: dead_code (unreferenced symbols and files), dependencies (declared packages versus recorded imports), rename_preview or delete_preview (sites a change would touch), complexity (cyclomatic hotspots: a metric, not a verdict). Results are candidates with confidence labels and evidence, never proof; nothing is edited.",
      inputSchema: InsightsToolInputSchema,
      outputSchema: envelopeOutputSchema(InsightsDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => insightsTool(context, requestId, args as InsightsToolInput),
    },
    {
      name: "causoryn_git_insights",
      title: "Git Insights",
      description:
        "Read-only git history analysis with a mode: churn (files that change most), coupling (files that change together), ownership (CODEOWNERS owners and unowned files). Scoped to the published snapshot's files, bounded windows, authors counted but never named.",
      inputSchema: GitInsightsToolInputSchema,
      outputSchema: envelopeOutputSchema(GitInsightsDataSchema),
      annotations: READ_ONLY_TOOL_ANNOTATIONS,
      handler: (requestId, args) => gitInsightsTool(context, requestId, args as GitInsightsToolInput),
    },
  ];
}
