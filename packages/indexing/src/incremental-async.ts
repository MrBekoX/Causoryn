import type { GraphNode } from "@causoryn/domain";
import type { PublishableState } from "@causoryn/domain/ports";

import {
  buildAsyncSidecarSpecs,
  collectSidecarDiagnostics,
  type AdapterDispatchContext,
} from "./adapter-dispatch.js";
import type { BuildPublisher } from "./build-publisher.js";
import { runContractLayer } from "./contract-layer.js";
import { mergeFileFactOutputs, partitionAdapterOutputByFile } from "./file-facts.js";
import { addAdapterGraph } from "./graph-assembly.js";
import { ModuleLayerCollector, type ModuleLayerSettings } from "./module-layer.js";
import { finishModuleLayer } from "./module-layer-assembly.js";
import { runIncrementalTsLanguage } from "./incremental-ts.js";
import {
  isFileFactStore,
  type ActiveBuildLeaseHandle,
  type AdapterOutput,
  type FileFactRecord,
  type IndexDiagnostic,
  type IndexRunOptions,
  type IndexRunResult,
  type PreparedRun,
} from "./index-service-types.js";
import { yieldToEventLoop, type InventoryEntry } from "./inventory.js";
import { countLanguageEntries, hasConfigFileChanged } from "./inventory-planner.js";

/**
 * Async per-file incremental indexing pipeline with early cutoff across all
 * configured languages (Task 2.6). Falls back cleanly (`undefined`) to full
 * `runAsyncFullPipeline` whenever config/fingerprint/language-set changed or cache is cold.
 */
export async function tryRunIncrementalPipelineAsync(input: {
  readonly dispatch: AdapterDispatchContext;
  readonly publisher: BuildPublisher;
  readonly moduleLayer: ModuleLayerSettings;
  readonly prepared: PreparedRun;
  readonly prevMeta: {
    readonly configHash: string;
    readonly analyzerFingerprint: string;
  };
  readonly options: IndexRunOptions;
  readonly claimedLease?: ActiveBuildLeaseHandle | null;
}): Promise<IndexRunResult | undefined> {
  const { dispatch, publisher, prepared, prevMeta, options, claimedLease } = input;
  if (!isFileFactStore(publisher.repository)) return undefined;
  if (prevMeta.configHash !== publisher.configHash) return undefined;
  if (
    prevMeta.analyzerFingerprint.includes("sync-run-degraded") ||
    prevMeta.analyzerFingerprint.includes("worker-unavailable")
  ) {
    return undefined;
  }
  if (hasConfigFileChanged(publisher.repository, publisher.workspaceId, prepared)) {
    return undefined;
  }

  const totalLangFiles = countLanguageEntries(prepared);
  if (totalLangFiles === 0) return undefined;

  const cachedFacts = publisher.repository.listFileFacts(
    publisher.workspaceId,
    prevMeta.analyzerFingerprint,
  );
  if (cachedFacts.length === 0) return undefined;

  const cachedByLang = new Map<string, Map<string, FileFactRecord>>();
  for (const fact of cachedFacts) {
    let langMap = cachedByLang.get(fact.language);
    if (langMap === undefined) {
      langMap = new Map<string, FileFactRecord>();
      cachedByLang.set(fact.language, langMap);
    }
    langMap.set(fact.relativePath, fact);
  }

  // Ensure the set of active languages matches the cached fingerprint exactly
  const activeLangCounts: ReadonlyArray<readonly [string, readonly InventoryEntry[]]> = [
    ["typescript", prepared.tsEntries],
    ["csharp", prepared.csEntries],
    ["python", prepared.pyEntries],
    ["go", prepared.goEntries],
    ["rust", prepared.rsEntries],
    ["java", prepared.javaEntries],
    ["kotlin", prepared.kotlinEntries],
    ["php", prepared.phpEntries],
  ];
  for (const [lang, langEntries] of activeLangCounts) {
    const hadLang = (cachedByLang.get(lang)?.size ?? 0) > 0;
    const hasLang = langEntries.length > 0;
    if (hadLang !== hasLang) {
      return undefined;
    }
  }

  const warnings: string[] = [...prepared.inventoryWarnings];
  const diagnostics: IndexDiagnostic[] = [];
  /** Diagnostics without a file, per language of the adapter that reported them. */
  const pathlessByLanguage = new Map<string, number>();
  const updatedAt = publisher.clock();
  const adapterOutputs: AdapterOutput[] = [];
  const factMapsToPersist: Array<ReadonlyMap<string, FileFactRecord>> = [];
  let totalReanalyzed = 0;
  let earlyCutoffAppliedAny = false;
  let interfaceBrokeCutoffAny = false;
  let processedLangFiles = 0;

  options.onProgress?.({
    phase: "analyzing",
    completed: 0,
    total: totalLangFiles,
    message: "Running incremental dependency analysis",
  });

  // 1) TypeScript / JavaScript
  if (prepared.tsEntries.length > 0) {
    await yieldToEventLoop();
    const tsCached = cachedByLang.get("typescript") ?? new Map<string, FileFactRecord>();
    const tsOutcome = runIncrementalTsLanguage({
      workspaceId: publisher.workspaceId,
      adapters: dispatch.adapters,
      canonicalRoot: prepared.canonicalRoot,
      tsEntries: prepared.tsEntries,
      tsConfigEntries: prepared.tsConfigEntries,
      hasWorkspacePackageJson: prepared.packageJsonEntries.length > 0,
      cachedByPath: tsCached,
      analyzerFingerprint: prevMeta.analyzerFingerprint,
      updatedAt,
      warnings,
      diagnostics,
    });
    if (tsOutcome === undefined) return undefined;
    adapterOutputs.push(tsOutcome.output);
    factMapsToPersist.push(tsOutcome.updatedFacts);
    totalReanalyzed += tsOutcome.reanalyzedFiles;
    if (tsOutcome.reanalyzedFiles > 0) {
      if (tsOutcome.earlyCutoffApplied) {
        earlyCutoffAppliedAny = true;
      } else {
        interfaceBrokeCutoffAny = true;
      }
    }
    processedLangFiles += prepared.tsEntries.length;
    options.onProgress?.({
      phase: "analyzing",
      completed: processedLangFiles,
      total: totalLangFiles,
      message: `Analyzed TypeScript (${String(tsOutcome.reanalyzedFiles)} reanalyzed, ${String(prepared.tsEntries.length - tsOutcome.reanalyzedFiles)} cached)`,
    });
    await yieldToEventLoop();
  }

  // 2) Sidecar languages (C#, Python, Go, Rust, Java, Kotlin, PHP) — skip adapter completely when 0 files changed!
  const sidecarSpecs = buildAsyncSidecarSpecs(dispatch, prepared);
  for (const spec of sidecarSpecs) {
    if (spec.entries.length === 0) continue;
    const langCached = cachedByLang.get(spec.lang) ?? new Map<string, FileFactRecord>();
    const entryByPath = new Map(spec.entries.map((e) => [e.relativePath, e]));
    const currentPaths = new Set(entryByPath.keys());

    const dirtyEntries = spec.entries.filter((entry) => {
      const prev = langCached.get(entry.relativePath);
      return prev === undefined || prev.contentHash !== entry.contentHash;
    });
    const hasDeleted = [...langCached.keys()].some((p) => !currentPaths.has(p));

    if (dirtyEntries.length === 0 && !hasDeleted) {
      const merged = mergeFileFactOutputs([...langCached.values()], {
        analyzerId: spec.analyzerId,
        analyzerVersion: spec.analyzerVersion,
        state: "ready",
      });
      if (merged === undefined) return undefined;
      adapterOutputs.push(merged);
    } else {
      // Re-analyze language files with full cross-file context so zero sidecar edge is lost
      const res = await spec.runAdapter(spec.entries);
      if (!res.workerAvailable) return undefined;
      collectSidecarDiagnostics(spec.lang, res, warnings, diagnostics, pathlessByLanguage);
      const freshMap = partitionAdapterOutputByFile({
        workspaceId: publisher.workspaceId,
        analyzerFingerprint: prevMeta.analyzerFingerprint,
        language: spec.lang,
        updatedAt,
        targetEntries: spec.entries,
        nodes: res.nodes,
        edges: res.edges,
        evidence: res.evidence,
      });
      adapterOutputs.push({
        analyzerId: spec.analyzerId,
        analyzerVersion: spec.analyzerVersion,
        state: res.state,
        nodes: res.nodes,
        edges: res.edges,
        evidence: res.evidence,
      });
      factMapsToPersist.push(freshMap);
      totalReanalyzed += spec.entries.length;
      interfaceBrokeCutoffAny = true;
    }

    processedLangFiles += spec.entries.length;
    options.onProgress?.({
      phase: "analyzing",
      completed: processedLangFiles,
      total: totalLangFiles,
      message: `Processed ${spec.lang} files`,
    });
  }

  // 3) Index-time contract discovery (WP7b). Derived data: it is recomputed from the inventory and
  // the merged adapter nodes on every build, so it is never part of the per-file fact cache.
  const contractOutput = runContractLayer(
    {
      contracts: dispatch.adapters.contracts,
      workspaceId: publisher.workspaceId,
      entries: prepared.entries,
      nodeSets: adapterOutputs.map((output) => output.nodes),
      edgeSets: adapterOutputs.map((output) => output.edges),
    },
    { warnings, diagnostics, pathlessByLanguage },
  );
  if (contractOutput !== undefined) adapterOutputs.push(contractOutput);

  const contentHashByPath = new Map<string, string>(
    prepared.entries.map((entry) => [entry.relativePath, entry.contentHash]),
  );
  const createdAt = publisher.clock();

  await yieldToEventLoop();
  options.onProgress?.({
    phase: "building",
    completed: totalLangFiles,
    total: totalLangFiles,
    message: "Building incremental snapshot graph",
  });

  const buildAttempt = publisher.openBuildOrRecover(
    prepared.entries,
    prevMeta.analyzerFingerprint,
    createdAt,
    prepared.entries.length,
    prepared.tsEntries.length,
    prepared.csEntries.length,
    warnings,
    diagnostics,
    claimedLease,
  );
  if (buildAttempt.kind === "reused") {
    return buildAttempt.result;
  }
  const { opened, activeLease } = buildAttempt;

  try {
    let finalState: PublishableState = "ready";
    try {
      publisher.syncInventoryRecordsForBuild(opened.buildId, prepared.entries);
      const nodeByKey = new Map<string, GraphNode>();
      const layer = ModuleLayerCollector.forRun(input.moduleLayer);
      publisher.withTransaction(() => {
        for (const output of adapterOutputs) {
          addAdapterGraph(
            publisher.repository,
            publisher.workspaceId,
            opened.buildId,
            opened.workspaceNode,
            output,
            contentHashByPath,
            nodeByKey,
            layer,
          );
          if (output.state !== "ready") finalState = "partial";
        }
      });
      // Derived Package/Module layer (CD1): LAST (the contract output is the last element of
      // `adapterOutputs`), rebuilt from the full merged graph on every run.
      if (finishModuleLayer(publisher, opened, layer, prepared.entries, warnings)) {
        finalState = "partial";
      }
      if (diagnostics.length > 0) finalState = "partial";

      const currentLangPaths = new Set<string>([
        ...prepared.tsEntries.map((e) => e.relativePath),
        ...prepared.csEntries.map((e) => e.relativePath),
        ...prepared.pyEntries.map((e) => e.relativePath),
        ...prepared.goEntries.map((e) => e.relativePath),
        ...prepared.rsEntries.map((e) => e.relativePath),
        ...prepared.javaEntries.map((e) => e.relativePath),
        ...prepared.kotlinEntries.map((e) => e.relativePath),
        ...prepared.phpEntries.map((e) => e.relativePath),
      ]);
      publisher.persistFileFactsForBuild(
        currentLangPaths,
        factMapsToPersist,
        diagnostics,
        pathlessByLanguage,
      );
    } catch (error) {
      publisher.failBuild(opened.buildId, error);
    }

    options.onProgress?.({
      phase: "publishing",
      completed: totalLangFiles,
      total: totalLangFiles,
      message: "Publishing incremental snapshot",
    });
    const result = publisher.finalizePublish(
      opened.buildId,
      finalState,
      prepared.entries.length,
      prepared.tsEntries.length,
      prepared.csEntries.length,
      warnings,
      diagnostics,
      {
        reanalyzedFiles: totalReanalyzed,
        cachedFiles: totalLangFiles - totalReanalyzed,
        earlyCutoffApplied: earlyCutoffAppliedAny && !interfaceBrokeCutoffAny,
      },
    );
    options.onProgress?.({
      phase: "done",
      completed: totalLangFiles,
      total: totalLangFiles,
      message: `Published snapshot ${result.snapshotId}`,
    });
    return result;
  } finally {
    activeLease?.release();
  }
}
