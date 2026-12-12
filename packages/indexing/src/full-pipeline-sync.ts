import type {
  GraphNode,
  SnapshotEdgeInput,
  SnapshotNodeInput,
} from "@causoryn/domain";
import type { PublishableState } from "@causoryn/domain/ports";

import {
  l0LanguageAnalyzerId,
  l0LanguageAnalyzerVersion,
  type AdapterDispatchContext,
} from "./adapter-dispatch.js";
import type { BuildPublisher } from "./build-publisher.js";
import { runContractLayer } from "./contract-layer.js";
import { NO_ANALYZABLE_SOURCES_WARNING, publishEmptyLanguageRun } from "./empty-language-run.js";
import { partitionAdapterOutputByFile } from "./file-facts.js";
import { addAdapterGraph, appendAll } from "./graph-assembly.js";
import {
  isFileFactStore,
  type IndexDiagnostic,
  type IndexRunResult,
  type PreparedRun,
} from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";
import { countLanguageEntries } from "./inventory-planner.js";
import { buildSyncRunFingerprint } from "./run-fingerprint.js";
import { ModuleLayerCollector, type ModuleLayerSettings } from "./module-layer.js";
import { finishModuleLayer } from "./module-layer-assembly.js";

export interface PipelineRuntime {
  readonly dispatch: AdapterDispatchContext;
  readonly publisher: BuildPublisher;
  /** Whether the derived layer is built and its bounds (internal override, see `IndexServiceOptions`). */
  readonly moduleLayer: ModuleLayerSettings;
}

/**
 * SENKRON pipeline (runIndex/runIncrementalIndex gövdesi). C# derin
 * analizi YOKTUR: worker async koşar, senkron imza onu bekleyemez ve bu
 * yol worker'ı hiç başlatmaz — C# L0 File node'ları envanterden türetilir
 * (adapter L0/L1 fallback node şemasıyla birebir: kind File, language
 * csharp, attributes.sourceHash) ve durum partial'a zorlanır.
 *
 * python/go/rust ve java/kotlin/php dosyaları için aynı köprü sözleşmesi geçerlidir —
 * sidecar worker'lar async koşar; senkron yol onları SPAWN ETMEZ, L0
 * envanter düzeyinde temsil eder ve bunu explicit warning + partial
 * fingerprint etiketiyle (pystate/gostate/ruststate/javastate/kotlinstate/phpstate=sync-run-degraded)
 * raporlar.
 *
 * Girdi aynıysa çıktı graph JSON'ı birebir aynıdır (TŞ §8 invariant vi);
 * mod bilgisi graph meta'sına girmez.
 */
export function runSyncFullPipeline(
  runtime: PipelineRuntime,
  prepared: PreparedRun,
): IndexRunResult {
  const { dispatch, publisher } = runtime;
  const {
    canonicalRoot,
    entries,
    tsEntries,
    tsConfigEntries,
    csEntries,
    pyEntries,
    goEntries,
    rsEntries,
    javaEntries,
    kotlinEntries,
    phpEntries,
  } = prepared;
  const warnings: string[] = [...prepared.inventoryWarnings];
  const diagnostics: IndexDiagnostic[] = [];
  /** Diagnostics without a file (the contract layer's truncation), charged to their producer. */
  const pathlessByLanguage = new Map<string, number>();
  const contentHashByPath = new Map<string, string>(
    entries.map((entry) => [entry.relativePath, entry.contentHash]),
  );

  const createdAt = publisher.clock();
  const fingerprint = buildSyncRunFingerprint(dispatch, prepared);
  const buildAttempt = publisher.openBuildOrRecover(
    entries,
    fingerprint,
    createdAt,
    entries.length,
    tsEntries.length,
    csEntries.length,
    warnings,
    diagnostics,
  );
  if (buildAttempt.kind === "reused") {
    return buildAttempt.result;
  }
  const { opened, activeLease } = buildAttempt;

  try {
    let finalState: PublishableState = "partial";
    let emptyLanguageRun = false;
    try {
      // Erken çıkış: analiz edilebilir dil kaynağı yok (orijinal davranış,
      // genelleştirilmiş uyarı; tek Workspace node'uyla partial publish).
      if (
        tsEntries.length === 0 &&
        csEntries.length === 0 &&
        pyEntries.length === 0 &&
        goEntries.length === 0 &&
        rsEntries.length === 0 &&
        javaEntries.length === 0 &&
        kotlinEntries.length === 0 &&
        phpEntries.length === 0
      ) {
        publisher.syncInventoryRecordsForBuild(opened.buildId, entries);
        warnings.push(NO_ANALYZABLE_SOURCES_WARNING);
        // Index-time contract discovery (WP7b): a spec-only workspace still gets its contracts.
        const emptyContractOutput = runContractLayer(
          {
            contracts: dispatch.adapters.contracts,
            workspaceId: dispatch.workspaceId,
            entries,
            nodeSets: [],
            edgeSets: [],
          },
          { warnings, diagnostics, pathlessByLanguage },
        );
        publishEmptyLanguageRun({
          publisher,
          opened,
          entries,
          contentHashByPath,
          contractOutput: emptyContractOutput,
          warnings,
        });
        emptyLanguageRun = true;
      } else {
        const nodeByKey = new Map<string, GraphNode>();
        const layer = ModuleLayerCollector.forRun(runtime.moduleLayer);
        let tsState: "ready" | "partial" = "ready";
        let syncTsNodes: readonly SnapshotNodeInput[] = [];
        let syncTsEdges: readonly SnapshotEdgeInput[] = [];
        /** Node lists of every language adapter of this run (attach points of the contract anchors). */
        const symbolNodeSets: Array<readonly SnapshotNodeInput[]> = [];
        /** Edge lists of the same adapters (the `ROUTES_TO` registrations of the contract layer). */
        const symbolEdgeSets: Array<readonly SnapshotEdgeInput[]> = [];
        if (tsEntries.length > 0) {
          const adapterResult = dispatch.adapters.typescript.analyzeProgram({
            workspaceId: dispatch.workspaceId,
            rootDir: canonicalRoot,
            sources: tsEntries.map((entry) => ({
              relativePath: entry.relativePath,
              content: entry.content,
            })),
            configFiles: tsConfigEntries.map((entry) => ({
              relativePath: entry.relativePath,
              content: entry.content,
            })),
          });
          tsState = adapterResult.state;
          syncTsNodes = adapterResult.nodes;
          syncTsEdges = adapterResult.edges;
          symbolNodeSets.push(adapterResult.nodes);
          symbolEdgeSets.push(adapterResult.edges);
          for (const diagnostic of adapterResult.diagnostics) {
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
          publisher.withTransaction(() => {
            addAdapterGraph(
              publisher.repository,
              publisher.workspaceId,
              opened.buildId,
              opened.workspaceNode,
              {
                analyzerId: dispatch.adapters.typescript.analyzerId,
                analyzerVersion: dispatch.adapters.typescript.version,
                state: tsState,
                nodes: adapterResult.nodes,
                edges: adapterResult.edges,
                evidence: [],
              },
              contentHashByPath,
              nodeByKey,
              layer,
            );
          });
        }

        let csState: "ready" | "partial" = "ready";
        if (csEntries.length > 0) {
          warnings.push(
            `synchronous run cannot perform deep C# symbol analysis (the Roslyn worker runs asynchronously): ${String(csEntries.length)} files listed at L0 inventory level; use runIndexAsync or a refresh job for full analysis`,
          );
          const l0Nodes: SnapshotNodeInput[] = csEntries.map((entry) => ({
            kind: "File",
            qualifiedName: entry.relativePath,
            language: "csharp",
            relativePath: entry.relativePath,
            attributes: { sourceHash: entry.contentHash },
          }));
          csState = "partial";
          symbolNodeSets.push(l0Nodes);
          addAdapterGraph(
            publisher.repository,
            publisher.workspaceId,
            opened.buildId,
            opened.workspaceNode,
            {
              analyzerId: dispatch.adapters.csharp.analyzerId,
              analyzerVersion: dispatch.adapters.csharp.version,
              state: csState,
              nodes: l0Nodes,
              edges: [],
              evidence: [],
            },
            contentHashByPath,
            nodeByKey,
            layer,
          );
        }

        const syncL0Languages: ReadonlyArray<{
          readonly label: string;
          readonly language: string;
          readonly workerName: string;
          readonly entries: InventoryEntry[];
        }> = [
          { label: "Python", language: "python", workerName: "python worker", entries: pyEntries },
          { label: "Go", language: "go", workerName: "go worker", entries: goEntries },
          { label: "Rust", language: "rust", workerName: "Rust worker", entries: rsEntries },
          { label: "Java", language: "java", workerName: "Java worker", entries: javaEntries },
          { label: "Kotlin", language: "kotlin", workerName: "Kotlin worker", entries: kotlinEntries },
          { label: "PHP", language: "php", workerName: "PHP worker", entries: phpEntries },
        ];
        let syncHasL0Language = csEntries.length > 0;
        for (const l0 of syncL0Languages) {
          if (l0.entries.length === 0) continue;
          warnings.push(
            `synchronous run cannot perform deep ${l0.label} symbol analysis (the ${l0.workerName} runs asynchronously): ${String(l0.entries.length)} files listed at L0 inventory level; use runIndexAsync or a refresh job for full analysis`,
          );
          const l0Nodes: SnapshotNodeInput[] = l0.entries.map((entry) => ({
            kind: "File",
            qualifiedName: entry.relativePath,
            language: l0.language,
            relativePath: entry.relativePath,
            attributes: { sourceHash: entry.contentHash },
          }));
          syncHasL0Language = true;
          symbolNodeSets.push(l0Nodes);
          addAdapterGraph(
            publisher.repository,
            publisher.workspaceId,
            opened.buildId,
            opened.workspaceNode,
            {
              analyzerId: l0LanguageAnalyzerId(l0.language, dispatch.adapters),
              analyzerVersion: l0LanguageAnalyzerVersion(l0.language, dispatch.adapters),
              state: "partial",
              nodes: l0Nodes,
              edges: [],
              evidence: [],
            },
            contentHashByPath,
            nodeByKey,
            layer,
          );
        }

        // Index-time contract discovery (WP7b), after every adapter graph is in the build.
        const contractOutput = runContractLayer(
          {
            contracts: dispatch.adapters.contracts,
            workspaceId: dispatch.workspaceId,
            entries,
            nodeSets: symbolNodeSets,
            edgeSets: symbolEdgeSets,
          },
          { warnings, diagnostics, pathlessByLanguage },
        );
        if (contractOutput !== undefined) {
          publisher.withTransaction(() => {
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
          });
        }

        // Derived Package/Module layer (CD1): LAST, after every adapter graph and the contract
        // layer are in the build (it derives from the final graph), before the inventory sync.
        const layerTruncated = finishModuleLayer(publisher, opened, layer, entries, warnings);

        // Envanter mutabakatı ADAPTER KOŞUMLARINDAN SONRA (async yolun B10 sözleşmesiyle aynı sıralama).
        publisher.syncInventoryRecordsForBuild(opened.buildId, entries);

        if (!syncHasL0Language && tsEntries.length > 0 && isFileFactStore(publisher.repository)) {
          const tsFacts = partitionAdapterOutputByFile({
            workspaceId: publisher.workspaceId,
            analyzerFingerprint: fingerprint,
            language: "typescript",
            updatedAt: createdAt,
            targetEntries: tsEntries,
            nodes: syncTsNodes,
            edges: syncTsEdges,
            evidence: [],
          });
          publisher.persistFileFactsForBuild(
            new Set(tsEntries.map((e) => e.relativePath)),
            [tsFacts],
            diagnostics,
            pathlessByLanguage,
          );
        }

        finalState =
          tsState === "ready" &&
          csState === "ready" &&
          !syncHasL0Language &&
          !layerTruncated &&
          diagnostics.length === 0
            ? "ready"
            : "partial";
      }
    } catch (error) {
      publisher.failBuild(opened.buildId, error);
    }

    const totalLangFiles = countLanguageEntries(prepared);
    if (emptyLanguageRun) {
      return publisher.finalizePublish(
        opened.buildId,
        "partial",
        entries.length,
        0,
        0,
        warnings,
        diagnostics,
        { reanalyzedFiles: 0, cachedFiles: 0, earlyCutoffApplied: false },
      );
    }
    return publisher.finalizePublish(
      opened.buildId,
      finalState,
      entries.length,
      tsEntries.length,
      csEntries.length,
      warnings,
      diagnostics,
      {
        reanalyzedFiles: totalLangFiles,
        cachedFiles: 0,
        earlyCutoffApplied: false,
      },
    );
  } finally {
    activeLease?.release();
  }
}
