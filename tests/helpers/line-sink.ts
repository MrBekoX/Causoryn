/**
 * Test helper: the stdout of an in-process worker. The worker writes one response line as several
 * chunks (`Uint8Array` pieces, or a string for a short line), and a line may start in one chunk and
 * end in a later one. This sink decodes the bytes (a multi-byte character may be split between two
 * chunks), keeps the incomplete tail, and hands out every complete line.
 */
export class LineSink {
  private readonly decoder = new TextDecoder("utf-8");
  private tail = "";
  /** Number of `write` calls seen so far. */
  chunks = 0;

  constructor(private readonly onLine: (line: string) => void) {}

  /** The `write` of a worker sink. */
  readonly write = (chunk: string | Uint8Array, callback: (error?: Error | null) => void): boolean => {
    this.chunks += 1;
    this.push(typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true }));
    callback();
    return true;
  };

  /** The `on` of a worker sink; the tests never emit an error. */
  readonly on = (): void => undefined;

  /** Adds decoded text and reports every complete line in it. */
  push(text: string): void {
    this.tail += text;
    let newline = this.tail.indexOf("\n");
    while (newline !== -1) {
      const line = this.tail.slice(0, newline);
      this.tail = this.tail.slice(newline + 1);
      if (line !== "") this.onLine(line);
      newline = this.tail.indexOf("\n");
    }
  }

  /** The text of an incomplete last line (empty when the output ended on a newline). */
  get pending(): string {
    return this.tail;
  }
}
