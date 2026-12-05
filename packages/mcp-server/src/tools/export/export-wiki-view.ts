import { exportWikiOffline } from "@causoryn/wiki";
import { createWikiArtifactWriter } from "@causoryn/workspace/io";
import { z } from "zod";

import { buildEnvelope, type Envelope } from "../../envelope.js";
import { CausorynToolError } from "../../errors.js";
import type { ServiceDeps } from "../shared/service-deps.js";
import {
  projectionViewOf,
  requirePublishedWiki,
  runWiki,
  wikiEnvelopeStatus,
  wikiWarnings,
} from "../wiki/shared.js";

/**
 * `causoryn_export_documentation` with `view="wiki"` (WP4, B10): exports the
 * latest published WikiSnapshot as the offline static wiki (index.html plus a
 * `markdown/` directory) through `exportWikiOffline`. Writing goes through
 * `createWikiArtifactWriter` over the configured OutputAccessPolicy, so the
 * same rules as every other export apply: only an explicitly declared output
 * directory is writable (EXPORT_NOT_ALLOWED otherwise, PATH_DENIED for unsafe
 * paths), files are written atomically, and nothing is written to the
 * workspace. The projection never contains overlay notes (TŞ §16A.8:
 * includeManualNotesInExport defaults to false and this tool has no switch
 * for it), so notes cannot leak into an export.
 */

export const WikiExportSummarySchema = z.strictObject({
  wikiSnapshotId: z.string(),
  outputDir: z.string(),
  fileCount: z.number().int().positive(),
  files: z.array(
    z.strictObject({
      relativePath: z.string(),
      path: z.string(),
      bytes: z.number().int().nonnegative(),
    }),
  ),
});

const WIKI_VIEW_FORMATS: readonly string[] = ["html", "markdown"];

export interface WikiViewExportInput {
  readonly format: string;
  readonly outputDir: string;
  readonly fileName?: string | undefined;
  readonly options?: unknown;
  readonly annotations?: unknown;
}

export function exportWikiView(
  deps: ServiceDeps,
  requestId: string,
  workspaceId: string,
  input: WikiViewExportInput,
): Envelope {
  if (!WIKI_VIEW_FORMATS.includes(input.format)) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      `view="wiki" exports the offline static wiki (index.html plus markdown/); use format "html" or "markdown" (got ${input.format})`,
    );
  }
  if (input.fileName !== undefined || input.options !== undefined || input.annotations !== undefined) {
    throw new CausorynToolError(
      "INVALID_ARGUMENT",
      'view="wiki" has fixed file names and takes no fileName, options or annotations',
    );
  }
  if (deps.outputPolicy === null) {
    throw new CausorynToolError(
      "EXPORT_NOT_ALLOWED",
      "the server configuration declares no output.allowedOutputDirs (default deny); export is not possible without a declared output directory",
    );
  }
  const wiki = requirePublishedWiki(deps, workspaceId);
  const writer = createWikiArtifactWriter(deps.outputPolicy);
  const result = runWiki(deps, () =>
    exportWikiOffline({ projection: projectionViewOf(wiki), outputDir: input.outputDir }, writer),
  );

  const index = result.files.find((file) => file.relativePath === "index.html") ?? result.files[0];
  if (index === undefined) {
    throw new CausorynToolError("INTERNAL_ERROR", "wiki export produced no files");
  }
  return buildEnvelope({
    requestId,
    workspaceId,
    snapshotId: wiki.snapshot.id,
    status: wikiEnvelopeStatus(wiki),
    coverage: null,
    warnings: wikiWarnings(deps, wiki),
    data: {
      path: index.path,
      format: input.format,
      bytes: Math.max(index.bytes, 1),
      atomic: true,
      view: "wiki",
      wiki: {
        wikiSnapshotId: wiki.snapshot.id,
        outputDir: result.outputDir,
        fileCount: result.files.length,
        files: result.files.map((file) => ({
          relativePath: file.relativePath,
          path: file.path,
          bytes: file.bytes,
        })),
      },
    },
  });
}
