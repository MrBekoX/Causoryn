import type { z } from "zod";

import type { CausorynContext } from "./context.js";
import { envelopeOutputSchema } from "./envelope.js";
import { WikiAnnotateToolInputSchema } from "./schemas.js";
import type { ToolRegistration } from "./server-types.js";
import { WikiAnnotateDataSchema, wikiAnnotate } from "./tools/wiki/index.js";

/**
 * Removals permanently delete user data (CAS delete, no undo), so unlike
 * `WRITE_TOOL_ANNOTATIONS` this tool is advertised as destructive: host
 * approval UIs are the only real consent layer a model cannot answer for.
 * It is still idempotent: an identical add changes nothing, and a repeat of an
 * update or removal is refused (stale `expectedVersion`) or finds nothing left
 * to change.
 */
const ANNOTATE_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Registration of the wiki overlay write tool (WP4, B9). Kept in its own
 * module so the wiki profile can add it without growing the shared
 * discovery/workflow registration files. The tool is registered for the
 * `wiki` profile only (see WIKI_TOOL_NAMES); it is not part of `core` or of
 * the legacy 29-tool `full` catalog.
 */
export function buildWikiNotesRegistrations(context: CausorynContext): ToolRegistration[] {
  return [
    {
      name: "causoryn_wiki_annotate",
      title: "Wiki Notes and Aliases",
      description:
        "Add, update or remove a note on a wiki page, add or remove a manual page alias (aliases recorded by builds cannot be removed), or list_orphans (notes whose page is gone). Ask the user first and show them the exact text before calling; userApproved is a flag you set yourself, not proof of user consent. Every note is stored as an AI proposal (verified=false, labelled AI PROPOSAL); human-written notes cannot be created here and are never rewritten or removed. Removals permanently delete data. Writes only to the Causoryn data root; generated wiki content never changes.",
      inputSchema: WikiAnnotateToolInputSchema,
      outputSchema: envelopeOutputSchema(WikiAnnotateDataSchema),
      annotations: ANNOTATE_TOOL_ANNOTATIONS,
      handler: (requestId, args) =>
        wikiAnnotate(context, requestId, args as z.infer<typeof WikiAnnotateToolInputSchema>),
    },
  ];
}
