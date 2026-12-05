/**
 * Optional input field of a commit analysis: the build files (`*.csproj`,
 * `Directory.Build.props`) of the analyzed git commit, workspace-relative.
 *
 * Declared here (not on AnalyzeCSharpWorkspaceInput in types.ts) so the
 * worker wire types stay untouched; the port input of `@causoryn/domain`
 * carries the same optional field, so the adapter binds to the port as is.
 */
import type { InMemoryProjectFile } from "./project-file-source.js";

export interface CommitBuildInputsField {
  /**
   * Present: the project model is built from these files instead of the
   * working tree, and the working tree's NuGet restore output is used only
   * when it matches them (nuget-restore-match.ts). Absent: the working tree.
   */
  readonly buildInputs?: readonly InMemoryProjectFile[];
}
