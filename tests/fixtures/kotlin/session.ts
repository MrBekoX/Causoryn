/**
 * Test helper for the Kotlin analyzer: one in-process worker (one parser runtime for the whole test
 * file) that answers analyze requests through the real protocol loop, plus small readers for the
 * response. The Kotlin support is passed explicitly, so the tests do not depend on the production
 * registry; the production bundle is exercised separately through `runWorkerProcess`.
 */
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { EmbeddedLock } from "../../../adapters/jvm-php/src/worker/integrity.js";
import { runWorker } from "../../../adapters/jvm-php/src/worker/protocol.js";
import { kotlinSupport } from "../../../adapters/jvm-php/src/worker/kotlin/outline.js";
import { LineSink } from "../../helpers/line-sink.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const LOCK_PATH = path.join(REPO_ROOT, "native", "tree-sitter-worker", "grammars.lock.json");
const SHOP_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "shop");

/** One reference to a node, as the protocol writes it. */
export interface Ref {
  readonly kind: string;
  readonly qualifiedName: string;
  readonly relativePath?: string;
}

/** The parts of a response the tests read. */
export interface KotlinResponse {
  readonly id: string;
  readonly status: string;
  readonly worker: { readonly analyzerId: string; readonly analyzerVersion: string };
  readonly capabilities: Record<string, unknown>;
  readonly coverageRatio: number;
  readonly unsupportedConstructs: string[];
  readonly warnings: string[];
  readonly diagnostics: { relativePath: string; code: string; message: string; line: number }[];
  readonly nodes: {
    kind: string;
    qualifiedName: string;
    language: string;
    relativePath?: string;
    span?: { startLine: number; endLine: number };
    attributes: Record<string, unknown>;
  }[];
  readonly edges: {
    kind: string;
    from: Ref;
    to: Ref;
    resolution: string;
    evidence: { kind: string; span: { relativePath: string; startLine: number; endLine: number } }[];
    ambiguity?: { candidates: string[]; reason: string };
  }[];
}

/** An embedded lock built from the lock file, as the build script embeds it. */
function readLock(): EmbeddedLock {
  const lock = JSON.parse(readFileSync(LOCK_PATH, "utf8")) as {
    runtime: { files: Record<string, { sha256: string; bytes: number }> };
    grammars: Record<string, { file: string; sha256: string; bytes: number }>;
  };
  const runtimeFile = lock.runtime.files["web-tree-sitter.wasm"];
  if (runtimeFile === undefined) throw new Error("the lock has no runtime entry");
  const grammars: Record<string, { file: string; sha256: string; bytes: number }> = {};
  for (const [id, entry] of Object.entries(lock.grammars)) {
    grammars[id] = { file: path.basename(entry.file), sha256: entry.sha256, bytes: entry.bytes };
  }
  return { runtime: { "web-tree-sitter.wasm": runtimeFile }, grammars };
}

/** One long-lived in-process worker. */
export class KotlinSession {
  private readonly queue: string[] = [];
  private wake: (() => void) | undefined;
  private closed = false;
  private readonly waiting = new Map<string, (response: KotlinResponse) => void>();
  private readonly finished: Promise<number>;
  private counter = 0;
  private readonly stdout: LineSink;

  /** Number of chunks the worker has written so far. */
  get chunksWritten(): number {
    return this.stdout.chunks;
  }

  constructor() {
    // A response line arrives as several chunks; the sink joins them before the line is parsed.
    const stdout = new LineSink((line) => {
      const response = JSON.parse(line) as KotlinResponse;
      this.waiting.get(response.id)?.(response);
      this.waiting.delete(response.id);
    });
    this.stdout = stdout;
    const stderr = { write: (_chunk: string, callback: (error?: Error | null) => void): boolean => (callback(), true), on: (): void => undefined };
    this.finished = runWorker(["--language", "kotlin"], this.input(), stdout, stderr, {
      languages: { kotlin: kotlinSupport },
      assetsDir: realpathSync.native(path.join(REPO_ROOT, "native", "tree-sitter-worker", "dist", "tree-sitter")),
      lock: readLock(),
    });
  }

  private async *input(): AsyncGenerator<string> {
    for (;;) {
      const line = this.queue.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  /** Sends one analyze request and waits for its response. */
  analyze(files: readonly { path: string; content: string }[], extra: Record<string, unknown> = {}): Promise<KotlinResponse> {
    this.counter += 1;
    const id = `k${this.counter}`;
    const line = `${JSON.stringify({ id, type: "analyze", protocolVersion: "1", language: "kotlin", files, ...extra })}\n`;
    const answer = new Promise<KotlinResponse>((resolve) => this.waiting.set(id, resolve));
    this.queue.push(line);
    this.wake?.();
    return answer;
  }

  /** Ends the worker loop and waits for its exit code. */
  async close(): Promise<number> {
    this.closed = true;
    this.wake?.();
    return this.finished;
  }
}

/** The text of a fixture of the shop project. */
export function shopFile(name: string): { path: string; content: string } {
  return { path: `src/main/kotlin/${name}`, content: readFileSync(path.join(SHOP_DIR, name), "utf8") };
}

/** Qualified names of the nodes of a kind, sorted. */
export function names(response: KotlinResponse, kind: string): string[] {
  return response.nodes.filter((node) => node.kind === kind).map((node) => node.qualifiedName).sort();
}

/** `from -> to [resolution]` lines of the edges of a kind, sorted. */
export function edgeLines(response: KotlinResponse, kind: string): string[] {
  const label = (ref: Ref): string => `${ref.kind}:${ref.qualifiedName}`;
  return response.edges
    .filter((edge) => edge.kind === kind)
    .map((edge) => `${label(edge.from)} -> ${label(edge.to)} [${edge.resolution}]`)
    .sort();
}

/** The attributes of the node with a kind and qualified name. */
export function attributesOf(response: KotlinResponse, kind: string, qualifiedName: string): Record<string, unknown> | undefined {
  return response.nodes.find((node) => node.kind === kind && node.qualifiedName === qualifiedName)?.attributes;
}
