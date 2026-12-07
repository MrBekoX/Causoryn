/**
 * Every limit of the tree-sitter worker, in one place. The values are fixed in protocol v1: the
 * production entry reads no environment variable and no flag for them. A test-only entry may pass a
 * different `WorkerLimits` object to `runWorker` to exercise the same code paths with smaller values.
 */

/** Protocol version written to every response and required of every request that names one. */
export const PROTOCOL_VERSION = "1";

/** Analyzer version of the worker; the host adapter keeps its own constant equal to it. */
export const ANALYZER_VERSION = "0.1.0";

/** Longest accepted request line in bytes; a longer line is discarded up to its newline. */
export const MAX_REQUEST_LINE_BYTES = 64_000_000;
/** Most files in one request. */
export const MAX_FILE_COUNT = 5_000;
/** Largest accepted file content in UTF-8 bytes. */
export const MAX_FILE_CONTENT_BYTES = 2_000_000;
/** Most nodes in one response (also the upper bound of the request's `maxNodes`). */
export const MAX_RESPONSE_NODES = 250_000;
/** Budget of serialized bytes of nodes, edges, evidence and warnings in one response. */
export const MAX_RESPONSE_BYTES = 40_000_000;
/** Longest response line in bytes; a longer line is replaced by a `LIMIT_EXCEEDED` error line. */
export const MAX_RESPONSE_LINE_BYTES = 60_000_000;

/** Deepest tree depth a walk enters; deeper subtrees are skipped. */
export const MAX_WALK_DEPTH = 10_000;
/** Most nodes the walks of one file may visit (a 2 MB file has far fewer than this). */
export const MAX_WALK_WORK = 20_000_000;

/** Parse tick budget of a file: `TICK_BUDGET_BASE + bytes / TICK_BUDGET_BYTES_DIVISOR` progress callbacks. */
export const TICK_BUDGET_BASE = 10_000;
/**
 * See `TICK_BUDGET_BASE`. Realistic generated sources of 1 MB need one tick per 70-90 bytes, which is
 * 16-20 % of the budget (the calibration test caps it at 34 %), so the budget is a margin of about
 * 5 times; the worst adversarial shape measured uses 68 %. The budget allows one tick per 16 bytes.
 */
export const TICK_BUDGET_BYTES_DIVISOR = 16;

/**
 * Parse time budget of a file: `PARSE_TIME_BASE_MS + bytes / PARSE_TIME_BYTES_PER_MS` milliseconds of
 * wall-clock time. It is the second parse guard next to the tick budget: a grammar can need a time
 * per progress callback that grows with the input, which the tick budget cannot see. Typical parses
 * take 0.4-1.3 s for 1-2 MB, so the budget is at least 22 times the slowest typical time at 1 MB and 2 MB.
 */
export const PARSE_TIME_BASE_MS = 5_000;
/** See `PARSE_TIME_BASE_MS`: 64 bytes per millisecond is 64 KiB per second, the speed the request time assumes. */
export const PARSE_TIME_BYTES_PER_MS = 64;

/** Smallest and largest `deadlineMs` a request may carry. */
export const MIN_DEADLINE_MS = 1;
export const MAX_DEADLINE_MS = 3_600_000;
/**
 * Share of a request's deadline in which files may still be parsed and outlined. The rest is for the
 * pure-JavaScript resolution of the finished files (measured at 0.3 to 0.9 times the parse and outline
 * time of the same files), so a file that is cut by the deadline never starves the files before it.
 */
export const PARSE_SHARE_OF_DEADLINE = 0.5;

/** Initial wasm linear memory in 64 KiB pages (32 MiB). */
export const WASM_INITIAL_PAGES = 512;
/** Largest wasm linear memory in 64 KiB pages (256 MiB). */
export const WASM_MAX_PAGES = 4_096;

/** Items (symbols, imports, calls, ...) of all outlines of one request that are kept; the rest of a file is cut. */
export const MAX_OUTLINE_ITEMS = 1_500_000;

/** Cyclomatic complexity is capped at this value. */
export const MAX_CYCLOMATIC = 100_000;
/** Most nodes one body may visit while its decision points are counted. */
export const MAX_COMPLEXITY_WORK = 4_000_000;

/** Longest name built from source text (UnknownExternal names, rendered callees). */
export const MAX_NAME_CHARS = 200;
/** Longest identifier that is kept as a referenced name as it is; a longer one is kept as a digest (see `referenceKey`). */
export const MAX_REFERENCE_CHARS = 128;
/** Longest declared qualified name and literal route path. */
export const MAX_QUALIFIED_NAME_CHARS = 512;

/** Warnings of unresolved IMPORTS and INHERITS facts per request; the cut is announced once. */
export const MAX_FACT_WARNINGS = 200;
/** Supertype hops followed when a member or a test base is looked up. */
export const MAX_HERITAGE_HOPS = 16;
/** Most anonymous supertypes kept for one call site or type; code nested deeper keeps the innermost ones and an unknown supertype for the rest, which never proves a type name. */
export const MAX_ANONYMOUS_SUPERS = 16;
/** Supertypes of one class that are analyzed. */
export const MAX_HERITAGE_PER_OWNER = 256;

/** The target of the clause that stands for the supertypes of a type that its reader did not record (more than `MAX_HERITAGE_PER_OWNER`); it names no type, and the type it belongs to has an open graph. */
export const HERITAGE_CUT = "*";
/** Candidates kept in an ambiguity and edges emitted for one ambiguous call. */
export const MAX_AMBIGUITY_CANDIDATES = 8;

/** The limits a worker process runs with; tests may pass smaller values. */
export interface WorkerLimits {
  readonly maxRequestLineBytes: number;
  readonly maxResponseBytes: number;
  readonly wasmInitialPages: number;
  readonly wasmMaxPages: number;
  readonly tickBase: number;
  readonly tickBytesDivisor: number;
  readonly parseTimeBaseMs: number;
  readonly parseBytesPerMs: number;
  readonly maxWalkDepth: number;
  readonly maxWalkWork: number;
}

/** The production limits. */
export const DEFAULT_LIMITS: WorkerLimits = {
  maxRequestLineBytes: MAX_REQUEST_LINE_BYTES,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  wasmInitialPages: WASM_INITIAL_PAGES,
  wasmMaxPages: WASM_MAX_PAGES,
  tickBase: TICK_BUDGET_BASE,
  tickBytesDivisor: TICK_BUDGET_BYTES_DIVISOR,
  parseTimeBaseMs: PARSE_TIME_BASE_MS,
  parseBytesPerMs: PARSE_TIME_BYTES_PER_MS,
  maxWalkDepth: MAX_WALK_DEPTH,
  maxWalkWork: MAX_WALK_WORK,
};

/** Number of progress callbacks a parse of `bytes` UTF-8 bytes may use. */
export function tickBudget(bytes: number, limits: WorkerLimits = DEFAULT_LIMITS): number {
  return limits.tickBase + Math.floor(bytes / limits.tickBytesDivisor);
}

/** Milliseconds of wall-clock time the parse of a file of `bytes` UTF-8 bytes may take. */
export function perFileParseBudgetMs(bytes: number, limits: WorkerLimits = DEFAULT_LIMITS): number {
  return limits.parseTimeBaseMs + Math.floor(bytes / limits.parseBytesPerMs);
}
