/**
 * `@causoryn/workspace/io` — filesystem I/O adapters implementing Ring 0
 * ports (`SourceRevisionReader`, `WikiArtifactWriter`) and descriptor-based
 * optional bounded text reads.
 */
export {
  createSourceRevisionReader,
  resolveSourceRevision,
} from "./source-revision.js";
export type {
  SourceRevision,
  SourceRevisionReader,
  SourceRevisionResolution,
} from "./source-revision.js";

export { createWikiArtifactWriter } from "./wiki-artifact-writer.js";
export type {
  WikiArtifactWriter,
  WikiOutputAllow,
  WikiOutputDecision,
  WikiOutputDeny,
} from "./wiki-artifact-writer.js";

export {
  readOptionalBoundedTextFile,
  readOptionalBoundedTextFileSync,
} from "./safe-file-read.js";
export type {
  BoundedTextReadOptions,
  BoundedTextReadResult,
} from "./safe-file-read.js";
