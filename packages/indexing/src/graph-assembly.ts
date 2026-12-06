import {
  canonicalJson,
  createEdge,
  evidenceId,
  isContractNodeKind,
  isDerivedLayerNode,
  isNameResolvableNode,
  nodeId,
  type Evidence,
  type GraphEdge,
  type GraphNode,
  type NodeKind,
  type NodeRef,
  type SnapshotGraph,
  type SourceSpan,
} from "@causoryn/domain";
import type {
  AdapterDiagnostic,
  GraphRepository,
  SymbolIndexEntry,
} from "@causoryn/domain/ports";

import { IndexingError } from "./errors.js";
import {
  INDEXING_VERSION,
  isSymbolSearchStore,
  type AdapterOutput,
  type IndexDiagnostic,
} from "./index-service-types.js";
import type { ModuleLayerCollector } from "./module-layer.js";

/** Domain NodeRef kimlik anahtarı (snapshot.ts ile aynı formül). */
export function nodeRefKey(ref: NodeRef): string {
  return canonicalJson([ref.kind, ref.qualifiedName, ref.relativePath ?? null]);
}

/** Adapter node girdisini graph kongresine uygun GraphNode'a çevirir. */
export function toGraphNode(
  workspaceId: string,
  input: {
    readonly kind: NodeKind;
    readonly qualifiedName: string;
    readonly relativePath?: string;
    readonly language?: string;
    readonly location?: SourceSpan;
    readonly attributes?: Readonly<Record<string, unknown>>;
  },
  contentHashByPath: ReadonlyMap<string, string>,
): GraphNode {
  const relativePath = input.relativePath;
  const inventoryHash =
    relativePath === undefined ? undefined : contentHashByPath.get(relativePath);
  // Adapter-declared span (e.g. a symbol's declaration lines) is kept only when
  // it describes the same file content as the inventory; otherwise the node
  // falls back to the 1:1 file anchor.
  const declared =
    input.location !== undefined &&
    input.location.relativePath === relativePath &&
    input.location.sourceHash === inventoryHash
      ? input.location
      : undefined;
  const location: SourceSpan | undefined =
    relativePath === undefined
      ? undefined
      : {
          relativePath,
          startLine: declared?.startLine ?? 1,
          endLine: declared?.endLine ?? 1,
          // Envanter karması: node'un geldiği dosyanın bütünlük kanıtı.
          // Envanter dışı bir path bu aşamada sözleşme ihlalidir.
          sourceHash: inventoryHash ?? "",
        };
  if (location !== undefined && location.sourceHash.length === 0) {
    throw new IndexingError(
      "indexing/internal",
      `adapter node points to a file that is not in the inventory: ${relativePath ?? "?"}`,
    );
  }
  return {
    id: nodeId({
      workspaceId,
      kind: input.kind,
      qualifiedName: input.qualifiedName,
      ...(relativePath === undefined ? {} : { relativePath }),
    }),
    kind: input.kind,
    qualifiedName: input.qualifiedName,
    ...(input.language === undefined ? {} : { language: input.language }),
    ...(location === undefined ? {} : { location }),
    attributes: {
      ...(input.attributes ?? {}),
      // Provenance kongresi: sembol node'unun geldiği dosya (arama/ambiguity
      // adaylarında relativePath raporlamak için).
      ...(relativePath === undefined ? {} : { relativePath }),
    },
  };
}

export function toEvidence(
  workspaceId: string,
  input: {
    readonly kind: string;
    readonly span?: SourceSpan;
    readonly analyzerId: string;
    readonly analyzerVersion: string;
    readonly rationale: string;
  },
): Evidence {
  const id = evidenceId({
    workspaceId,
    kind: input.kind,
    ...(input.span === undefined ? {} : { span: input.span }),
    analyzerId: input.analyzerId,
    analyzerVersion: input.analyzerVersion,
    rationale: input.rationale,
  });
  return {
    id,
    kind: input.kind,
    ...(input.span === undefined ? {} : { span: input.span }),
    analyzerId: input.analyzerId,
    analyzerVersion: input.analyzerVersion,
    rationale: input.rationale,
  };
}

/** Adapter tanısını uygulama düzeyi kayda çevirir (alanlar birebir). */
export function toDiagnostic(diagnostic: AdapterDiagnostic): IndexDiagnostic {
  return {
    relativePath: diagnostic.relativePath,
    code: diagnostic.code,
    message: diagnostic.message,
    line: diagnostic.line,
  };
}

/**
 * Appends `items` one by one. A spread push (`target.push(...items)`) passes
 * every item as a call argument and throws a RangeError beyond V8's argument
 * limit (some 120k-150k on the main thread); worker warnings are bounded only
 * by bytes, so one response can carry hundreds of thousands (F47).
 */
export function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

/**
 * Adapter çıktısını build'e katıyor: node'lar (dil crossed duplicate
 * kimlik reddedilir) → kenarlar (uçlar node haritasından çözülür —
 * dangling yok) → üst düzey kanıtlar → Workspace→File CONTAINS kenarları
 * (envanter kanıtlı; her iki dilin File node'ları için).
 */
export function addAdapterGraph(
  repository: GraphRepository,
  workspaceId: string,
  buildId: string,
  workspaceNode: GraphNode,
  output: AdapterOutput,
  contentHashByPath: ReadonlyMap<string, string>,
  nodeByKey: Map<string, GraphNode>,
  layer: ModuleLayerCollector,
): void {
  // 1) Node'lar: iki dil TEK kimlik haritasında (cross-boundary sözleşmesi —
  //    nodeId language içermez). relativePath taşımayan dış/sanal düğümler
  //    (örn. UnknownExternal "Request", ExternalDependency, Endpoint) polyglot
  //    repolarda birden fazla adapter tarafından meşru biçimde paylaşılır ve
  //    kanonik düğüm yeniden kullanılır; dosya-bağlı çakışma hâlâ açık hatadır.
  for (const nodeInput of output.nodes) {
    const key = nodeRefKey(nodeInput);
    // A Package/Module with no source file is the derived layer's own shape (it is hidden from
    // every consumer but the structure views, and collides with the layer's node of the same
    // directory). The indexer builds those; an adapter that emitted one broke its contract.
    if (isDerivedLayerNode({ kind: nodeInput.kind, location: nodeInput.relativePath })) {
      throw new IndexingError(
        "indexing/internal",
        `adapter produced a node of a derived layer kind without a source file: ${key}`,
      );
    }
    if (nodeByKey.has(key)) {
      if (nodeInput.relativePath === undefined) {
        continue;
      }
      throw new IndexingError(
        "indexing/internal",
        `two adapters produced the same node id: ${key}`,
      );
    }
    const node = toGraphNode(workspaceId, nodeInput, contentHashByPath);
    nodeByKey.set(key, node);
    repository.addNode(buildId, node);
    layer.observeNode(node);
  }

  // 2) Kenarlar: uçlar node haritasından çözülür (dangling yok).
  for (const edgeInput of output.edges) {
    const from = nodeByKey.get(nodeRefKey(edgeInput.from));
    const to = nodeByKey.get(nodeRefKey(edgeInput.to));
    if (from === undefined || to === undefined) {
      const missing = from === undefined ? edgeInput.from : edgeInput.to;
      throw new IndexingError(
        "indexing/internal",
        `adapter edge points to an unknown node: ${nodeRefKey(missing)}`,
      );
    }
    const evidenceIds: string[] = [];
    for (const evidenceInput of edgeInput.evidence ?? []) {
      const evidence = toEvidence(workspaceId, evidenceInput);
      repository.addEvidence(buildId, evidence);
      evidenceIds.push(evidence.id);
    }
    const edge: GraphEdge = createEdge({
      workspaceId,
      kind: edgeInput.kind,
      from: from.id,
      to: to.id,
      resolution: edgeInput.resolution,
      evidenceIds,
      ...(edgeInput.ambiguity === undefined
        ? {}
        : {
            ambiguity: {
              candidates: [...edgeInput.ambiguity.candidates],
              reason: edgeInput.ambiguity.reason,
            },
          }),
    });
    repository.addEdge(buildId, edge);
    layer.observeEdge(edge, from, to);
  }

  // 3) Üst düzey kanıtlar (roslyn worker PROTOCOL.md v1; repository
  //    aynı kimliği sessiz dedup eder).
  for (const evidenceInput of output.evidence) {
    repository.addEvidence(buildId, toEvidence(workspaceId, evidenceInput));
  }

  // 4) CONTAINS: Workspace → her File node (envanter kanıtlı).
  for (const nodeInput of output.nodes) {
    if (nodeInput.kind !== "File" || nodeInput.relativePath === undefined) continue;
    const fileNode = nodeByKey.get(nodeRefKey(nodeInput));
    const sourceHash = contentHashByPath.get(nodeInput.relativePath);
    if (fileNode === undefined || sourceHash === undefined) {
      throw new IndexingError(
        "indexing/internal",
        `File node does not match the inventory: ${nodeInput.relativePath}`,
      );
    }
    const inventoryEvidence = toEvidence(workspaceId, {
      kind: "inventory",
      span: {
        relativePath: nodeInput.relativePath,
        startLine: 1,
        endLine: 1,
        sourceHash,
      },
      analyzerId: "causoryn-indexing",
      analyzerVersion: INDEXING_VERSION,
      rationale: "file inventory: source file allowed by WorkspaceAccessPolicy",
    });
    repository.addEvidence(buildId, inventoryEvidence);
    layer.observeInventoryEvidence(fileNode.id, inventoryEvidence.id);
    repository.addEdge(
      buildId,
      createEdge({
        workspaceId,
        kind: "CONTAINS",
        from: workspaceNode.id,
        to: fileNode.id,
        resolution: "verified",
        evidenceIds: [inventoryEvidence.id],
      }),
    );
  }
}

/**
 * Depo SymbolSearchStore destekliyorsa yayımlanan snapshot'ın hem sembol
 * hem `File` düğümlerini (`Workspace`, `UnknownExternal`, `Package`/`Module` katmanı ve sözleşme
 * düğümleri hariç — sözleşmeler WP7b'de graf üzerinden tür ile okunur, sembol aramasına girmez)
 * `relativePath` bilgisiyle birlikte `symbol_fts` tablosuna yazar (LocAgent FTS5).
 */
export function indexPublishedSymbols(
  repository: GraphRepository,
  snapshot: SnapshotGraph,
): void {
  if (!isSymbolSearchStore(repository)) return;
  const symbolEntries: SymbolIndexEntry[] = [];
  for (const node of snapshot.nodes) {
    // Package and Module are directories of the derived structure layer, not symbols: they have
    // no file or span, and a name such as "." or "src" would answer symbol searches with noise.
    // Contract nodes are read from the graph by kind (WP7b) and never answer a symbol search.
    if (
      node.kind === "Workspace" ||
      node.kind === "UnknownExternal" ||
      isContractNodeKind(node.kind) ||
      !isNameResolvableNode(node)
    ) {
      continue;
    }
    symbolEntries.push({
      symbol: node.qualifiedName,
      nodeId: node.id,
      ...(node.location?.relativePath === undefined
        ? {}
        : { relativePath: node.location.relativePath }),
    });
  }
  if (symbolEntries.length > 0) {
    if (typeof repository.replaceSymbolIndex === "function") {
      repository.replaceSymbolIndex(snapshot.meta.id, symbolEntries);
    } else {
      repository.indexSymbols(snapshot.meta.id, symbolEntries);
    }
  }
}
