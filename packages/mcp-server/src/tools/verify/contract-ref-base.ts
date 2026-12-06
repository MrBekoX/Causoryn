import { sha256Hex, utf8Encode } from "@causoryn/domain";

/**
 * Does the text of a spec at the trusted git ref equal the state the BASE SNAPSHOT was indexed from?
 *
 * The base snapshot kept one thing about that state: the inventory content hash of the spec file, which is
 * `sha256Hex(utf8Encode(text))` over the file text exactly as the index read it (no line-ending
 * normalisation, a BOM kept). The git blob is the same kind of text, so hashing it with the same function
 * answers the question for identical bytes. Two forms are tried, because a working tree checked out with
 * `core.autocrlf=true` holds CRLF where the blob holds LF:
 *   1. the blob text as it is (a checkout that does not convert, or a blob that is already CRLF);
 *   2. the blob text with every line ending written as CRLF.
 * A blob with mixed endings, or a `.gitattributes` conversion other than CRLF, matches neither form and falls
 * back to "not the base state": that is a false partial, never a false clean.
 */

function hashOf(text: string): string {
  return sha256Hex(utf8Encode(text));
}

export function refIsBaseState(baseHash: string | undefined, blobText: string): boolean {
  if (baseHash === undefined) return false;
  if (hashOf(blobText) === baseHash) return true;
  const crlf = blobText.replace(/\r?\n/g, "\r\n");
  return crlf !== blobText && hashOf(crlf) === baseHash;
}
