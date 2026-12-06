/**
 * Request framing and validation of protocol v1: strict schema, path rules, size limits. Every
 * rejection is a `RequestError` with the id to echo (a usable id of the request, otherwise `null`).
 * Source text is never interpreted here; the content only gets its size and well-formedness checked.
 */
import { createHash } from "node:crypto";
import {
  MAX_DEADLINE_MS,
  MAX_FILE_CONTENT_BYTES,
  MAX_FILE_COUNT,
  MAX_RESPONSE_NODES,
  MIN_DEADLINE_MS,
  PROTOCOL_VERSION,
} from "./limits.js";
import type { SourceFile, TreeSitterLanguage } from "./types.js";

/** Error codes a rejected request can carry. */
export type RequestErrorCode = "INVALID_ARGUMENT" | "LIMIT_EXCEEDED";

/** A rejected request; the loop answers it with an error response and continues. */
export class RequestError extends Error {
  constructor(
    readonly code: RequestErrorCode,
    message: string,
    readonly id: string | number | null,
  ) {
    super(message);
  }
}

/** A request that passed validation. */
export interface AnalyzeRequest {
  readonly id: string | number;
  /** The files in path order, each with the SHA-256 of its UTF-8 content. */
  readonly files: readonly SourceFile[];
  readonly skipPaths: ReadonlySet<string>;
  /**
   * True when the host withheld some files of the language from the request (a path that breaks the
   * per-file rules, a file that is too large). Absent means false; only the boolean `true` is accepted.
   */
  readonly incomplete?: true;
  readonly maxNodes: number;
  /** Time allowance in milliseconds from the receipt of the request; absent when the host set none. */
  readonly deadlineMs?: number;
}

const REQUEST_KEYS = new Set(["id", "type", "protocolVersion", "language", "files", "skipPaths", "incomplete", "maxNodes", "deadlineMs"]);
const FILE_KEYS = new Set(["path", "content"]);
/** In Unicode mode only an unpaired surrogate is a `Surrogate` code point. */
const LONE_SURROGATE_PATTERN = /\p{Surrogate}/u;
const FORBIDDEN_PATH_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u;
const DRIVE_LETTER = /^[A-Za-z]:/u;
const MAX_PATH_BYTES = 4096;

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasLoneSurrogate(text: string): boolean {
  return LONE_SURROGATE_PATTERN.test(text);
}

/** The id of a request line when it is a string or a finite number without a lone surrogate. */
function usableId(value: unknown): string | number | null {
  if (!isObject(value)) return null;
  const id = value["id"];
  if (typeof id === "string") return hasLoneSurrogate(id) ? null : id;
  if (typeof id === "number" && Number.isFinite(id)) return id;
  return null;
}

/** Decodes and parses one request line. Throws `RequestError` (id null) when it is not JSON text. */
export function parseRequestLine(bytes: Uint8Array): unknown {
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    throw new RequestError("INVALID_ARGUMENT", "the request line is not valid UTF-8", null);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Malformed JSON and JSON nested deeper than the engine accepts both end here.
    throw new RequestError("INVALID_ARGUMENT", "the request line is not valid JSON or is nested too deeply", null);
  }
}

function validatePath(path: unknown, id: string | number | null): string {
  const reject = (reason: string): never => {
    throw new RequestError("INVALID_ARGUMENT", `files[].path ${reason}`, id);
  };
  if (typeof path !== "string" || path.length === 0) return reject("must be a non-empty string");
  if (hasLoneSurrogate(path)) return reject("must be valid Unicode");
  if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) return reject(`must be at most ${MAX_PATH_BYTES} bytes`);
  if (FORBIDDEN_PATH_CHARACTERS.test(path)) return reject("must not contain control or format characters or backslashes");
  if (path.startsWith("/") || DRIVE_LETTER.test(path)) return reject("must be relative");
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return reject("must not contain empty, . or .. segments");
  }
  return path;
}

function validateFiles(value: unknown, id: string | number | null): SourceFile[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new RequestError("INVALID_ARGUMENT", "files must be a non-empty array", id);
  }
  if (value.length > MAX_FILE_COUNT) {
    throw new RequestError("LIMIT_EXCEEDED", `a request may contain at most ${MAX_FILE_COUNT} files`, id);
  }
  const seen = new Set<string>();
  const files: SourceFile[] = [];
  for (const entry of value as unknown[]) {
    if (!isObject(entry)) throw new RequestError("INVALID_ARGUMENT", "each file must be an object", id);
    for (const key of Object.keys(entry)) {
      if (!FILE_KEYS.has(key)) throw new RequestError("INVALID_ARGUMENT", "a file has an unknown field", id);
    }
    const path = validatePath(entry["path"], id);
    const content = entry["content"];
    if (typeof content !== "string") throw new RequestError("INVALID_ARGUMENT", "files[].content must be a string", id);
    if (seen.has(path)) throw new RequestError("INVALID_ARGUMENT", "a path may appear only once in a request", id);
    seen.add(path);
    if (hasLoneSurrogate(content)) {
      throw new RequestError("INVALID_ARGUMENT", "files[].content must be valid Unicode", id);
    }
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_CONTENT_BYTES) {
      throw new RequestError("LIMIT_EXCEEDED", `a file may contain at most ${MAX_FILE_CONTENT_BYTES} bytes`, id);
    }
    files.push({ path, content, hash: createHash("sha256").update(content, "utf8").digest("hex") });
  }
  return files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/** The `incomplete` flag of a request: absent, or the boolean `true` (every other value, `false` and `null` included, is rejected). */
function validateIncomplete(value: Record<string, unknown>, id: string | number): true | undefined {
  if (!("incomplete" in value)) return undefined;
  if (value["incomplete"] !== true) throw new RequestError("INVALID_ARGUMENT", "incomplete must be the boolean true when present", id);
  return true;
}

/** The `deadlineMs` of a request: absent, or an integer from `MIN_DEADLINE_MS` to `MAX_DEADLINE_MS` (null is not absent). */
function validateDeadline(value: Record<string, unknown>, id: string | number): number | undefined {
  if (!("deadlineMs" in value)) return undefined;
  const deadlineMs = value["deadlineMs"];
  if (typeof deadlineMs !== "number" || !Number.isInteger(deadlineMs) || deadlineMs < MIN_DEADLINE_MS || deadlineMs > MAX_DEADLINE_MS) {
    throw new RequestError("INVALID_ARGUMENT", `deadlineMs must be an integer from ${MIN_DEADLINE_MS} to ${MAX_DEADLINE_MS}`, id);
  }
  return deadlineMs;
}

/**
 * Validates a parsed request line. `processLanguage` is the `--language` of the process;
 * `registered` tells whether this build has a language support for it.
 */
export function validateRequest(value: unknown, processLanguage: TreeSitterLanguage, registered: boolean): AnalyzeRequest {
  const echo = usableId(value);
  if (!isObject(value)) throw new RequestError("INVALID_ARGUMENT", "the request must be a JSON object", null);
  for (const key of Object.keys(value)) {
    if (!REQUEST_KEYS.has(key)) throw new RequestError("INVALID_ARGUMENT", "the request has an unknown field", echo);
  }
  if (echo === null) throw new RequestError("INVALID_ARGUMENT", "id must be a string or a number", null);
  if (value["type"] !== "analyze") throw new RequestError("INVALID_ARGUMENT", 'type must be "analyze"', echo);
  if ("protocolVersion" in value && value["protocolVersion"] !== PROTOCOL_VERSION) {
    throw new RequestError("INVALID_ARGUMENT", `protocolVersion must be "${PROTOCOL_VERSION}"`, echo);
  }
  if (value["language"] !== processLanguage) {
    throw new RequestError("INVALID_ARGUMENT", `language must be "${processLanguage}", the language of this process`, echo);
  }
  if (!registered) {
    throw new RequestError("INVALID_ARGUMENT", `the language ${processLanguage} is not available in this worker build`, echo);
  }
  const maxNodes = value["maxNodes"] ?? MAX_RESPONSE_NODES;
  if (typeof maxNodes !== "number" || !Number.isInteger(maxNodes) || maxNodes < 1 || maxNodes > MAX_RESPONSE_NODES) {
    throw new RequestError("INVALID_ARGUMENT", `maxNodes must be an integer from 1 to ${MAX_RESPONSE_NODES}`, echo);
  }
  const deadlineMs = validateDeadline(value, echo);
  const incomplete = validateIncomplete(value, echo);
  const files = validateFiles(value["files"], echo);
  const known = new Set(files.map((file) => file.path));
  const skip = value["skipPaths"] ?? [];
  if (!Array.isArray(skip)) throw new RequestError("INVALID_ARGUMENT", "skipPaths must be an array", echo);
  for (const entry of skip as unknown[]) {
    if (typeof entry !== "string" || !known.has(entry)) {
      throw new RequestError("INVALID_ARGUMENT", "every skipPaths entry must be a path of the request", echo);
    }
  }
  return {
    id: echo,
    files,
    skipPaths: new Set(skip as string[]),
    ...(incomplete === undefined ? {} : { incomplete }),
    maxNodes,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  };
}
