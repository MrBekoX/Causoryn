/**
 * Whether a snapshot was built WITH the contract layer.
 *
 * The analyzer fingerprint ends in a `derive=<token>[+<token>...]` segment naming the derived
 * layers the indexer ran (`derive=contracts2+modules1`). A snapshot indexed before the contract
 * layer has no `contracts<N>` token: its graph holds no contract node and no contract edge, so an
 * empty `contractChecks` would say nothing about the code. The preflight reports that as a
 * limitation instead of looking like "no contract link".
 *
 * Only the numbered token counts (`contracts1`, `contracts2`, ...), and only in the LAST
 * `derive=` segment: the check must fail closed, so a look-alike (`contractsX`, `xcontracts1`,
 * bare `contracts`) or an earlier duplicate segment never suppresses the limitation.
 *
 * Pure string reading: the fingerprint is data of the snapshot, never executed or resolved.
 */
const CONTRACT_LAYER_TOKEN = /^contracts[0-9]+$/u;

export function hasContractIndex(analyzerFingerprint: string): boolean {
  const derive = analyzerFingerprint
    .split("|")
    .filter((segment) => segment.startsWith("derive="))
    .pop();
  if (derive === undefined) return false;
  return derive
    .slice("derive=".length)
    .split("+")
    .some((token) => CONTRACT_LAYER_TOKEN.test(token));
}
