import type {
  GraphNode,
  SnapshotEdgeInput,
  SnapshotNodeInput,
} from "@causoryn/domain";
import type {
  CSharpAdapterPortResult,
  GoAdapterPortResult,
  PublishableState,
  PythonAdapterPortResult,
  RustAdapterPortResult,
  TreeSitterAdapterPortResult,
} from "@causoryn/domain/ports";

import {
  buildFullRunFileFactMaps,
  collectSidecarDiagnostics,
  runCSharpAdapter,
  runGoAdapter,
  runJavaAdapter,
  runKotlinAdapter,
  runPhpAdapter,
  runPythonAdapter,
  runRustAdapter,
} from "./adapter-dispatch.js";
import { packageManifestInputs } from "./build-inputs.js";
import { buildAsyncRunFingerprint } from "./run-fingerprint.js";
import { runContractLayer } from "./contract-layer.js";
import { NO_ANALYZABLE_SOURCES_WARNING, publishEmptyLanguageRun } from "./empty-language-run.js";
import { countPathlessDiagnostic } from "./file-facts.js";
import type { PipelineRuntime } from "./full-pipeline-sync.js";
import { addAdapterGraph, appendAll } from "./graph-assembly.js";
import { ModuleLayerCollector } from "./module-layer.js";
import { finishModuleLayer } from "./module-layer-assembly.js";
import {
  isFileFactStore,
  type ActiveBuildLeaseHandle,
  type IndexDiagnostic,
  type IndexRunOptions,
  type IndexRunResult,
  type PreparedRun,
} from "./index-service-types.js";
import { yieldToEventLoop } from "./inventory.js";
import { countLanguageEntries } from "./inventory-planner.js";

/**
 * TAM pipeline (runIndexAsync/runIncrementalIndexAsync gövdesi; B9+M2).
 * .cs dosyaları analyzeCSharpWorkspace'e; .py/.go/.rs dosyaları ilgili
 * analyzeXWorkspace'e, .java/.kt/.php dosyaları tree-sitter worker adapter'larına yönlendirilir;
 * sekiz dilin çıktısı TEK build'e
 * katılır (dangling yok — cross-boundary sözleşmesi). Bir worker
 * kullanılamazsa ilgili adapter L0/L1'e düşer (motor çökmez; diğer
 * dillerin analizi yaşar); partial + explicit warning ile yayımlanır.
 */
export async function runAsyncFullPipeline(
  runtime: PipelineRuntime,
  prepared: PreparedRun,
  options: IndexRunOptions = {},
  claimedLease?: ActiveBuildLeaseHandle | null,
): Promise<IndexRunResult> {
  const { dispatch, publisher } = runtime;
  const {
    canonicalRoot,
    entries,
    tsEntries,
    tsConfigEntries,
    csEntries,
    pyEntries,
    goEntries,
    goModEntries,
    rsEntries,
    javaEntries,
    kotlinEntries,
    phpEntries,
  } = prepared;
  const warnings: string[] = [...prepared.inventoryWarnings];
  const diagnostics: IndexDiagnostic[] = [];
  /** Diagnostics without a file, per language of the adapter that reported them. */
  const pathlessByLanguage = new Map<string, number>();
  const contentHashByPath = new Map<string, string>(
    entries.map((entry) => [entry.relativePath, entry.contentHash]),
  );
  const totalLangFiles = countLanguageEntries(prepared);
  let completedLangFiles = 0;

  if (totalLangFiles > 0) {
    options.onProgress?.({
      phase: "analyzing",
      completed: 0,
      total: totalLangFiles,
      message: `Analyzing ${String(totalLangFiles)} source files`,
    });
  }

  // Sıralama sözleşmesi (denetim bulgusu): adapter koşumları files
  // upsert'lerinden ÖNCE yapılır.
  let tsState: "ready" | "partial" = "ready";
  let tsNodes: readonly SnapshotNodeInput[] = [];
  let tsEdges: readonly SnapshotEdgeInput[] = [];
  if (tsEntries.length > 0) {
    await yieldToEventLoop();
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
      ...(dispatch.buildInputs === undefined
        ? {}
        : { packageFiles: packageManifestInputs(dispatch.buildInputs) }),
    });
    tsState = adapterResult.state;
    tsNodes = adapterResult.nodes;
    tsEdges = adapterResult.edges;
    for (const diagnostic of adapterResult.diagnostics) {
      const converted: IndexDiagnostic = {
        relativePath: diagnostic.relativePath,
        code: diagnostic.code,
        message: diagnostic.message,
        line: diagnostic.line,
      };
      diagnostics.push(converted);
      countPathlessDiagnostic(pathlessByLanguage, "typescript", converted);
      warnings.push(
        `diagnostic: ${converted.relativePath}:${String(converted.line)} ${converted.code} ${converted.message}`,
      );
    }
    appendAll(warnings, adapterResult.warnings);
    completedLangFiles += tsEntries.length;
    options.onProgress?.({
      phase: "analyzing",
      completed: completedLangFiles,
      total: totalLangFiles,
      message: `Analyzed ${String(tsEntries.length)} TypeScript/JavaScript files`,
    });
    await yieldToEventLoop();
  }

  let csharpResult: CSharpAdapterPortResult | undefined;
  if (csEntries.length > 0) {
    publisher.throwIfCancelled("analyzing csharp");
    csharpResult = await runCSharpAdapter(dispatch, canonicalRoot, csEntries);
    collectSidecarDiagnostics("csharp", csharpResult, warnings, diagnostics, pathlessByLanguage);
  }

  // python/go/rust/java/kotlin/php adapter koşumları (sıra sabittir).
  let pythonResult: PythonAdapterPortResult | undefined;
  if (pyEntries.length > 0) {
    publisher.throwIfCancelled("analyzing python");
    pythonResult = await runPythonAdapter(dispatch, canonicalRoot, pyEntries);
    collectSidecarDiagnostics("python", pythonResult, warnings, diagnostics, pathlessByLanguage);
  }
  let goResult: GoAdapterPortResult | undefined;
  if (goEntries.length > 0) {
    publisher.throwIfCancelled("analyzing go");
    goResult = await runGoAdapter(dispatch, canonicalRoot, goEntries, goModEntries);
    collectSidecarDiagnostics("go", goResult, warnings, diagnostics, pathlessByLanguage);
  }
  let rustResult: RustAdapterPortResult | undefined;
  if (rsEntries.length > 0) {
    publisher.throwIfCancelled("analyzing rust");
    rustResult = await runRustAdapter(dispatch, canonicalRoot, rsEntries);
    collectSidecarDiagnostics("rust", rustResult, warnings, diagnostics, pathlessByLanguage);
  }
  let javaResult: TreeSitterAdapterPortResult | undefined;
  if (javaEntries.length > 0) {
    publisher.throwIfCancelled("analyzing java");
    javaResult = await runJavaAdapter(dispatch, canonicalRoot, javaEntries);
    collectSidecarDiagnostics("java", javaResult, warnings, diagnostics, pathlessByLanguage);
  }
  let kotlinResult: TreeSitterAdapterPortResult | undefined;
  if (kotlinEntries.length > 0) {
    publisher.throwIfCancelled("analyzing kotlin");
    kotlinResult = await runKotlinAdapter(dispatch, canonicalRoot, kotlinEntries);
    collectSidecarDiagnostics("kotlin", kotlinResult, warnings, diagnostics, pathlessByLanguage);
  }
  let phpResult: TreeSitterAdapterPortResult | undefined;
  if (phpEntries.length > 0) {
    publisher.throwIfCancelled("analyzing php");
    phpResult = await runPhpAdapter(dispatch, canonicalRoot, phpEntries);
    collectSidecarDiagnostics("php", phpResult, warnings, diagnostics, pathlessByLanguage);
  }

  // Index-time contract discovery (WP7b): spec files + the nodes of every language adapter.
  const contractOutput = runContractLayer(
    {
      contracts: dispatch.adapters.contracts,
      workspaceId: dispatch.workspaceId,
      entries,
      nodeSets: [
        tsNodes,
        csharpResult?.nodes ?? [],
        pythonResult?.nodes ?? [],
        goResult?.nodes ?? [],
        rustResult?.nodes ?? [],
        javaResult?.nodes ?? [],
        kotlinResult?.nodes ?? [],
        phpResult?.nodes ?? [],
      ],
      edgeSets: [
        tsEdges,
        csharpResult?.edges ?? [],
        pythonResult?.edges ?? [],
        goResult?.edges ?? [],
        rustResult?.edges ?? [],
        javaResult?.edges ?? [],
        kotlinResult?.edges ?? [],
        phpResult?.edges ?? [],
      ],
    },
    { warnings, diagnostics, pathlessByLanguage },
  );

  const createdAt = publisher.clock();
  const fingerprint = buildAsyncRunFingerprint(dispatch, prepared, {
    csharpResult,
    pythonResult,
    goResult,
    rustResult,
    javaResult,
    kotlinResult,
    phpResult,
  });

  await yieldToEventLoop();
  const buildAttempt = publisher.openBuildOrRecover(
    entries,
    fingerprint,
    createdAt,
    entries.length,
    tsEntries.length,
    csEntries.length,
    warnings,
    diagnostics,
    claimedLease,
  );
  if (buildAttempt.kind === "reused") {
    return buildAttempt.result;
  }
  const { opened, activeLease } = buildAttempt;

  options.onProgress?.({
    phase: "building",
    completed: totalLangFiles,
    total: totalLangFiles,
    message: "Building snapshot graph",
  });

  try {
    let finalState: PublishableState = "ready";
    let emptyLanguageRun = false;
    try {
      publisher.syncInventoryRecordsForBuild(opened.buildId, entries);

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
        warnings.push(NO_ANALYZABLE_SOURCES_WARNING);
        publishEmptyLanguageRun({ publisher, opened, entries, contentHashByPath, contractOutput, warnings });
        emptyLanguageRun = true;
      } else {
        const nodeByKey = new Map<string, GraphNode>();
        const layer = ModuleLayerCollector.forRun(runtime.moduleLayer);
        let state: PublishableState = "ready";

        publisher.withTransaction(() => {
          if (tsEntries.length > 0) {
            addAdapterGraph(
              publisher.repository,
              publisher.workspaceId,
              opened.buildId,
              opened.workspaceNode,
              {
                analyzerId: dispatch.adapters.typescript.analyzerId,
                analyzerVersion: dispatch.adapters.typescript.version,
                state: tsState,
                nodes: tsNodes,
                edges: tsEdges,
                evidence: [],
              },
              contentHashByPath,
              nodeByKey,
              layer,
            );
          }
          for (const result of [
            csharpResult,
            pythonResult,
            goResult,
            rustResult,
            javaResult,
            kotlinResult,
            phpResult,
          ]) {
            if (result === undefined) continue;
            addAdapterGraph(
              publisher.repository,
              publisher.workspaceId,
              opened.buildId,
              opened.workspaceNode,
              {
                analyzerId: result.analyzerId,
                analyzerVersion: result.analyzerVersion,
                state: result.state,
                nodes: result.nodes,
                edges: result.edges,
                evidence: result.evidence,
              },
              contentHashByPath,
              nodeByKey,
              layer,
            );
            if (result.state !== "ready") state = "partial";
          }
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
        // Derived Package/Module layer (CD1): LAST, after every adapter graph and the contract
        // layer are in the build (it derives from the final graph).
        if (finishModuleLayer(publisher, opened, layer, entries, warnings)) state = "partial";
        if (tsState !== "ready") state = "partial";
        if (diagnostics.length > 0) state = "partial";
        finalState = state;

        if (isFileFactStore(publisher.repository)) {
          const factMaps = buildFullRunFileFactMaps({
            workspaceId: publisher.workspaceId,
            fingerprint,
            createdAt,
            prepared,
            tsNodes,
            tsEdges,
            csharpResult,
            pythonResult,
            goResult,
            rustResult,
            javaResult,
            kotlinResult,
            phpResult,
          });
          const currentLangPaths = new Set<string>([
            ...tsEntries.map((e) => e.relativePath),
            ...csEntries.map((e) => e.relativePath),
            ...pyEntries.map((e) => e.relativePath),
            ...goEntries.map((e) => e.relativePath),
            ...rsEntries.map((e) => e.relativePath),
            ...javaEntries.map((e) => e.relativePath),
            ...kotlinEntries.map((e) => e.relativePath),
            ...phpEntries.map((e) => e.relativePath),
          ]);
          publisher.persistFileFactsForBuild(
            currentLangPaths,
            factMaps,
            diagnostics,
            pathlessByLanguage,
          );
        }
      }
    } catch (error) {
      publisher.failBuild(opened.buildId, error);
    }

    options.onProgress?.({
      phase: "publishing",
      completed: totalLangFiles,
      total: totalLangFiles,
      message: "Publishing snapshot",
    });
    if (emptyLanguageRun) {
      const emptyResult = publisher.finalizePublish(
        opened.buildId,
        "partial",
        entries.length,
        0,
        0,
        warnings,
        diagnostics,
        { reanalyzedFiles: 0, cachedFiles: 0, earlyCutoffApplied: false },
      );
      options.onProgress?.({
        phase: "done",
        completed: 0,
        total: 0,
        message: `Published partial snapshot ${emptyResult.snapshotId}`,
      });
      return emptyResult;
    }
    const result = publisher.finalizePublish(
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
