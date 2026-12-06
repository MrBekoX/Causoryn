/**
 * Path and ordering helpers shared by the Package/Module layer (workspace-relative POSIX paths,
 * byte-order string comparison). One definition: manifest detection and the layer derivation must
 * agree on what "the directory of a path" is.
 */

/** Byte-order (UTF-16 code unit) comparison, the layer's single ordering. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Workspace-relative POSIX directory of a path; "." for a top-level file. */
export function directoryOfPath(relativePath: string): string {
  const slash = relativePath.lastIndexOf("/");
  return slash < 0 ? "." : relativePath.slice(0, slash);
}

/** File name part of a workspace-relative POSIX path. */
export function baseNameOfPath(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf("/") + 1);
}

/** Parent directory of a workspace-relative directory; undefined for the root ("."). */
export function parentDirectory(directory: string): string | undefined {
  return directory === "." ? undefined : directoryOfPath(directory);
}
