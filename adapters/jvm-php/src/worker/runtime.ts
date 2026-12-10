/**
 * The WebAssembly parser runtime of the worker. `web-tree-sitter` and one grammar are started from
 * bytes that `integrity.ts` has already hashed against the embedded lock: no URL, no path chosen by
 * the analyzed workspace and no network. A parse is bounded by a tick budget (progress callbacks,
 * not the clock), by a time budget per file and by the deadline of the request (both read the
 * clock), and by a bounded wasm linear memory.
 *
 * A wasm memory abort poisons the module: the next parse fails and so does a second `Parser.init`.
 * The runtime remembers that and refuses to parse again; the host starts a fresh process.
 */
import { Language, Parser, type Tree } from "web-tree-sitter";
import { monotonicClock, type Clock, type DeadlineView } from "./deadline.js";
import { loadVerifiedAssets, embeddedLock, type EmbeddedLock } from "./integrity.js";
import { perFileParseBudgetMs, tickBudget, type WorkerLimits } from "./limits.js";
import type { LanguageSupport } from "./types.js";

/** The part of the WebAssembly API the worker uses (the project libs carry no WebAssembly types). */
declare const WebAssembly: {
  Memory: new (descriptor: { initial: number; maximum: number }) => object;
};

/** Receives the worker's log lines; the protocol loop writes them to stderr with the worker prefix. */
export type Logger = (message: string) => void;

/** Observation points for tests; production passes none. */
export interface WorkerHooks {
  /** Called right before each `Language.load`, after the integrity check passed. */
  readonly onLanguageLoad?: (language: string) => void;
}

/** What one parse produced. */
export type ParseOutcome =
  | { readonly kind: "tree"; readonly tree: Tree }
  | { readonly kind: "budget"; readonly ticks: number; readonly offset: number; readonly budget: number }
  | { readonly kind: "time"; readonly budgetMs: number }
  | { readonly kind: "deadline" }
  | { readonly kind: "aborted" }
  | { readonly kind: "failed" };

/** True for the error the wasm module raises when it runs out of memory or aborts. */
export function isWasmAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "RuntimeError" &&
    typeof (error as { message?: unknown }).message === "string" &&
    ((error as { message: string }).message).startsWith("Aborted")
  );
}

/** Everything `ParserRuntime.start` needs. */
export interface RuntimeStart {
  readonly assetsDir: string;
  readonly support: LanguageSupport;
  readonly limits: WorkerLimits;
  readonly log: Logger;
  readonly hooks?: WorkerHooks | undefined;
  /** The lock to verify against; defaults to the lock embedded in the bundle. */
  readonly lock?: EmbeddedLock | undefined;
  /** Time source of the parse time budget; defaults to the monotonic clock. */
  readonly clock?: Clock | undefined;
}

/** A started parser for one language. */
export class ParserRuntime {
  private poisoned = false;

  private constructor(
    private readonly parser: Parser,
    private readonly limits: WorkerLimits,
    private readonly clock: Clock,
  ) {}

  /**
   * Verifies the assets, then starts the runtime and loads the grammar. Throws `IntegrityError` before
   * any wasm is instantiated when an asset does not match the lock.
   */
  static async start(start: RuntimeStart): Promise<ParserRuntime> {
    const { runtime, grammar } = loadVerifiedAssets(
      start.assetsDir,
      start.support.language,
      start.support.grammarFile,
      start.lock ?? embeddedLock(),
    );
    const memory = new WebAssembly.Memory({
      initial: start.limits.wasmInitialPages,
      maximum: start.limits.wasmMaxPages,
    });
    // The Emscripten module prints on abort; keep that off stdout, which carries protocol lines only.
    const forward = (text: unknown): void => start.log(String(text));
    await Parser.init({ wasmBinary: runtime, wasmMemory: memory, print: forward, printErr: forward });
    start.hooks?.onLanguageLoad?.(start.support.language);
    const language = await Language.load(new Uint8Array(grammar));
    const parser = new Parser();
    parser.setLanguage(language);
    return new ParserRuntime(parser, start.limits, start.clock ?? monotonicClock);
  }

  /** True once a wasm abort happened; no further parse is attempted. */
  get isPoisoned(): boolean {
    return this.poisoned;
  }

  /**
   * Parses `source`. The caller owns the returned tree and must `delete()` it in a `finally`.
   * `bytes` is the UTF-8 size of the source (it sets the tick budget and the time budget). The parse
   * is cancelled when, checked at every progress callback and in this order, the ticks are spent (the
   * clock-free guard), the time budget of the file is spent, or the parse share of the request's
   * deadline is spent.
   */
  parse(source: string, bytes: number, deadline?: DeadlineView): ParseOutcome {
    if (this.poisoned) return { kind: "aborted" };
    const budget = tickBudget(bytes, this.limits);
    const budgetMs = perFileParseBudgetMs(bytes, this.limits);
    const startedAt = this.clock();
    let ticks = 0;
    let offset = 0;
    const guard: { cancelled: "ticks" | "time" | "deadline" | undefined } = { cancelled: undefined };
    try {
      const tree = this.parser.parse(source, null, {
        progressCallback: (state) => {
          ticks += 1;
          offset = state.currentOffset;
          if (ticks > budget) guard.cancelled = "ticks";
          else if (this.clock() - startedAt > budgetMs) guard.cancelled = "time";
          else if (deadline?.parseExpired === true) guard.cancelled = "deadline";
          return guard.cancelled !== undefined;
        },
      });
      if (tree === null) {
        // Cancelled by the callback: start the next parse from the beginning.
        this.parser.reset();
        if (guard.cancelled === "time") return { kind: "time", budgetMs };
        if (guard.cancelled === "deadline") return { kind: "deadline" };
        return { kind: "budget", ticks, offset, budget };
      }
      return { kind: "tree", tree };
    } catch (error) {
      if (isWasmAbort(error)) {
        this.poisoned = true;
        return { kind: "aborted" };
      }
      this.parser.reset();
      return { kind: "failed" };
    }
  }

  /** Frees the parser; never throws (a poisoned module may refuse). */
  dispose(): void {
    try {
      this.parser.delete();
    } catch {
      // Nothing to free after an abort.
    }
  }
}
