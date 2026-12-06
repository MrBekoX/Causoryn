import { MAX_QUALIFIED_NAME_CHARS, type ContractCandidate } from "@causoryn/contracts";

/**
 * Size boundary of the contracts the verify_change check reads from spec TEXT (not from the index).
 *
 * The index skips a contract whose name is over `MAX_QUALIFIED_NAME_CHARS` and counts it, never clips it. The
 * check reads the same untrusted spec text outside the index, so it applies the same rule with the same constant.
 *
 * The contracts are NOT rewritten. Their names, routes, methods and topics reach the compatibility engine as
 * they are written, because the engine pairs the two sides by them: two contracts whose names differ only in a
 * control character are two contracts, and rewriting them to one sanitised string would merge them and hide a
 * change in the second. Text is neutralised where it is written out (the verification core prints every name,
 * key, summary, path and note through `replaceControlCharacters`).
 *
 * One consequence, stated rather than guessed around: the discovery contract id is a hash of the RAW name and
 * the index node id a hash of the sanitised one. For a contract whose name has control characters the two
 * differ, so the impact edges (which are keyed by the node id) do not attach to it, and its change is reported
 * as unconsumed (impact not evaluated) instead of with its consumers.
 */

export interface ContractsWithinBounds {
  readonly contracts: readonly ContractCandidate[];
  /** Discovery ids of the contracts skipped for an over-long name (in input order). */
  readonly skippedIds: readonly string[];
}

export function skipOverlongNames(contracts: readonly ContractCandidate[]): ContractsWithinBounds {
  const kept: ContractCandidate[] = [];
  const skipped: string[] = [];
  for (const contract of contracts) {
    if (contract.qualifiedName.length > MAX_QUALIFIED_NAME_CHARS) {
      skipped.push(contract.contractId);
      continue;
    }
    kept.push(contract);
  }
  return { contracts: kept, skippedIds: skipped };
}
