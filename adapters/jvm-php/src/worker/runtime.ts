/**
 * The WebAssembly parser runtime of the worker. `web-tree-sitter` and one grammar are started from
 * bytes that `integrity.ts` has already hashed against the embedded lock: no URL, no path chosen by
 * the analyzed workspace and no network. A parse is bounded by a tick budget (progress callbacks,
 * not the clock) and by a bounded wasm linear memory.
 *
 * A wasm memory abort poisons the module: the next parse fails and so does a second `Parser.init`.
 * The runtime remembers that and refuses to parse again; the host starts a fresh process.
 */
import { Language, Parser, type Tree } from "web-tree-sitter";
import { loadVerifiedAssets, embeddedLock, type EmbeddedLock } from "./integrity.js";
import { tickBudget, type WorkerLimits } from "./limits.js";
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
}

/** A started parser for one language. */
export class ParserRuntime {
  private poisoned = false;

  private constructor(
    private readonly parser: Parser,
    private readonly limits: WorkerLimits,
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
    return new ParserRuntime(parser, start.limits);
  }

  /** True once a wasm abort happened; no further parse is attempted. */
  get isPoisoned(): boolean {
    return this.poisoned;
  }

  /**
   * Parses `source`. The caller owns the returned tree and must `delete()` it in a `finally`.
   * `bytes` is the UTF-8 size of the source (it sets the tick budget).
   */
  parse(source: string, bytes: number): ParseOutcome {
    if (this.poisoned) return { kind: "aborted" };
    const budget = tickBudget(bytes, this.limits);
    let ticks = 0;
    let offset = 0;
    try {
      const tree = this.parser.parse(source, null, {
        progressCallback: (state) => {
          ticks += 1;
          offset = state.currentOffset;
          return ticks > budget;
        },
      });
      if (tree === null) {
        // Cancelled by the callback: start the next parse from the beginning.
        this.parser.reset();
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
