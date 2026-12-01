/**
 * `@causoryn/workspace/exec` — hardened absolute executable resolution,
 * untrusted-root PATH filtering, and Ring 0 `ExecutableResolver` factory.
 */
export {
  collectUntrustedRoots,
  createExecutableResolver,
  isFullyQualifiedPath,
  isWithinUntrustedRoots,
  processCwdUntrustedRoot,
  readPathVariable,
  resolveExecutable,
  resolveWindowsSystemExecutable,
  sanitizePathValue,
  trustedSearchDirectories,
  trustedWorkingDirectory,
  withoutCwdExecutableSearch,
} from "./executable-resolution.js";
export type {
  ExecutableResolver,
  ExecutableSearchEnv,
  ResolveExecutableOptions,
  RuntimePlatform,
} from "./executable-resolution.js";
