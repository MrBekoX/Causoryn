import { fingerprintRestoreOutputs } from "@causoryn/adapter-csharp-roslyn";

/**
 * Digest of the working tree's NuGet restore state (every
 * `obj/project.assets.json` with its size and modification time; `none`
 * without one). A commit analysis uses those outputs only where they match
 * the commit's package references, so a cached analysis is valid only for the
 * restore state it was made in: the history cache key covers this digest.
 * Lives in the composition root because history modules reach language
 * adapters only through it (ADR-014).
 */
export function fingerprintWorkspaceRestoreState(canonicalRoot: string): string {
  return fingerprintRestoreOutputs(canonicalRoot);
}
