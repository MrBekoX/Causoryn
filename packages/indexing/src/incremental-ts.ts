import type { GraphNode } from "@causoryn/domain";
import type { IndexingAdaptersPort, PublishableState } from "@causoryn/domain/ports";

import type { BuildPublisher } from "./build-publisher.js";
import { runContractLayer } from "./contract-layer.js";
import {
  mergeFileFactOutputs,
  parseFileFactPayload,
  partitionAdapterOutputByFile,
} from "./file-facts.js";
import { addAdapterGraph, appendAll } from "./graph-assembly.js";
import { ModuleLayerCollector, type ModuleLayerSettings } from "./module-layer.js";
import { finishModuleLayer } from "./module-layer-assembly.js";
import {
  isFileFactStore,
  type AdapterOutput,
  type FileFactRecord,
  type IndexDiagnostic,
  type IndexRunResult,
  type PreparedRun,
} from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";
import { hasConfigFileChanged } from "./inventory-planner.js";
import { computeTsContextPaths } from "./ts-context.js";

export interface IncrementalTsOutcome {
  readonly output: AdapterOutput;
  readonly updatedFacts: Map<string, FileFactRecord>;
  readonly reanalyzedFiles: number;
  readonly earlyCutoffApplied: boolean;
}

/**
 * Executes incremental TypeScript analysis with per-file `publicInterfaceHash`
 * early cutoff (Mokhov et al., ICFP 2018).
 */
export function runIncrementalTsLanguage(input: {
  readonly workspaceId: string;
  readonly adapters: IndexingAdaptersPort;
  readonly canonicalRoot: string;
  readonly tsEntries: readonly InventoryEntry[];
  readonly tsConfigEntries: readonly InventoryEntry[];
  readonly hasWorkspacePackageJson: boolean;
  readonly cachedByPath: ReadonlyMap<string, FileFactRecord>;
  readonly analyzerFingerprint: string;
  readonly updatedAt: string;
  readonly warnings: string[];
  readonly diagnostics: IndexDiagnostic[];
}): IncrementalTsOutcome | undefined {
  const {
    workspaceId,
    adapters,
    canonicalRoot,
    tsEntries,
    tsConfigEntries,
    hasWorkspacePackageJson,
    cachedByPath,
    analyzerFingerprint,
    updatedAt,
    warnings,
    diagnostics,
  } = input;
  const entryByPath = new Map(tsEntries.map((e) => [e.relativePath, e]));
  const currentPaths = new Set(entryByPath.keys());

  // Build reverse dependency map from cached facts
  const reverseDependents = new Map<string, Set<string>>();
  for (const [filePath, fact] of cachedByPath) {
    const parsed = parseFileFactPayload(fact);
    if (parsed === undefined) return undefined;
    for (const dep of parsed.importedPaths) {
      let rev = reverseDependents.get(dep);
      if (rev === undefined) {
        rev = new Set<string>();
        reverseDependents.set(dep, rev);
      }
      rev.add(filePath);
    }
  }

  const dirtySet = new Set<string>();
  for (const entry of tsEntries) {
    const prev = cachedByPath.get(entry.relativePath);
    if (prev === undefined || prev.contentHash !== entry.contentHash) {
      dirtySet.add(entry.relativePath);
    }
  }

  let interfaceChangedAny = false;
  for (const prevPath of cachedByPath.keys()) {
    if (!currentPaths.has(prevPath)) {
      interfaceChangedAny = true;
      const deps = reverseDependents.get(prevPath);
      if (deps !== undefined) {
        for (const dep of deps) {
          if (currentPaths.has(dep)) dirtySet.add(dep);
        }
      }
    }
  }

  const mergedFacts = new Map<string, FileFactRecord>();
  for (const [p, fact] of cachedByPath) {
    if (currentPaths.has(p)) {
      mergedFacts.set(p, fact);
    }
  }

  const reanalyzedSet = new Set<string>();
  const updatedFacts = new Map<string, FileFactRecord>();
  let earlyCutoffHits = 0;
  let state: "ready" | "partial" = "ready";

  for (let pass = 0; pass < 8; pass += 1) {
    const batch = [...dirtySet]
      .filter((p) => !reanalyzedSet.has(p) && entryByPath.has(p))
      .sort();
    if (batch.length === 0) break;

    const batchSet = new Set(batch);
    const batchEntries = batch.map((p) => entryByPath.get(p)!);
    const contextEntries = computeTsContextPaths(
      batch,
      tsEntries,
      mergedFacts,
      tsConfigEntries.length > 0,
      hasWorkspacePackageJson,
    );

    const adapterResult = adapters.typescript.analyzeProgram({
      workspaceId,
      rootDir: canonicalRoot,
      sources: contextEntries.map((entry) => ({
        relativePath: entry.relativePath,
        content: entry.content,
      })),
      configFiles: tsConfigEntries.map((entry) => ({
        relativePath: entry.relativePath,
        content: entry.content,
      })),
    });

    const batchDiagnostics = adapterResult.diagnostics.filter((d) =>
      batchSet.has(d.relativePath),
    );
    if (batchDiagnostics.length > 0) {
      state = "partial";
    }
    for (const diagnostic of batchDiagnostics) {
      const converted: IndexDiagnostic = {
        relativePath: diagnostic.relativePath,
        code: diagnostic.code,
        message: diagnostic.message,
        line: diagnostic.line,
      };
      diagnostics.push(converted);
      warnings.push(
        `diagnostic: ${converted.relativePath}:${String(converted.line)} ${converted.code} ${converted.message}`,
      );
    }
    appendAll(warnings, adapterResult.warnings);

    const freshFacts = partitionAdapterOutputByFile({
      workspaceId,
      analyzerFingerprint,
      language: "typescript",
      updatedAt,
      targetEntries: batchEntries,
      nodes: adapterResult.nodes,
      edges: adapterResult.edges,
      evidence: [],
    });

    for (const filePath of batch) {
      reanalyzedSet.add(filePath);
      const newFact = freshFacts.get(filePath);
      if (newFact === undefined) return undefined;
      const prevFact = cachedByPath.get(filePath);
      mergedFacts.set(filePath, newFact);
      updatedFacts.set(filePath, newFact);

      if (
        prevFact !== undefined &&
        newFact.publicInterfaceHash === prevFact.publicInterfaceHash
      ) {
        earlyCutoffHits += 1;
      } else {
        interfaceChangedAny = true;
        const dependents = reverseDependents.get(filePath);
        if (dependents !== undefined) {
          for (const dep of dependents) {
            if (currentPaths.has(dep) && !reanalyzedSet.has(dep)) {
              dirtySet.add(dep);
            }
          }
        }
      }
    }
  }

  for (const p of dirtySet) {
    if (entryByPath.has(p) && !reanalyzedSet.has(p)) {
      return undefined;
    }
  }

  const mergedOutput = mergeFileFactOutputs([...mergedFacts.values()], {
    analyzerId: adapters.typescript.analyzerId,
    analyzerVersion: adapters.typescript.version,
    state,
  });
  if (mergedOutput === undefined) return undefined;

  return {
    output: mergedOutput,
    updatedFacts,
    reanalyzedFiles: reanalyzedSet.size,
    earlyCutoffApplied: earlyCutoffHits > 0 && !interfaceChangedAny,
  };
}

/**
 * Synchronous TS-only incremental early-cutoff path for `runIncrementalIndex`.
 */
export function tryRunSyncTsIncremental(input: {
  readonly publisher: BuildPublisher;
  readonly moduleLayer: ModuleLayerSettings;
  readonly adapters: IndexingAdaptersPort;
  readonly prepared: PreparedRun;
  readonly prevMeta: {
    readonly configHash: string;
    readonly analyzerFingerprint: string;
  };
}): IndexRunResult | undefined {
  const { publisher, adapters, prepared, prevMeta } = input;
  if (!isFileFactStore(publisher.repository)) return undefined;
  if (prepared.tsEntries.length === 0) return undefined;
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

  const cachedFacts = publisher.repository.listFileFacts(
    publisher.workspaceId,
    prevMeta.analyzerFingerprint,
  );
  if (cachedFacts.length === 0) return undefined;
  const cachedTsByPath = new Map<string, FileFactRecord>();
  for (const fact of cachedFacts) {
    if (fact.language === "typescript") {
      cachedTsByPath.set(fact.relativePath, fact);
    }
  }
  if (cachedTsByPath.size === 0) return undefined;

  const warnings: string[] = [...prepared.inventoryWarnings];
  const diagnostics: IndexDiagnostic[] = [];
  const updatedAt = publisher.clock();
  const tsOutcome = runIncrementalTsLanguage({
    workspaceId: publisher.workspaceId,
    adapters,
    canonicalRoot: prepared.canonicalRoot,
    tsEntries: prepared.tsEntries,
    tsConfigEntries: prepared.tsConfigEntries,
    hasWorkspacePackageJson: prepared.packageJsonEntries.length > 0,
    cachedByPath: cachedTsByPath,
    analyzerFingerprint: prevMeta.analyzerFingerprint,
    updatedAt,
    warnings,
    diagnostics,
  });
  if (tsOutcome === undefined) return undefined;

  // Index-time contract discovery (WP7b): derived from the inventory and the merged TS nodes.
  /** Diagnostics without a file (the contract layer's truncation), charged to their producer. */
  const pathlessByLanguage = new Map<string, number>();
  const contractOutput = runContractLayer(
    {
      contracts: adapters.contracts,
      workspaceId: publisher.workspaceId,
      entries: prepared.entries,
      nodeSets: [tsOutcome.output.nodes],
      edgeSets: [tsOutcome.output.edges],
    },
    { warnings, diagnostics, pathlessByLanguage },
  );

  const contentHashByPath = new Map<string, string>(
    prepared.entries.map((entry) => [entry.relativePath, entry.contentHash]),
  );
  const createdAt = publisher.clock();
  const buildAttempt = publisher.openBuildOrRecover(
    prepared.entries,
    prevMeta.analyzerFingerprint,
    createdAt,
    prepared.entries.length,
    prepared.tsEntries.length,
    0,
    warnings,
    diagnostics,
  );
  if (buildAttempt.kind === "reused") {
    return buildAttempt.result;
  }
  const { opened, activeLease } = buildAttempt;
  try {
    let finalState: PublishableState =
      tsOutcome.output.state === "ready" && diagnostics.length === 0
        ? "ready"
        : "partial";
    try {
      publisher.syncInventoryRecordsForBuild(opened.buildId, prepared.entries);
      const nodeByKey = new Map<string, GraphNode>();
      const layer = ModuleLayerCollector.forRun(input.moduleLayer);
      publisher.withTransaction(() => {
        addAdapterGraph(
          publisher.repository,
          publisher.workspaceId,
          opened.buildId,
          opened.workspaceNode,
          tsOutcome.output,
          contentHashByPath,
          nodeByKey,
          layer,
        );
        if (contractOutput !== undefined) {
          addAdapterGraph(
            publisher.repository,
            publisher.workspaceId,
            opened.buildId,
            opened.workspaceNode,
            contractOutput,
            contentHashByPath,
            nodeByKey,
            layer,
          );
        }
      });
      // Derived Package/Module layer (CD1): LAST (after the adapter graph and the contract layer),
      // rebuilt from the full merged graph on every run.
      if (finishModuleLayer(publisher, opened, layer, prepared.entries, warnings)) {
        finalState = "partial";
      }
      const currentLangPaths = new Set(
        prepared.tsEntries.map((entry) => entry.relativePath),
      );
      publisher.persistFileFactsForBuild(
        currentLangPaths,
        [tsOutcome.updatedFacts],
        diagnostics,
        pathlessByLanguage,
      );
    } catch (error) {
      publisher.failBuild(opened.buildId, error);
    }
    return publisher.finalizePublish(
      opened.buildId,
      finalState,
      prepared.entries.length,
      prepared.tsEntries.length,
      0,
      warnings,
      diagnostics,
      {
        reanalyzedFiles: tsOutcome.reanalyzedFiles,
        cachedFiles: prepared.tsEntries.length - tsOutcome.reanalyzedFiles,
        earlyCutoffApplied: tsOutcome.earlyCutoffApplied,
      },
    );
  } finally {
    activeLease?.release();
  }
}
