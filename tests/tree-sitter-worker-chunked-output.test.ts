/**
 * The worker writes a large response line as several chunks. A reader must join the chunks before it
 * parses the line: a frame may end in the middle of a chunk, and a multi-byte character may be split
 * between two chunks. These tests pin the line sink the in-process fixtures use, and run one real
 * request through the protocol loop whose response spans several chunks.
 */
import { afterAll, describe, expect, it } from "vitest";
import { LineSink } from "./helpers/line-sink.js";
import { KotlinSession } from "./fixtures/kotlin/session.js";

describe("LineSink", () => {
  const collect = (): { lines: string[]; sink: LineSink } => {
    const lines: string[] = [];
    return { lines, sink: new LineSink((line) => lines.push(line)) };
  };

  it("joins one frame that spans two chunks and reports it once", () => {
    const { lines, sink } = collect();
    sink.write(Buffer.from('{"id":"a","text":"first half '), () => undefined);
    expect(lines).toEqual([]);
    sink.write(Buffer.from('second half"}\n'), () => undefined);
    expect(lines).toEqual(['{"id":"a","text":"first half second half"}']);
    expect(sink.pending).toBe("");
    expect(sink.chunks).toBe(2);
  });

  it("joins a multi-byte character that is split between two chunks", () => {
    const { lines, sink } = collect();
    const bytes = Buffer.from('{"t":"\u{1F600}ü"}\n', "utf8");
    const cut = bytes.indexOf(0xf0) + 2; // inside the four-byte emoji
    sink.write(bytes.subarray(0, cut), () => undefined);
    sink.write(bytes.subarray(cut), () => undefined);
    expect(lines).toEqual(['{"t":"\u{1F600}ü"}']);
  });

  it("separates two frames in one chunk and keeps the unfinished third", () => {
    const { lines, sink } = collect();
    sink.write("{\"id\":1}\n{\"id\":2}\n{\"id\"", () => undefined);
    expect(lines).toEqual(['{"id":1}', '{"id":2}']);
    expect(sink.pending).toBe('{"id"');
    sink.write(":3}\n", () => undefined);
    expect(lines).toHaveLength(3);
  });
});

describe("a response that spans several chunks, through the protocol loop", () => {
  const session = new KotlinSession();
  afterAll(async () => {
    await session.close();
  });

  it("is read back whole from the chunks", async () => {
    const classes = Array.from(
      { length: 3_000 },
      (_, index) => `class Cls${String(index)} {\n    fun call${String(index)}() {\n        val unused = ${String(index)}\n    }\n}\n`,
    );
    const before = session.chunksWritten;
    const response = await session.analyze([{ path: "Big.kt", content: `package gen\n\n${classes.join("\n")}` }]);
    expect(session.chunksWritten - before).toBeGreaterThan(1);
    expect(response.status).toBe("ready");
    expect(response.nodes.filter((node) => node.kind === "Class")).toHaveLength(3_000);
    expect(response.nodes.filter((node) => node.kind === "Method")).toHaveLength(3_000);
    // A second answer after a chunked one is framed correctly too.
    const small = await session.analyze([{ path: "A.kt", content: "class A\n" }]);
    expect(small.nodes.some((node) => node.qualifiedName === "A")).toBe(true);
  }, 60_000);
});
