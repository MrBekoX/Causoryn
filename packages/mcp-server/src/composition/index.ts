/**
 * Explicit composition root for `@causoryn/mcp-server` (ADR-014 Ring 3).
 *
 * Centralizes concrete language-adapter wiring (`@causoryn/adapter-*`),
 * default off-thread worker entrypoint resolution, and Ring 2 I/O factories
 * (`@causoryn/workspace/{git,io}`) so core service modules depend only on
 * Ring 0 port contracts.
 */
export {
  DEFAULT_INDEXED_ADAPTERS,
  createDefaultIndexingAdapters,
  resolveDefaultWorkerEntryPath,
} from "./create-default-adapters.js";
export { fingerprintWorkspaceRestoreState } from "./restore-fingerprint.js";
export { COMMIT_PACKAGE_MANIFEST_LIMITS, selectCommitPackageManifests } from "./workspace-manifests.js";
export { createGitReader } from "@causoryn/workspace/git";
export {
  createSourceRevisionReader,
  createWikiArtifactWriter,
} from "@causoryn/workspace/io";
