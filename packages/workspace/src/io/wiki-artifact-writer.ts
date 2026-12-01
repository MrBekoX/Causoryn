/**
 * Authorized atomic directory/file writer adapter implementing the Ring 0
 * `WikiArtifactWriter` port over `OutputAccessPolicy`.
 *
 * Security invariants preserved:
 * - No subdirectory is created before the parent directory is explicitly
 *   authorized by `OutputAccessPolicy`.
 * - Subdirectory names are validated for separators, traversal, NUL bytes,
 *   UNC/device prefixes, and Windows unsafe segments before any FS call.
 * - Pre-existing symbolic links / junctions at the subdirectory path are
 *   refused before `mkdirSync` (CWE-59), and the created subdirectory is
 *   re-authorized via `OutputAccessPolicy` (realpath containment) afterwards.
 * - File writes delegate to `OutputAccessPolicy.publishFile` (unique `wx`
 *   temp file + directory-identity binding + atomic rename).
 */
import { lstatSync, mkdirSync } from "node:fs";
import path from "node:path";

import type {
  WikiArtifactWriter,
  WikiOutputAllow,
  WikiOutputDecision,
  WikiOutputDeny,
} from "@causoryn/domain/ports";

import { OutputAccessPolicy, OutputPolicyError } from "../output-policy.js";
import {
  describeWindowsPathSegmentIssue,
  findWindowsUnsafePathSegment,
  isUncOrDevicePath,
} from "../path-safety.js";

export type {
  WikiArtifactWriter,
  WikiOutputAllow,
  WikiOutputDecision,
  WikiOutputDeny,
};

const IS_WIN = process.platform === "win32";

function assertValidSubdirectoryName(subDirName: string): void {
  if (typeof subDirName !== "string" || subDirName.length === 0) {
    throw new OutputPolicyError("workspace/output-path-denied", "subdirectory name is empty");
  }
  if (subDirName.includes("\0")) {
    throw new OutputPolicyError(
      "workspace/output-path-denied",
      "subdirectory name contains a null byte",
    );
  }
  if (isUncOrDevicePath(subDirName)) {
    throw new OutputPolicyError(
      "workspace/output-path-denied",
      "subdirectory name must not be a UNC or Win32 device path (rejected before filesystem access)",
    );
  }
  if (subDirName.includes("/") || subDirName.includes("\\")) {
    throw new OutputPolicyError(
      "workspace/output-path-denied",
      "subdirectory name must not contain a path separator",
    );
  }
  if (subDirName === "." || subDirName === "..") {
    throw new OutputPolicyError(
      "workspace/output-path-denied",
      "subdirectory name must not be '.' or '..' (path traversal rejected)",
    );
  }
  if (IS_WIN) {
    const finding = findWindowsUnsafePathSegment(subDirName);
    if (finding !== undefined) {
      throw new OutputPolicyError(
        "workspace/output-path-denied",
        `subdirectory name is not usable: ${describeWindowsPathSegmentIssue(finding)}`,
      );
    }
  }
}

/**
 * Creates a {@link WikiArtifactWriter} backed by an explicit
 * {@link OutputAccessPolicy}.
 */
export function createWikiArtifactWriter(outputPolicy: OutputAccessPolicy): WikiArtifactWriter {
  return {
    authorizeDirectory(dirPath: string): WikiOutputDecision {
      return outputPolicy.authorizeDirectory(dirPath);
    },
    authorizeFile(dirPath: string, fileName: string): WikiOutputDecision {
      return outputPolicy.authorizeFile(dirPath, fileName);
    },
    publishFile(decision: WikiOutputAllow, content: string): void {
      outputPolicy.publishFile(decision, content);
    },
    ensureSubdirectory(parentDir: string, subDirName: string): string {
      assertValidSubdirectoryName(subDirName);
      const parentDecision = outputPolicy.authorizeDirectory(parentDir);
      if (!parentDecision.allowed) {
        throw new OutputPolicyError(parentDecision.code, parentDecision.reason);
      }
      const subDirPath = path.join(parentDecision.canonicalDir, subDirName);
      const existing = lstatSync(subDirPath, { throwIfNoEntry: false });
      if (existing !== undefined && existing.isSymbolicLink()) {
        throw new OutputPolicyError(
          "workspace/output-path-denied",
          "subdirectory path is a symbolic link or junction (CWE-59); refusing to follow it",
        );
      }
      mkdirSync(subDirPath, { recursive: true });
      const subDecision = outputPolicy.authorizeDirectory(subDirPath);
      if (!subDecision.allowed) {
        throw new OutputPolicyError(subDecision.code, subDecision.reason);
      }
      const verified = lstatSync(subDecision.canonicalDir, { throwIfNoEntry: false });
      if (verified === undefined || verified.isSymbolicLink() || !verified.isDirectory()) {
        throw new OutputPolicyError(
          "workspace/output-path-denied",
          "subdirectory could not be verified as a real directory inside the authorized output root",
        );
      }
      return subDecision.canonicalDir;
    },
  };
}
