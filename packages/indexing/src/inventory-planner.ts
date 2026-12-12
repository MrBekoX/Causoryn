import path from "node:path";

import type { SnapshotGraph } from "@causoryn/domain";
import { isContractSpecPath, type GraphRepository } from "@causoryn/domain/ports";

import { IndexingError } from "./errors.js";
import type { InventoryEntry } from "./inventory.js";
import type {
  IndexRunResult,
  InventorySource,
  PreparedRun,
  PublishedSnapshotMeta,
} from "./index-service-types.js";
import { isPackageManifestPath } from "./package-manifests.js";

const TS_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);
const CS_EXTENSIONS = new Set([".cs"]);
/** M2: sidecar worker dil uzantıları (python/go/rust). */
const PY_EXTENSIONS = new Set([".py"]);
const GO_EXTENSIONS = new Set([".go"]);
const RS_EXTENSIONS = new Set([".rs"]);
/** Tree-sitter worker languages (java/kotlin/php); matching is case-insensitive. */
const JAVA_EXTENSIONS = new Set([".java"]);
const KOTLIN_EXTENSIONS = new Set([".kt", ".kts"]);
const PHP_EXTENSIONS = new Set([".php"]);
/** A Gradle Kotlin build script is a manifest, not Kotlin source. */
const GRADLE_KOTLIN_SCRIPT_SUFFIX = ".gradle.kts";

const TS_JS_CONFIG_FILE_PATTERN = /^(?:ts|js)config(?:\..+|-.*)?\.json$/i;

export function isTsConfigFile(relativePath: string): boolean {
  return TS_JS_CONFIG_FILE_PATTERN.test(path.posix.basename(relativePath));
}

export function isGoModFile(relativePath: string): boolean {
  return path.posix.basename(relativePath) === "go.mod";
}

export function isWorkspacePackageJsonFile(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  if (path.posix.basename(normalized) !== "package.json") return false;
  return !normalized.split("/").includes("node_modules");
}

/** Whether the TypeScript adapter analyzes the path (a TypeScript or JavaScript source). */
export function isTypeScriptSourcePath(relativePath: string): boolean {
  return TS_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/** Whether the C# adapter analyzes the path. */
export function isCSharpSourcePath(relativePath: string): boolean {
  return CS_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/** Whether the Python adapter analyzes the path. */
export function isPythonSourcePath(relativePath: string): boolean {
  return PY_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/** Whether the Go adapter analyzes the path. */
export function isGoSourcePath(relativePath: string): boolean {
  return GO_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/** Whether the Java adapter analyzes the path. */
export function isJavaSourcePath(relativePath: string): boolean {
  return JAVA_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/** Whether the Kotlin adapter analyzes the path (`.kt`, and `.kts` except `*.gradle.kts` build scripts). */
export function isKotlinSourcePath(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  return KOTLIN_EXTENSIONS.has(path.extname(lower)) && !lower.endsWith(GRADLE_KOTLIN_SCRIPT_SUFFIX);
}

/** Whether the PHP adapter analyzes the path (`.phtml`, `.inc` and `.php3`-`.php7` are not analyzed). */
export function isPhpSourcePath(relativePath: string): boolean {
  return PHP_EXTENSIONS.has(path.extname(relativePath).toLowerCase());
}

/**
 * Uzantının dil pipeline kapsamında olup olmadığı (senkron + async ortak). Verilen `relativePath`
 * (opsiyonel) `*.gradle.kts` build script'lerini Kotlin kaynağından ayırır; yalnızca uzantı
 * verilirse `.kts` Kotlin sayılır.
 */
export function isLanguageSource(extension: string, relativePath?: string): boolean {
  if (extension === ".kts" && relativePath !== undefined) return isKotlinSourcePath(relativePath);
  return (
    TS_EXTENSIONS.has(extension) ||
    CS_EXTENSIONS.has(extension) ||
    PY_EXTENSIONS.has(extension) ||
    GO_EXTENSIONS.has(extension) ||
    RS_EXTENSIONS.has(extension) ||
    JAVA_EXTENSIONS.has(extension) ||
    KOTLIN_EXTENSIONS.has(extension) ||
    PHP_EXTENSIONS.has(extension)
  );
}

/**
 * Değişim analizinde yeniden indeksleme tetikleyen dosya mı (dil kaynağı, TS/JS config, go.mod,
 * workspace package.json, any package manifest (the derived Package layer reads them) or a
 * contract spec extension — WP7b: adding, editing or deleting a spec file changes the contract
 * nodes of the snapshot; the content sniff can only be decided by path, so the extension is
 * enough, lock files are excluded).
 */
export function isIndexRelevantFile(relativePath: string): boolean {
  return (
    isLanguageSource(path.extname(relativePath).toLowerCase(), relativePath) ||
    isTsConfigFile(relativePath) ||
    isGoModFile(relativePath) ||
    isWorkspacePackageJsonFile(relativePath) ||
    isPackageManifestPath(relativePath) ||
    isContractSpecPath(relativePath)
  );
}

export function countLanguageEntries(prepared: PreparedRun): number {
  return (
    prepared.tsEntries.length +
    prepared.csEntries.length +
    prepared.pyEntries.length +
    prepared.goEntries.length +
    prepared.rsEntries.length +
    prepared.javaEntries.length +
    prepared.kotlinEntries.length +
    prepared.phpEntries.length
  );
}

export function partitionPreparedRun(
  canonicalRoot: string,
  entries: InventoryEntry[],
  inventoryWarnings: readonly string[] = [],
): PreparedRun {
  const tsEntries = entries.filter((entry) =>
    TS_EXTENSIONS.has(path.extname(entry.relativePath).toLowerCase()),
  );
  const tsConfigEntries = entries.filter((entry) =>
    isTsConfigFile(entry.relativePath),
  );
  const packageJsonEntries = entries.filter((entry) =>
    isWorkspacePackageJsonFile(entry.relativePath),
  );
  const csEntries = entries.filter((entry) =>
    CS_EXTENSIONS.has(path.extname(entry.relativePath).toLowerCase()),
  );
  const pyEntries = entries.filter((entry) =>
    PY_EXTENSIONS.has(path.extname(entry.relativePath).toLowerCase()),
  );
  const goEntries = entries.filter((entry) =>
    GO_EXTENSIONS.has(path.extname(entry.relativePath).toLowerCase()),
  );
  const goModEntries = entries.filter((entry) => isGoModFile(entry.relativePath));
  const rsEntries = entries.filter((entry) =>
    RS_EXTENSIONS.has(path.extname(entry.relativePath).toLowerCase()),
  );
  const javaEntries = entries.filter((entry) => isJavaSourcePath(entry.relativePath));
  const kotlinEntries = entries.filter((entry) => isKotlinSourcePath(entry.relativePath));
  const phpEntries = entries.filter((entry) => isPhpSourcePath(entry.relativePath));
  return {
    canonicalRoot,
    entries,
    tsEntries,
    tsConfigEntries,
    packageJsonEntries,
    csEntries,
    pyEntries,
    goEntries,
    goModEntries,
    rsEntries,
    javaEntries,
    kotlinEntries,
    phpEntries,
    inventoryWarnings,
  };
}

/**
 * Injected inventory under the on-disk inventory's guarantees: sorted by
 * relative path, no duplicate paths, at most `maxFiles` entries.
 */
export async function collectInjectedInventory(
  source: InventorySource,
  canonicalRoot: string,
  maxFiles: number,
): Promise<InventoryEntry[]> {
  const supplied = await source(canonicalRoot, maxFiles);
  if (supplied.length > maxFiles) {
    throw new IndexingError(
      "indexing/limit-exceeded",
      `file count exceeded the index.maxFiles limit (${String(maxFiles)})`,
    );
  }
  const entries = [...supplied].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index]?.relativePath === entries[index - 1]?.relativePath) {
      throw new IndexingError(
        "indexing/internal",
        `the injected inventory lists a path more than once: ${String(entries[index]?.relativePath)}`,
      );
    }
  }
  return entries;
}

/**
 * Karma tabanlı değişim analizi (senkron + async ortak karar girdisi):
 * önceki files tablosu karmalarıyla güncel envanter karşılaştırılır.
 * Dil kümeleri (TS, C#, python/go/rust ve java/kotlin/php) birlikte değerlendirilir
 * (hepsi graph'a katkı verir); dil-dışı dosyalar kararı etkilemez (bkz.
 * buildNoOpResult).
 */
export function analyzeInventoryChanges(
  repository: GraphRepository,
  workspaceId: string,
  entries: readonly InventoryEntry[],
): boolean {
  const previousHashes = new Map(
    repository
      .listFiles(workspaceId)
      .map((record) => [record.relativePath, record.contentHash]),
  );
  const relevantEntries = entries.filter((entry) =>
    isIndexRelevantFile(entry.relativePath),
  );
  const relevantPaths = new Set(
    relevantEntries.map((entry) => entry.relativePath),
  );
  const changedSources = relevantEntries.filter(
    (entry) => previousHashes.get(entry.relativePath) !== entry.contentHash,
  );
  const deletedSources = [...previousHashes.keys()].filter(
    (relativePath) =>
      isIndexRelevantFile(relativePath) &&
      !relevantPaths.has(relativePath),
  );
  return changedSources.length > 0 || deletedSources.length > 0;
}

export function hasConfigFileChanged(
  repository: GraphRepository,
  workspaceId: string,
  prepared: PreparedRun,
): boolean {
  const previousFiles = repository.listFiles(workspaceId);
  const prevConfigHashes = new Map<string, string>();
  for (const file of previousFiles) {
    if (
      isTsConfigFile(file.relativePath) ||
      isGoModFile(file.relativePath) ||
      isWorkspacePackageJsonFile(file.relativePath)
    ) {
      prevConfigHashes.set(file.relativePath, file.contentHash);
    }
  }
  const currentConfigs = [
    ...prepared.tsConfigEntries,
    ...prepared.goModEntries,
    ...prepared.packageJsonEntries,
  ];
  if (currentConfigs.length !== prevConfigHashes.size) return true;
  for (const cfg of currentConfigs) {
    if (prevConfigHashes.get(cfg.relativePath) !== cfg.contentHash) {
      return true;
    }
  }
  return false;
}

export function readLatestPublishedMeta(
  repository: GraphRepository,
  workspaceId: string,
): PublishedSnapshotMeta | undefined {
  if (typeof repository.getLatestSnapshotMeta === "function") {
    const meta = repository.getLatestSnapshotMeta(workspaceId);
    if (meta === undefined) return undefined;
    return {
      snapshotId: meta.snapshotId,
      configHash: meta.configHash,
      analyzerFingerprint: meta.analyzerFingerprint,
      state: meta.state,
    };
  }
  const latest = repository.getLatestPublished(workspaceId);
  if (latest === undefined) return undefined;
  const state = latest.snapshot.meta.state;
  if (state !== "ready" && state !== "partial") return undefined;
  return {
    snapshotId: latest.snapshot.meta.id,
    configHash: latest.snapshot.meta.configHash,
    analyzerFingerprint: latest.snapshot.meta.analyzerFingerprint,
    state,
  };
}

export function matchesPublishedSnapshotInputs(
  repository: GraphRepository,
  workspaceId: string,
  configHash: string,
  entries: readonly InventoryEntry[],
  analyzerFingerprint: string,
  snapshot: SnapshotGraph,
): boolean {
  if (snapshot.meta.configHash !== configHash) return false;
  if (snapshot.meta.analyzerFingerprint !== analyzerFingerprint) return false;

  const repoFiles = repository.listFiles(workspaceId);
  if (repoFiles.length !== entries.length) return false;
  const repoHashByPath = new Map(
    repoFiles.map((record) => [record.relativePath, record.contentHash]),
  );
  const entryHashByPath = new Map<string, string>();
  let languageEntryCount = 0;
  for (const entry of entries) {
    if (repoHashByPath.get(entry.relativePath) !== entry.contentHash) {
      return false;
    }
    entryHashByPath.set(entry.relativePath, entry.contentHash);
    if (isLanguageSource(path.extname(entry.relativePath).toLowerCase(), entry.relativePath)) {
      languageEntryCount += 1;
    }
  }

  let snapshotFileNodeCount = 0;
  for (const node of snapshot.nodes) {
    if (node.kind !== "File") continue;
    snapshotFileNodeCount += 1;
    if (
      node.location === undefined ||
      entryHashByPath.get(node.location.relativePath) !== node.location.sourceHash
    ) {
      return false;
    }
  }
  return snapshotFileNodeCount === languageEntryCount;
}

/**
 * Envanter kayıtlarını files tablosuna yansıtır (TŞ §9 files tablosu =
 * güncel envanter karşılığı); silme mutabakatı güvenlik bulgusu 3.
 */
export function syncInventoryRecords(
  repository: GraphRepository,
  workspaceId: string,
  clock: () => string,
  withTransaction: <T>(fn: () => T) => T,
  entries: readonly InventoryEntry[],
): void {
  const contentHashByPath = new Map<string, string>(
    entries.map((entry) => [entry.relativePath, entry.contentHash]),
  );
  // upsert'lerden ÖNCE okunur (mutabakat temeli).
  const previousFilePaths = new Set(
    repository
      .listFiles(workspaceId)
      .map((record) => record.relativePath),
  );
  const updatedAt = clock();
  withTransaction(() => {
    for (const entry of entries) {
      repository.upsertFile({
        workspaceId,
        relativePath: entry.relativePath,
        contentHash: entry.contentHash,
        sizeBytes: entry.sizeBytes,
        updatedAt,
      });
    }
    for (const previousPath of previousFilePaths) {
      if (!contentHashByPath.has(previousPath)) {
        repository.deleteFile(workspaceId, previousPath);
      }
    }
  });
}

/**
 * No-op koşumu (senkron + async ortak): graph korunur, files tablosu
 * tazelenir, published=false. Güvenlik bulgusu 3 mutabakatı burada da
 * uygulanır: envanterde karşılığı olmayan kayıtlar düşürülür.
 */
export function buildNoOpResult(
  repository: GraphRepository,
  workspaceId: string,
  clock: () => string,
  withTransaction: <T>(fn: () => T) => T,
  entries: readonly InventoryEntry[],
  tsFileCount: number,
  csFileCount: number,
  latest: NonNullable<ReturnType<GraphRepository["getLatestPublished"]>>,
  changeSet: readonly string[],
  cachedLanguageFileCount = tsFileCount + csFileCount,
  extraWarnings: readonly string[] = [],
): IndexRunResult {
  // Güvenlik bulgusu 3: mutabakat upsert'lerden ÖNCE okunur.
  const previousFilePaths = new Set(
    repository
      .listFiles(workspaceId)
      .map((record) => record.relativePath),
  );
  const currentPaths = new Set(entries.map((entry) => entry.relativePath));
  const updatedAt = clock();
  withTransaction(() => {
    for (const entry of entries) {
      repository.upsertFile({
        workspaceId,
        relativePath: entry.relativePath,
        contentHash: entry.contentHash,
        sizeBytes: entry.sizeBytes,
        updatedAt,
      });
    }
    for (const previousPath of previousFilePaths) {
      if (!currentPaths.has(previousPath)) {
        repository.deleteFile(workspaceId, previousPath);
      }
    }
  });
  return {
    snapshotId: latest.snapshot.meta.id,
    snapshot: latest.snapshot,
    stale: latest.stale,
    fileCount: entries.length,
    tsFileCount,
    csFileCount,
    // Bu dala girmenin ön koşulu meta.state ready|partial'dır; derin
    // özellik zinciri TS daraltmasını taşımadığı için açık daraltma.
    state: latest.snapshot.meta.state === "ready" ? "ready" : "partial",
    warnings: [
      ...extraWarnings,
      "incremental no-op: no index-relevant change; the current snapshot was kept and the files table was refreshed",
      `change set: ${changeSet.length === 0 ? "(empty)" : changeSet.join(", ")}`,
    ],
    diagnostics: [],
    published: false,
    outcome: "unchanged",
    reanalyzedFiles: 0,
    cachedFiles: cachedLanguageFileCount,
    earlyCutoffApplied: false,
  };
}
