import { DomainError } from "./errors.js";

/**
 * Nominal branded domain types (ADR-014 Ring 0).
 *
 * `unique symbol` brands keep string-backed domain identifiers and paths
 * distinct at compile time without any runtime wrapper allocation, while
 * pure constructors and type guards enforce structural invariants at
 * boundaries.
 */

declare const CANONICAL_ROOT_PATH_BRAND: unique symbol;
declare const RELATIVE_PATH_BRAND: unique symbol;
declare const SNAPSHOT_ID_BRAND: unique symbol;
declare const WORKSPACE_ID_BRAND: unique symbol;

export type CanonicalRootPath = string & {
  readonly [CANONICAL_ROOT_PATH_BRAND]: true;
};

export type RelativePath = string & {
  readonly [RELATIVE_PATH_BRAND]: true;
};

export type SnapshotId = string & {
  readonly [SNAPSHOT_ID_BRAND]: true;
};

export type WorkspaceId = string & {
  readonly [WORKSPACE_ID_BRAND]: true;
};

const WINDOWS_DRIVE_ABS_PATTERN = /^[A-Za-z]:[\\/]/;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;
const NETWORK_OR_DEVICE_PREFIX_PATTERN = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
const SNAPSHOT_ID_PREFIX = "snapshot:";

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) {
      return true;
    }
  }
  return false;
}

function hasWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (/\s/.test(value[i] ?? "")) {
      return true;
    }
  }
  return false;
}

function validateCanonicalRootPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    return "CanonicalRootPath must be a non-empty string";
  }
  if (hasControlChars(value)) {
    return "CanonicalRootPath must not contain control characters or NUL bytes";
  }
  if (NETWORK_OR_DEVICE_PREFIX_PATTERN.test(value)) {
    return "CanonicalRootPath must not be a UNC or device path";
  }
  const isPosixAbs = value.startsWith("/");
  const isWinAbs = WINDOWS_DRIVE_ABS_PATTERN.test(value);
  if (!isPosixAbs && !isWinAbs) {
    return "CanonicalRootPath must be an absolute local path";
  }
  const body = isWinAbs ? value.slice(3) : value.slice(1);
  if (body.length > 0) {
    const segments = body.split(/[\\/]+/).filter((segment) => segment.length > 0);
    for (const segment of segments) {
      if (segment === "." || segment === "..") {
        return "CanonicalRootPath must not contain '.' or '..' traversal segments";
      }
    }
  }
  return null;
}

function validateRelativePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    return "RelativePath must be a non-empty string";
  }
  if (hasControlChars(value)) {
    return "RelativePath must not contain control characters or NUL bytes";
  }
  if (value.includes("\\")) {
    return "RelativePath must use forward slashes ('/')";
  }
  if (value.startsWith("/")) {
    return "RelativePath must not be absolute";
  }
  if (WINDOWS_DRIVE_PREFIX_PATTERN.test(value)) {
    return "RelativePath must not contain a drive letter prefix";
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0) {
      return "RelativePath must not contain empty segments or trailing '/'";
    }
    if (segment === "." || segment === "..") {
      return "RelativePath must not contain '.' or '..' segments";
    }
  }
  return null;
}

function validateSnapshotId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    return "SnapshotId must be a non-empty string";
  }
  if (hasControlChars(value) || hasWhitespace(value)) {
    return "SnapshotId must not contain whitespace or control characters";
  }
  if (!value.startsWith(SNAPSHOT_ID_PREFIX)) {
    return "SnapshotId must start with 'snapshot:'";
  }
  if (value.length <= SNAPSHOT_ID_PREFIX.length) {
    return "SnapshotId must include a non-empty identifier after 'snapshot:'";
  }
  return null;
}

function validateWorkspaceId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.trim().length === 0) {
    return "WorkspaceId must be a non-empty string";
  }
  if (hasControlChars(value)) {
    return "WorkspaceId must not contain control characters or NUL bytes";
  }
  if (value.trim() !== value) {
    return "WorkspaceId must not have leading or trailing whitespace";
  }
  return null;
}

/** Type guard for {@link CanonicalRootPath}. */
export function isCanonicalRootPath(value: unknown): value is CanonicalRootPath {
  return validateCanonicalRootPath(value) === null;
}

/** Validates and brands a {@link CanonicalRootPath}; throws {@link DomainError} on invalid input. */
export function asCanonicalRootPath(value: string): CanonicalRootPath {
  const issue = validateCanonicalRootPath(value);
  if (issue !== null) {
    throw new DomainError("domain/invalid-canonical-root-path", `${issue}: ${String(value)}`);
  }
  return value as CanonicalRootPath;
}

/** Type guard for {@link RelativePath}. */
export function isRelativePath(value: unknown): value is RelativePath {
  return validateRelativePath(value) === null;
}

/** Validates and brands a {@link RelativePath}; throws {@link DomainError} on invalid input. */
export function asRelativePath(value: string): RelativePath {
  const issue = validateRelativePath(value);
  if (issue !== null) {
    throw new DomainError("domain/invalid-relative-path", `${issue}: ${String(value)}`);
  }
  return value as RelativePath;
}

/** Type guard for {@link SnapshotId}. */
export function isSnapshotId(value: unknown): value is SnapshotId {
  return validateSnapshotId(value) === null;
}

/** Validates and brands a {@link SnapshotId}; throws {@link DomainError} on invalid input. */
export function asSnapshotId(value: string): SnapshotId {
  const issue = validateSnapshotId(value);
  if (issue !== null) {
    throw new DomainError("domain/invalid-snapshot-id", `${issue}: ${String(value)}`);
  }
  return value as SnapshotId;
}

/** Type guard for {@link WorkspaceId}. */
export function isWorkspaceId(value: unknown): value is WorkspaceId {
  return validateWorkspaceId(value) === null;
}

/** Validates and brands a {@link WorkspaceId}; throws {@link DomainError} on invalid input. */
export function asWorkspaceId(value: string): WorkspaceId {
  const issue = validateWorkspaceId(value);
  if (issue !== null) {
    throw new DomainError("domain/invalid-workspace-id", `${issue}: ${String(value)}`);
  }
  return value as WorkspaceId;
}
