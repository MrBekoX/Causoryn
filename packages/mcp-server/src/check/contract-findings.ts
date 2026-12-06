import { lstatSync } from "node:fs";
import path from "node:path";

import {
  ContractDiscoveryError,
  detectContractDrift,
  discoverContractsFromTexts,
  readContractFiles,
  type ContractCompatibilityFinding,
  type ContractFileInput,
} from "@causoryn/contracts";
import { GraphRepositoryError } from "@causoryn/domain/ports";
import type { WorkspaceAccessPolicy } from "@causoryn/workspace";
import { assertValidGitRef, readGitBlob, resolveGitCommitRef } from "@causoryn/workspace/git";

import { CheckRuntimeError, describeError } from "./check-errors.js";
import type { CheckFinding, FindingLevel } from "./check-types.js";
import { sanitizeText, toWorkspaceRelativePosix } from "./sanitize.js";

/**
 * Contract drift for `--contract` files: the "before" side is the file at the trusted base
 * commit (read through the hardened read-only git runner), the "after" side is the working
 * tree file (read through the workspace access policy). The comparison itself is
 * `detectContractDrift`, the same engine behind `causoryn_contracts`. Consumer edges are not
 * scanned here, so the result lists contract changes, not the code that consumes them.
 */

/** Findings written to the report; the rest is counted in the totals and named in a note. */
export const MAX_CONTRACT_FINDINGS = 1000;
export const CONTRACT_RULE_PREFIX = "causoryn/contracts/";

export interface ContractCheckInput {
  readonly canonicalRoot: string;
  readonly workspaceId: string;
  readonly policy: WorkspaceAccessPolicy;
  readonly baseRef: string;
  readonly contractPaths: readonly string[];
  readonly maxFileBytes: number;
}

export interface ContractCheckResult {
  /** Every finding; the caller caps what is written. */
  readonly findings: CheckFinding[];
  readonly changedCount: number;
  /** Listed contract files that exist but yielded no contract on either side (unsupported or empty spec). */
  readonly unrecognised: readonly string[];
  /** How many `--contract` files were listed. */
  readonly listed: number;
}

function foldCase(value: string): string {
  return process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
}

function levelOf(classification: ContractCompatibilityFinding["classification"]): FindingLevel | undefined {
  if (classification === "breaking_candidate") return "error";
  if (classification === "risk") return "warning";
  if (classification === "unknown") return "note";
  return undefined;
}

function existsInWorkingTree(canonicalRoot: string, relativePath: string): boolean {
  try {
    lstatSync(path.join(canonicalRoot, ...relativePath.split("/")));
    return true;
  } catch {
    return false;
  }
}

async function readBaseText(
  input: ContractCheckInput,
  commit: string,
  relativePath: string,
): Promise<string | undefined> {
  try {
    return await readGitBlob(input.canonicalRoot, commit, relativePath, {
      maxBufferBytes: input.maxFileBytes,
    });
  } catch (error) {
    if (error instanceof GraphRepositoryError && error.code === "compare/blob-not-found") {
      return undefined;
    }
    if (error instanceof GraphRepositoryError && /maxBuffer/i.test(error.message)) {
      throw new CheckRuntimeError(
        `contract file ${sanitizeText(relativePath, 200)} exceeds the maxFileBytes limit at the base ref`,
      );
    }
    throw new CheckRuntimeError(`contract file could not be read at the base ref: ${describeError(error)}`);
  }
}

function toFinding(
  matchKey: string,
  name: string,
  finding: ContractCompatibilityFinding,
  level: FindingLevel,
): CheckFinding {
  const evidence = finding.evidence[finding.evidence.length - 1];
  const location =
    evidence === undefined
      ? undefined
      : { path: evidence.relativePath, startLine: evidence.startLine, endLine: evidence.endLine };
  return {
    ruleId: `${CONTRACT_RULE_PREFIX}${finding.ruleId}`,
    ruleDescription: `Contract compatibility rule ${finding.ruleId}.`,
    level,
    message: `${name}: ${finding.summary}`,
    ...(location === undefined ? {} : { location }),
    subject: `${matchKey}|${finding.ruleId}|${finding.property ?? ""}`,
    suppressed: false,
  };
}

export async function contractFindings(input: ContractCheckInput): Promise<ContractCheckResult> {
  const paths: string[] = [];
  for (const raw of input.contractPaths) {
    const relative = toWorkspaceRelativePosix(raw);
    if (relative === undefined) {
      throw new CheckRuntimeError(`--contract is not a workspace-relative path: ${sanitizeText(raw, 200)}`);
    }
    paths.push(relative);
  }

  let commit: string;
  try {
    assertValidGitRef(input.baseRef);
    commit = await resolveGitCommitRef(input.canonicalRoot, input.baseRef);
  } catch (error) {
    throw new CheckRuntimeError(`--base could not be resolved to a git commit: ${describeError(error)}`);
  }

  const baseFiles: ContractFileInput[] = [];
  const targetPaths: string[] = [];
  for (const relative of paths) {
    const baseText = await readBaseText(input, commit, relative);
    const inWorkingTree = existsInWorkingTree(input.canonicalRoot, relative);
    if (baseText === undefined && !inWorkingTree) {
      throw new CheckRuntimeError(
        `contract file was found neither at the base ref nor in the workspace: ${sanitizeText(relative, 200)}`,
      );
    }
    if (baseText !== undefined) baseFiles.push({ relativePath: relative, text: baseText });
    if (inWorkingTree) targetPaths.push(relative);
  }

  try {
    const targetFiles = await readContractFiles(input.canonicalRoot, input.policy, targetPaths);
    const base = discoverContractsFromTexts(input.workspaceId, baseFiles);
    const target = discoverContractsFromTexts(input.workspaceId, targetFiles);
    const drift = detectContractDrift({ base, target, baseEdges: [], targetEdges: [] });

    const findings: CheckFinding[] = [];
    const lists: readonly (readonly [typeof drift.breakingCandidates, FindingLevel])[] = [
      [drift.breakingCandidates, "error"],
      [drift.risks, "warning"],
      [drift.unknowns, "note"],
    ];
    for (const [items, listLevel] of lists) {
      for (const item of items) {
        let reported = 0;
        for (const finding of item.findings) {
          const level = levelOf(finding.classification);
          if (level === undefined) continue;
          findings.push(toFinding(item.matchKey, item.name, finding, level));
          reported += 1;
        }
        if (reported === 0) {
          // A classified change without a rule finding is still reported, never dropped.
          findings.push({
            ruleId: `${CONTRACT_RULE_PREFIX}${item.changeKind}`,
            ruleDescription: `A contract was ${item.changeKind}.`,
            level: listLevel,
            message: `${item.name}: ${item.summary}`,
            subject: `${item.matchKey}|${item.changeKind}`,
            suppressed: false,
          });
        }
      }
    }
    for (const finding of drift.unattachedFindings) {
      const level = levelOf(finding.classification);
      if (level !== undefined) findings.push(toFinding("unattached", "Contract", finding, level));
    }
    // A listed file that yields no contract (Swagger 2.0, an empty or unsupported spec) is never "clean".
    const withContract = new Set(
      [...base.contracts, ...target.contracts].map((contract) => foldCase(contract.evidence.relativePath)),
    );
    return {
      findings,
      changedCount: drift.contractChanges.length,
      unrecognised: paths.filter((relative) => !withContract.has(foldCase(relative))),
      listed: paths.length,
    };
  } catch (error) {
    if (error instanceof ContractDiscoveryError) {
      throw new CheckRuntimeError(`contract spec could not be analysed: ${describeError(error)}`);
    }
    throw error;
  }
}
