import {
  ArchitectureAnnotationsSchema,
  ArchitectureProjectionOptionsSchema,
  EXPORT_DOCUMENTATION_FORMATS,
  EXPORT_DOCUMENTATION_VIEWS,
  exportDocumentationViewSchema,
  writeDocumentation,
  type ExportDocumentationView,
} from "@causoryn/graph";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import { coverageOf, envelopeStatusOf, staleWarningOf } from "../shared/coverage.js";
import { runGraph } from "../shared/graph-errors.js";
import {
  requireAuthorizedWorkspace,
  requireSnapshot,
  type ServiceDeps,
} from "../shared/service-deps.js";
import { exportWikiView, WikiExportSummarySchema } from "./export-wiki-view.js";

/**
 * Views the tool accepts: the graph engine's views plus `wiki`, which is
 * handled here by `exportWikiView` (the graph engine knows nothing of it).
 */
const EXPORT_TOOL_VIEWS = [...EXPORT_DOCUMENTATION_VIEWS, "wiki"] as const;

export const ExportDocumentationInputSchema = z.strictObject({
  workspaceId: z
    .string()
    .min(1)
    .optional()
    .describe("Optional workspace identifier; omit to target the default authorized workspace."),
  format: z
    .enum(EXPORT_DOCUMENTATION_FORMATS)
    .describe(
      "Output format: 'json' (blueprint with architectureSummary.moduleIds), 'html' (offline architecture portal), 'mermaid' (clean flowchart), 'markdown' (Architecture Brief), or 'snapshot' (raw snapshot JSON).",
    ),
  outputDir: z
    .string()
    .min(1)
    .describe(
      "Authorized target output directory listed in output.allowedOutputDirs (with --auto-data-dir, defaults to <data-dir>/workspaces/<slug>-<hash12>/exports). Unauthorized directories fail closed with EXPORT_NOT_ALLOWED.",
    ),
  fileName: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional plain file name without path separators. Defaults by format & view (e.g., 'causoryn-architecture-interactive.html' for html+interactive, 'causoryn-architecture.html' for html+architecture).",
    ),
  view: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Projection view: 'architecture' (default — layered zero-JS SVG HTML, Mermaid, Markdown brief, or JSON blueprint with architectureSummary.moduleIds), 'interactive' (HTML-only offline interactive portal with pan/zoom/search/evidence drawer), 'full' (raw snapshot dump without options/annotations), or 'wiki' (the latest published WikiSnapshot as an offline static wiki: index.html plus markdown/; format html or markdown; overlay notes are never exported).",
    ),
  options: ArchitectureProjectionOptionsSchema.optional().describe(
    "Optional projection controls (maxModules, pathPrefix, includeTests) supported for 'architecture' and 'interactive' views.",
  ),
  annotations: ArchitectureAnnotationsSchema.optional().describe(
    "Optional Host-LLM architectural annotations (title, architectureStyle, executiveSummary, domains, moduleNotes, flows, guidedTour, decisions, risks) grounded in Causoryn MCP evidence and validated fail-closed. Omit for a purely structural model-free export.",
  ),
});

const ExportArchitectureSummarySchema = z.strictObject({
  moduleCount: z.number().int().nonnegative(),
  edgeCount: z.number().int().nonnegative(),
  cycleCount: z.number().int().nonnegative(),
  entrypointCount: z.number().int().nonnegative(),
  contractCount: z.number().int().nonnegative(),
  flowCount: z.number().int().nonnegative(),
  annotated: z.boolean(),
  moduleIds: z.array(z.string()),
});

export const ExportDocumentationDataSchema = z.strictObject({
  path: z.string(),
  format: z.enum(EXPORT_DOCUMENTATION_FORMATS),
  bytes: z.number().int().positive(),
  atomic: z.literal(true),
  view: z.enum(EXPORT_TOOL_VIEWS).optional(),
  architectureSummary: ExportArchitectureSummarySchema.optional(),
  /** Present for view="wiki": the offline static wiki file set. */
  wiki: WikiExportSummarySchema.optional(),
});

export function exportDocumentationTool(
  deps: ServiceDeps,
  requestId: string,
  input: z.infer<typeof ExportDocumentationInputSchema>,
): Envelope {
  const workspaceId = input.workspaceId ?? deps.config.workspaceId;
  requireAuthorizedWorkspace(deps, workspaceId);
  if (input.view === "wiki") {
    return exportWikiView(deps, requestId, workspaceId, input);
  }
  const read = requireSnapshot(deps, workspaceId);

  let effectiveView: ExportDocumentationView | undefined;
  if (input.view !== undefined) {
    const parsedView = exportDocumentationViewSchema.safeParse(input.view);
    if (!parsedView.success) {
      throw new CausorynToolError(
        "INVALID_ARGUMENT",
        `unknown view: ${input.view}; allowed values: ${EXPORT_TOOL_VIEWS.join(", ")}`,
      );
    }
    effectiveView = parsedView.data;
  } else if (input.format !== "snapshot") {
    effectiveView = "architecture";
  }

  if (deps.outputPolicy === null) {
    throw new CausorynToolError(
      "EXPORT_NOT_ALLOWED",
      "the server configuration declares no output.allowedOutputDirs (default deny); export is not possible without a declared output directory",
    );
  }
  const outputPolicy = deps.outputPolicy;

  const result = runGraph(deps.logger, () =>
    writeDocumentation(
      {
        snapshot: read.snapshot,
        format: input.format,
        outputDir: input.outputDir,
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
        ...(effectiveView === undefined ? {} : { view: effectiveView }),
        ...(input.options === undefined ? {} : { options: input.options }),
        ...(input.annotations === undefined ? {} : { annotations: input.annotations }),
      },
      outputPolicy,
    ),
  );

  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: read.snapshot.meta.id,
    status: envelopeStatusOf(read),
    coverage: coverageOf(read.snapshot),
    warnings: staleWarningOf(read),
    data: result,
  });
}
