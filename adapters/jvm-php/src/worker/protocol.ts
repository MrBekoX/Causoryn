/**
 * The worker loop: reads newline-delimited JSON requests from stdin, answers each with one JSON line
 * on stdout, and logs to stderr with the worker prefix. One process serves one language. Nothing
 * else is ever written to stdout.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeRequest } from "./analyze.js";
import { RequestDeadline, monotonicClock, type Clock } from "./deadline.js";
import { IntegrityError, type EmbeddedLock } from "./integrity.js";
import { LANGUAGES } from "./languages.js";
import {
  ANALYZER_VERSION,
  DEFAULT_LIMITS,
  MAX_RESPONSE_LINE_BYTES,
  PROTOCOL_VERSION,
  type WorkerLimits,
} from "./limits.js";
import { ParserRuntime, type WorkerHooks } from "./runtime.js";
import { encodeResponseLine, encodeText, type EncodedLine } from "./serialize.js";
import type { LanguageSupport, TreeSitterLanguage } from "./types.js";
import { RequestError, parseRequestLine, validateRequest } from "./validate.js";

const LOG_PREFIX = "[tree-sitter-worker] ";
const NEWLINE = 0x0a;
const KNOWN_LANGUAGES: readonly TreeSitterLanguage[] = ["java", "kotlin", "php"];

/** Where the process reads requests from. */
export type ByteSource = AsyncIterable<Uint8Array | string>;

/** Where the process writes: stdout and stderr both look like this. */
export interface TextSink {
  write(chunk: string | Uint8Array, callback: (error?: Error | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** Everything a caller (the production entry or a test entry) may change. */
export interface WorkerOptions {
  /** Defaults to the fixed protocol limits. */
  readonly limits?: WorkerLimits;
  /** Defaults to the registry of this build. */
  readonly languages?: Readonly<Partial<Record<TreeSitterLanguage, LanguageSupport>>>;
  readonly hooks?: WorkerHooks;
  /** Directory of the runtime and grammar files; defaults to `tree-sitter/` next to the bundle. */
  readonly assetsDir?: string;
  /** Lock to verify against; defaults to the lock embedded in the bundle. */
  readonly lock?: EmbeddedLock;
  /** Time source of the two wall-clock guards; defaults to the monotonic clock. */
  readonly clock?: Clock;
}

/** One unit read from stdin. */
type Input = { readonly kind: "line"; readonly bytes: Buffer } | { readonly kind: "overflow" };

function isBlank(bytes: Buffer): boolean {
  for (const byte of bytes) {
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) return false;
  }
  return true;
}

/**
 * Splits stdin into lines. A line longer than `maxLineBytes` is not buffered: one `overflow` is
 * reported and the rest of the line is discarded up to its newline.
 */
async function* readInput(source: ByteSource, maxLineBytes: number): AsyncGenerator<Input> {
  let parts: Buffer[] = [];
  let size = 0;
  let discarding = false;
  for await (const chunk of source) {
    const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    while (start <= data.length) {
      const newline = data.indexOf(NEWLINE, start);
      const end = newline === -1 ? data.length : newline;
      if (!discarding && end > start) {
        size += end - start;
        if (size > maxLineBytes) {
          discarding = true;
          parts = [];
          size = 0;
          yield { kind: "overflow" };
        } else {
          parts.push(data.subarray(start, end));
        }
      }
      if (newline === -1) break;
      if (discarding) {
        discarding = false;
      } else {
        const line = Buffer.concat(parts, size);
        if (!isBlank(line)) yield { kind: "line", bytes: line };
      }
      parts = [];
      size = 0;
      start = newline + 1;
    }
  }
  if (!discarding && size > 0) {
    const line = Buffer.concat(parts, size);
    if (!isBlank(line)) yield { kind: "line", bytes: line };
  }
}

function errorLine(id: string | number | null, code: string, message: string): EncodedLine {
  return encodeText(`${JSON.stringify({ id, protocolVersion: PROTOCOL_VERSION, status: "error", error: { code, message } })}\n`);
}

/**
 * Runs the worker until stdin ends. Returns the process exit code: 0 at end of input, 1 when stdout
 * or stdin breaks, 2 for invalid arguments.
 */
export async function runWorker(
  argv: readonly string[],
  stdin: ByteSource,
  stdout: TextSink,
  stderr: TextSink,
  options: WorkerOptions = {},
): Promise<number> {
  const log = (message: string): void => {
    stderr.write(`${LOG_PREFIX}${message.replace(/[\r\n]+/gu, " ")}\n`, () => undefined);
  };
  stderr.on("error", () => undefined);

  const flag = argv.indexOf("--language");
  const requested = flag === -1 ? undefined : argv[flag + 1];
  const language = KNOWN_LANGUAGES.find((known) => known === requested);
  if (language === undefined || argv.length !== 2) {
    log("usage: <worker bundle> --language <java|kotlin|php>");
    return 2;
  }

  const limits = options.limits ?? DEFAULT_LIMITS;
  const clock = options.clock ?? monotonicClock;
  const support = (options.languages ?? LANGUAGES)[language];
  const assetsDir = options.assetsDir ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "tree-sitter");
  let broken = false;
  stdout.on("error", () => {
    broken = true;
  });
  /** Writes every chunk of a line in order; resolves once the last one is flushed, `false` when any write failed. */
  const send = (line: EncodedLine): Promise<boolean> =>
    new Promise((resolve) => {
      let pending = line.chunks.length;
      let ok = true;
      if (pending === 0) resolve(true);
      for (const chunk of line.chunks) {
        stdout.write(chunk, (error) => {
          if (error !== undefined && error !== null) {
            broken = true;
            ok = false;
          }
          pending -= 1;
          if (pending === 0) resolve(ok);
        });
      }
    });

  let runtime: ParserRuntime | undefined;
  let startFailure: { readonly code: string; readonly message: string } | undefined;
  const ensureRuntime = async (active: LanguageSupport): Promise<ParserRuntime | undefined> => {
    if (runtime !== undefined || startFailure !== undefined) return runtime;
    try {
      runtime = await ParserRuntime.start({
        assetsDir,
        support: active,
        limits,
        log,
        clock,
        ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
        ...(options.lock === undefined ? {} : { lock: options.lock }),
      });
    } catch (error) {
      if (error instanceof IntegrityError) {
        startFailure = { code: "GRAMMAR_INTEGRITY_FAILED", message: error.message };
      } else {
        log(`the parser runtime could not start (${error instanceof Error ? error.name : "unknown error"})`);
        startFailure = { code: "ADAPTER_INTERNAL", message: "the parser runtime could not be started" };
      }
    }
    return runtime;
  };

  const answer = async (bytes: Buffer): Promise<EncodedLine> => {
    let id: string | number | null = null;
    // The request deadline counts from here: validation and the start of the runtime are part of it.
    const receivedAt = clock();
    try {
      const request = validateRequest(parseRequestLine(bytes), language, support !== undefined);
      id = request.id;
      if (support === undefined) throw new RequestError("INVALID_ARGUMENT", "language is not available", id);
      const active = await ensureRuntime(support);
      if (active === undefined) {
        return errorLine(id, startFailure?.code ?? "ADAPTER_INTERNAL", startFailure?.message ?? "the parser runtime is not available");
      }
      // The response object is a temporary: only its encoded chunks stay alive while the line is checked and sent.
      const line = encodeResponseLine(
        analyzeRequest(request, {
          support,
          runtime: active,
          limits,
          analyzerVersion: ANALYZER_VERSION,
          maxResponseBytes: limits.maxResponseBytes,
          deadline: new RequestDeadline(request.deadlineMs, clock, receivedAt),
          log,
        }),
      );
      if (line.bytes > MAX_RESPONSE_LINE_BYTES) {
        return errorLine(id, "LIMIT_EXCEEDED", `the response is larger than ${MAX_RESPONSE_LINE_BYTES} bytes`);
      }
      return line;
    } catch (error) {
      if (error instanceof RequestError) return errorLine(error.id, error.code, error.message);
      log(`request failed (${error instanceof Error ? error.name : "unknown error"})`);
      return errorLine(id, "ADAPTER_INTERNAL", "the request could not be analyzed");
    }
  };

  try {
    for await (const input of readInput(stdin, limits.maxRequestLineBytes)) {
      const line =
        input.kind === "overflow"
          ? errorLine(null, "LIMIT_EXCEEDED", `a request line may contain at most ${limits.maxRequestLineBytes} bytes`)
          : await answer(input.bytes);
      if (!(await send(line)) || broken) return 1;
    }
  } catch {
    log("stdin failed");
    return 1;
  }
  runtime?.dispose();
  return broken ? 1 : 0;
}
