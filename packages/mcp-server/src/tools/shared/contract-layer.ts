/**
 * Whether a snapshot was built with the contract layer of the index. One reader of the analyzer
 * fingerprint for every tool that must tell "this snapshot has no contract index" from "this
 * snapshot has no contracts" (verify_change today, preflight after it adopts this helper), so two
 * tools cannot disagree about the same snapshot.
 *
 * The fingerprint carries the derived layers in its LAST `derive=` segment, `+`-separated, each as
 * `<name><version>` (for example `derive=contracts1+modules1`). A snapshot written before the
 * contract layer existed has no `contractsN` token; its missing contract nodes then say nothing
 * about the specs, so a comparison against it would report every spec as new.
 */

const DERIVE_PREFIX = "derive=";
const CONTRACT_LAYER_TOKEN = /^contracts\d+$/;

export function hasContractLayer(analyzerFingerprint: string): boolean {
  const segments = analyzerFingerprint.split("|");
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index] as string;
    if (!segment.startsWith(DERIVE_PREFIX)) continue;
    return segment
      .slice(DERIVE_PREFIX.length)
      .split("+")
      .some((token) => CONTRACT_LAYER_TOKEN.test(token));
  }
  return false;
}
