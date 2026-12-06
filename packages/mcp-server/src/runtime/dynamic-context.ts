import { AsyncLocalStorage } from "node:async_hooks";

import type { GraphRepository, SymbolSearchStore } from "@causoryn/domain/ports";
import type { IndexJobManager, IndexService } from "@causoryn/indexing";
import type { SqliteWikiStore } from "@causoryn/storage-sqlite";
import type { WikiSearchStore } from "@causoryn/wiki";
import type { OutputAccessPolicy, WorkspaceAccessPolicy } from "@causoryn/workspace";

import type { CausorynServerConfig } from "../config.js";
import type {
  ActiveIndexJobInfo,
  CausorynContext,
  LiveWatchStatus,
  WaitForInitialIndexOptions,
} from "../context.js";
import type { PreflightManifestStore } from "../preflight-store.js";

export interface DynamicCausorynContext extends CausorynContext {
  readonly current: CausorynContext;
  rebind(nextContext: CausorynContext): void;
  /**
   * Runs one unit of work (a tool call) pinned to the context generation that
   * is active when it starts. Every getter read inside `work` — including
   * after awaits — resolves to that generation, and a `rebind` during `work`
   * defers closing it until `work` settles.
   */
  runPinned<T>(work: () => Promise<T> | T): Promise<T>;
}

/** One bound context plus the number of pinned calls still using it. */
interface ContextGeneration {
  readonly context: CausorynContext;
  inFlight: number;
  /** No longer the active binding (rebound away or the wrapper was closed). */
  retired: boolean;
  closed: boolean;
}

/**
 * Getter-based dynamic `CausorynContext` wrapper used by the MCP roots binder.
 *
 * `rebind` atomically switches the binding that NEW work sees. Work started
 * through `runPinned` keeps its generation for its whole lifetime (resolved
 * through AsyncLocalStorage, so awaits inside a tool call cannot observe a
 * rebind), and a retired generation is closed only after its last pinned
 * call settles — an in-flight call never finishes against another workspace
 * or a closed SQLite connection. Reads outside `runPinned` use the current
 * binding.
 */
export function createDynamicCausorynContext(
  initialContext: CausorynContext,
): DynamicCausorynContext {
  const pinnedGeneration = new AsyncLocalStorage<ContextGeneration>();
  let activeGeneration: ContextGeneration = {
    context: initialContext,
    inFlight: 0,
    retired: false,
    closed: false,
  };
  const target = (): CausorynContext =>
    (pinnedGeneration.getStore() ?? activeGeneration).context;
  const closeGeneration = (generation: ContextGeneration): void => {
    if (generation.closed) return;
    generation.closed = true;
    try {
      generation.context.close();
    } catch (error) {
      activeGeneration.context.logger(
        `[causoryn] could not close the previous context: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const retire = (generation: ContextGeneration): void => {
    generation.retired = true;
    // The live watcher serves no in-flight call: it stops now, not when the last call settles.
    try {
      generation.context.stopLiveWatch?.();
    } catch (error) {
      activeGeneration.context.logger(
        `[causoryn] could not stop the live watcher of the previous context: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (generation.inFlight === 0) closeGeneration(generation);
  };
  return {
    get current(): CausorynContext {
      return activeGeneration.context;
    },
    get config(): CausorynServerConfig {
      return target().config;
    },
    get policy(): WorkspaceAccessPolicy {
      return target().policy;
    },
    get repository(): GraphRepository {
      return target().repository;
    },
    get symbolSearch(): SymbolSearchStore | null {
      return target().symbolSearch;
    },
    get indexService(): IndexService {
      return target().indexService;
    },
    get jobManager(): IndexJobManager {
      return target().jobManager;
    },
    get outputPolicy(): OutputAccessPolicy | null {
      return target().outputPolicy;
    },
    get wikiStore(): SqliteWikiStore | null {
      return target().wikiStore;
    },
    get wikiSearch(): WikiSearchStore | null {
      return target().wikiSearch;
    },
    get preflightStore(): PreflightManifestStore {
      return target().preflightStore;
    },
    get clock(): () => string {
      return target().clock;
    },
    get logger(): (message: string) => void {
      return target().logger;
    },
    get startupWarnings(): readonly string[] {
      return target().startupWarnings ?? [];
    },
    startDeferredIndex(): void {
      target().startDeferredIndex?.();
    },
    waitForInitialIndex(timeoutOrOptions?: number | WaitForInitialIndexOptions): Promise<void> {
      const context = target();
      return context.waitForInitialIndex
        ? context.waitForInitialIndex(timeoutOrOptions)
        : Promise.resolve();
    },
    getActiveIndexJob(): ActiveIndexJobInfo | null {
      const context = target();
      return context.getActiveIndexJob ? context.getActiveIndexJob() : null;
    },
    liveWatchStatus(): LiveWatchStatus | undefined {
      return target().liveWatchStatus?.();
    },
    close(): void {
      // Shutdown: the active generation closes now, or after its in-flight
      // calls settle. Idempotent (a generation is closed at most once).
      retire(activeGeneration);
    },
    rebind(nextContext: CausorynContext): void {
      if (nextContext === activeGeneration.context) return;
      const previous = activeGeneration;
      activeGeneration = { context: nextContext, inFlight: 0, retired: false, closed: false };
      retire(previous);
    },
    async runPinned<T>(work: () => Promise<T> | T): Promise<T> {
      // Nested calls stay on the generation that is already pinned.
      if (pinnedGeneration.getStore() !== undefined) return await work();
      const generation = activeGeneration;
      generation.inFlight += 1;
      try {
        return await pinnedGeneration.run(generation, work);
      } finally {
        generation.inFlight -= 1;
        if (generation.retired && generation.inFlight === 0) closeGeneration(generation);
      }
    },
  };
}
