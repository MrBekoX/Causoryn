/**
 * Serializes a response into UTF-8 chunks. The bytes are exactly those of `JSON.stringify(response)`
 * followed by a newline, but the large arrays (`nodes`, `edges`, `evidence`) are written a slice at
 * a time. One `JSON.stringify` of a 25 MB response holds the whole line as a string, builds it
 * through a temporary buffer of about the same size, and the write then copies it into a second
 * buffer; the chunks keep only the encoded bytes (one copy), which is what makes the process peak
 * about 50 MiB lower on such a response.
 */

/** Array elements stringified together; the temporary string of one slice stays far below a megabyte. */
const SLICE_ITEMS = 256;
/** Text collected before it is encoded into one chunk, in UTF-16 code units. */
const CHUNK_CHARS = 512 * 1024;

/** The encoded line: its chunks in order and their total size in bytes. */
export interface EncodedLine {
  readonly chunks: readonly Uint8Array[];
  readonly bytes: number;
}

/** Collects text and flushes it as encoded chunks. Every piece added is complete JSON text, so a chunk never splits a code point. */
class ChunkWriter {
  readonly chunks: Uint8Array[] = [];
  bytes = 0;
  private pending: string[] = [];
  private pendingChars = 0;

  add(text: string): void {
    this.pending.push(text);
    this.pendingChars += text.length;
    if (this.pendingChars >= CHUNK_CHARS) this.flush();
  }

  flush(): void {
    if (this.pendingChars === 0) return;
    const chunk = Buffer.from(this.pending.join(""), "utf8");
    this.chunks.push(chunk);
    this.bytes += chunk.length;
    this.pending = [];
    this.pendingChars = 0;
  }
}

/** Writes an array as `[...]` without building its whole text at once; identical to `JSON.stringify(items)`. */
function addArray(writer: ChunkWriter, items: readonly unknown[]): void {
  if (items.length <= SLICE_ITEMS) {
    writer.add(JSON.stringify(items));
    return;
  }
  writer.add("[");
  for (let start = 0; start < items.length; start += SLICE_ITEMS) {
    // A slice is never empty here, so its text is `[...]` with at least one element.
    const text = JSON.stringify(items.slice(start, start + SLICE_ITEMS));
    writer.add(start === 0 ? text.slice(1, -1) : `,${text.slice(1, -1)}`);
  }
  writer.add("]");
}

/**
 * The line for `response` (a plain object): `JSON.stringify(response)` plus `\n`, as chunks. A key
 * whose value is `undefined` is left out, as `JSON.stringify` does.
 */
export function encodeResponseLine(response: object): EncodedLine {
  const writer = new ChunkWriter();
  let first = true;
  writer.add("{");
  for (const [key, value] of Object.entries(response) as [string, unknown][]) {
    if (value === undefined) continue;
    writer.add(`${first ? "" : ","}${JSON.stringify(key)}:`);
    first = false;
    if (Array.isArray(value)) addArray(writer, value as unknown[]);
    else writer.add(JSON.stringify(value));
  }
  writer.add("}\n");
  writer.flush();
  return { chunks: writer.chunks, bytes: writer.bytes };
}

/** One chunk for a short line (an error line). */
export function encodeText(text: string): EncodedLine {
  const chunk = Buffer.from(text, "utf8");
  return { chunks: [chunk], bytes: chunk.length };
}
