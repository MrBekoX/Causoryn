import ts from "typescript";

import {
  sha256Hex,
  utf8Encode,
  type SnapshotEdgeInput,
  type SnapshotNodeInput,
} from "@causoryn/domain";

import {
  TS_ADAPTER_ANALYZER_ID,
  TS_ADAPTER_VERSION,
  type FrameworkEdgesResult,
  type TypeScriptAdapterCapabilities,
  type TypeScriptAdapterDiagnostic,
  type TypeScriptAdapterInput,
  type TypeScriptAdapterResult,
  type TypeScriptIncrementalState,
} from "./types.js";
import {
  edgeRecordToInput,
  type AnalysisRun,
  type EdgeRecord,
  type FrameworkCollection,
  type GraphAssembler,
  type SourceEntry,
} from "./analyzer-graph.js";
import { canonicalPath, UNSUPPORTED_CONSTRUCTS } from "./analyzer-primitives.js";
import { configureSyntaxDepthScreen } from "./syntax-depth-screen.js";
import type {
  PackageModuleScope,
  ScopedTsConfig,
  WorkspacePackageManifest,
} from "./tsconfig-loader.js";

function computeIncrementalOptionsSignature(
  rootPosix: string,
  compilerOptions: ts.CompilerOptions,
  configs: readonly ScopedTsConfig[],
  workspacePackages: ReadonlyMap<string, WorkspacePackageManifest>,
  moduleScopes: readonly PackageModuleScope[],
): string {
  const normalizedConfigs = configs.map((cfg) => ({
    dirPrefix: cfg.dirPrefix,
    configRelativePath: cfg.configRelativePath,
    baseUrl: cfg.baseUrl ?? null,
    pathsBasePath: cfg.pathsBasePath ?? null,
    paths: cfg.paths === undefined ? null : [...cfg.paths.entries()],
    jsx: cfg.jsx ?? null,
    moduleResolution: cfg.moduleResolution ?? null,
    module: cfg.module ?? null,
    target: cfg.target ?? null,
    experimentalDecorators: cfg.experimentalDecorators ?? null,
    verbatimModuleSyntax: cfg.verbatimModuleSyntax ?? null,
  }));
  const normalizedPackages = [...workspacePackages.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, pkg]) => ({
      name,
      dirPrefix: pkg.dirPrefix,
      manifestRelativePath: pkg.manifestRelativePath,
      exports: pkg.exports ?? null,
      main: pkg.main ?? null,
      module: pkg.module ?? null,
      types: pkg.types ?? null,
      typings: pkg.typings ?? null,
    }));
  const signaturePayload = {
    rootPosix,
    options: {
      strict: compilerOptions.strict ?? null,
      allowJs: compilerOptions.allowJs ?? null,
      checkJs: compilerOptions.checkJs ?? null,
      jsx: compilerOptions.jsx ?? null,
      target: compilerOptions.target ?? null,
      module: compilerOptions.module ?? null,
      moduleResolution: compilerOptions.moduleResolution ?? null,
      experimentalDecorators: compilerOptions.experimentalDecorators ?? null,
      verbatimModuleSyntax: compilerOptions.verbatimModuleSyntax ?? null,
      baseUrl: compilerOptions.baseUrl ?? null,
    },
    configs: normalizedConfigs,
    workspacePackages: normalizedPackages,
    moduleScopes: moduleScopes.map((scope) => [
      scope.manifestRelativePath,
      scope.moduleType ?? null,
      scope.imports ?? null,
    ]),
  };
  return sha256Hex(utf8Encode(JSON.stringify(signaturePayload)));
}

function isCompilerOptionsCompatibleForReuse(
  prev: ts.CompilerOptions,
  next: ts.CompilerOptions,
): boolean {
  return (
    prev.target === next.target &&
    prev.jsx === next.jsx &&
    prev.module === next.module &&
    prev.moduleResolution === next.moduleResolution &&
    prev.strict === next.strict &&
    prev.allowJs === next.allowJs &&
    prev.checkJs === next.checkJs &&
    prev.experimentalDecorators === next.experimentalDecorators &&
    prev.verbatimModuleSyntax === next.verbatimModuleSyntax
  );
}

function configureIncrementalSourceFileReuse(
  host: ts.CompilerHost,
  oldProgram: ts.Program,
  entries: ReadonlyMap<string, SourceEntry>,
  previousSourceHashes: ReadonlyMap<string, string> | undefined,
  resolvedLibDir: string | undefined,
): void {
  const baseGetSourceFile = host.getSourceFile.bind(host);
  const oldSourceFilesByKey = new Map<string, ts.SourceFile>();
  for (const sf of oldProgram.getSourceFiles()) {
    oldSourceFilesByKey.set(canonicalPath(sf.fileName), sf);
  }
  const libDirKeyWithSlash =
    resolvedLibDir === undefined
      ? undefined
      : (() => {
          const k = canonicalPath(resolvedLibDir);
          return k.endsWith("/") ? k : `${k}/`;
        })();

  const tryReuseOldSourceFile = (
    fileName: string,
    shouldCreateNewSourceFile?: boolean,
    languageVersionOrOptions?: ts.ScriptTarget | ts.CreateSourceFileOptions,
  ): ts.SourceFile | undefined => {
    if (shouldCreateNewSourceFile) return undefined;
    const key = canonicalPath(fileName);
    const oldSf = oldSourceFilesByKey.get(key);
    if (oldSf === undefined) return undefined;
    // A package.json "type" change flips ESM/CommonJS without touching the
    // file text; never reuse a SourceFile parsed under the other format.
    if (
      typeof languageVersionOrOptions === "object" &&
      languageVersionOrOptions.impliedNodeFormat !== oldSf.impliedNodeFormat
    ) {
      return undefined;
    }

    const entry = entries.get(key);
    if (entry !== undefined) {
      if (previousSourceHashes !== undefined) {
        return previousSourceHashes.get(key) === entry.sourceHash ? oldSf : undefined;
      }
      return oldSf.text === entry.content ? oldSf : undefined;
    }

    if (libDirKeyWithSlash !== undefined && key.startsWith(libDirKeyWithSlash)) {
      return oldSf;
    }
    return undefined;
  };

  host.getSourceFile = (
    fileName,
    languageVersionOrOptions,
    onError,
    shouldCreateNewSourceFile,
  ) =>
    tryReuseOldSourceFile(fileName, shouldCreateNewSourceFile, languageVersionOrOptions) ??
    baseGetSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );

  if (host.getSourceFileByPath !== undefined) {
    const baseGetSourceFileByPath = host.getSourceFileByPath.bind(host);
    host.getSourceFileByPath = (
      fileName,
      pathArg,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    ) =>
      tryReuseOldSourceFile(fileName, shouldCreateNewSourceFile, languageVersionOrOptions) ??
      baseGetSourceFileByPath(
        fileName,
        pathArg,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
  }
}

export function createProgramWithIncrementalReuse(params: {
  readonly input: TypeScriptAdapterInput;
  readonly rootPosix: string;
  readonly compilerOptions: ts.CompilerOptions;
  readonly loadedConfigs: readonly ScopedTsConfig[];
  readonly workspacePackages: ReadonlyMap<string, WorkspacePackageManifest>;
  readonly moduleScopes: readonly PackageModuleScope[];
  readonly host: ts.CompilerHost;
  readonly entries: ReadonlyMap<string, SourceEntry>;
  readonly sortedEntries: readonly SourceEntry[];
  readonly resolvedLibDir: string | undefined;
}): {
  readonly program: ts.Program;
  readonly optionsSignature: string;
  /** Canonical keys of the files the syntax nesting screen replaced by empty modules. */
  readonly depthLimitedKeys: ReadonlySet<string>;
} {
  const {
    input,
    rootPosix,
    compilerOptions,
    loadedConfigs,
    workspacePackages,
    moduleScopes,
    host,
    entries,
    sortedEntries,
    resolvedLibDir,
  } = params;
  const optionsSignature = computeIncrementalOptionsSignature(
    rootPosix,
    compilerOptions,
    loadedConfigs,
    workspacePackages,
    moduleScopes,
  );
  let oldProgram: ts.Program | undefined;
  let previousSourceHashes: ReadonlyMap<string, string> | undefined;
  if (
    input.incrementalState !== undefined &&
    input.incrementalState.optionsSignature === optionsSignature
  ) {
    oldProgram = input.incrementalState.program;
    previousSourceHashes = input.incrementalState.sourceHashes;
  } else if (
    input.previousProgram !== undefined &&
    isCompilerOptionsCompatibleForReuse(
      input.previousProgram.getCompilerOptions(),
      compilerOptions,
    )
  ) {
    oldProgram = input.previousProgram;
  }
  if (oldProgram !== undefined) {
    configureIncrementalSourceFileReuse(
      host,
      oldProgram,
      entries,
      previousSourceHashes,
      resolvedLibDir,
    );
    // Reuse the old ASTs but never its module resolutions: they are replayed
    // from this run's memo, and the alias probe budget must be spent in program
    // order exactly as on a full run (an old resolution of an unchanged file
    // may have been made before or after the budget ran out).
    host.hasInvalidatedResolutions = () => true;
  }
  // Outermost wrapper: it also sees SourceFiles the reuse wrapper hands back.
  const depthLimitedKeys = new Set<string>();
  configureSyntaxDepthScreen(host, resolvedLibDir, (fileName) => depthLimitedKeys.add(canonicalPath(fileName)));
  const rootNames = sortedEntries.map((entry) => entry.absolutePath);
  const program = ts.createProgram({
    rootNames,
    options: compilerOptions,
    host,
    ...(oldProgram === undefined ? {} : { oldProgram }),
  });
  return { program, optionsSignature, depthLimitedKeys };
}

export function attachNonEnumerableIncrementalState<T extends object>(
  target: T,
  state: TypeScriptIncrementalState,
): T {
  Object.defineProperty(target, "nextIncrementalState", {
    value: state,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return target;
}

export function buildAnalysisRunWithIncrementalState(params: {
  readonly diagnostics: TypeScriptAdapterDiagnostic[];
  readonly capabilities: TypeScriptAdapterCapabilities;
  readonly coverageRatio: number;
  readonly assembler: GraphAssembler;
  readonly nodeInputs: SnapshotNodeInput[];
  readonly edgeInputs: SnapshotEdgeInput[];
  readonly framework: FrameworkCollection;
  readonly frameworkNodes: SnapshotNodeInput[];
  readonly byEdgeKey: (a: EdgeRecord, b: EdgeRecord) => number;
  readonly program: ts.Program;
  readonly sortedEntries: readonly SourceEntry[];
  readonly optionsSignature: string;
}): AnalysisRun {
  const {
    diagnostics,
    capabilities,
    coverageRatio,
    assembler,
    nodeInputs,
    edgeInputs,
    framework: frameworkCollection,
    frameworkNodes,
    byEdgeKey,
    program,
    sortedEntries,
    optionsSignature,
  } = params;

  const sourceHashes = new Map<string, string>();
  for (const entry of sortedEntries) {
    sourceHashes.set(entry.absoluteKey, entry.sourceHash);
  }
  const nextIncrementalState: TypeScriptIncrementalState = {
    program,
    sourceHashes,
    optionsSignature,
  };

  const result: TypeScriptAdapterResult = attachNonEnumerableIncrementalState(
    {
      analyzerId: TS_ADAPTER_ANALYZER_ID,
      analyzerVersion: TS_ADAPTER_VERSION,
      state: diagnostics.length > 0 ? "partial" : "ready",
      capabilities,
      coverageRatio,
      unsupportedConstructs: UNSUPPORTED_CONSTRUCTS,
      warnings: assembler.warnings,
      diagnostics,
      nodes: nodeInputs,
      edges: edgeInputs,
    },
    nextIncrementalState,
  );

  const framework: FrameworkEdgesResult = {
    detections: [...frameworkCollection.detections].sort((a, b) =>
      a.framework < b.framework ? -1 : 1,
    ),
    nodes: frameworkNodes,
    edges: [...frameworkCollection.edges].sort(byEdgeKey).map(edgeRecordToInput),
    diagnostics: [...frameworkCollection.diagnostics].sort((a, b) => {
      if (a.relativePath !== b.relativePath) {
        return a.relativePath < b.relativePath ? -1 : 1;
      }
      if (a.code !== b.code) return a.code < b.code ? -1 : 1;
      return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
    }),
  };

  return {
    result,
    framework,
    nextIncrementalState,
  };
}

/**
 * Controlled outcome when the type checker cannot be created (binding threw):
 * every source stays indexed at file level only (its File node, already added,
 * plus a diagnostic); no symbol, edge or framework fact is claimed, and the
 * program is never reused by the next incremental run.
 */
export function buildFileLevelOnlyRun(params: {
  readonly assembler: GraphAssembler;
  readonly diagnostics: readonly TypeScriptAdapterDiagnostic[];
  readonly capabilities: TypeScriptAdapterCapabilities;
  readonly program: ts.Program;
  readonly sortedEntries: readonly SourceEntry[];
  readonly optionsSignature: string;
  readonly failure: string;
  readonly aliasWarnings: readonly string[];
}): AnalysisRun {
  const { assembler, capabilities, program, sortedEntries, optionsSignature, failure } = params;
  for (const warning of params.aliasWarnings) assembler.addWarning(warning);
  const diagnostics = [...params.diagnostics];
  for (const entry of sortedEntries) {
    diagnostics.push({
      relativePath: entry.relativePath,
      code: "ADAPTER_INTERNAL",
      message: `the TypeScript type checker could not be created (${failure}); the file is indexed at file level only`,
      line: 0,
    });
  }
  const nodeInputs = [...assembler.nodes.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((record) => record.node);
  return buildAnalysisRunWithIncrementalState({
    diagnostics,
    capabilities,
    coverageRatio: 0,
    assembler,
    nodeInputs,
    edgeInputs: [],
    framework: { detections: [], nodeKeys: new Set<string>(), edges: [], diagnostics: [] },
    frameworkNodes: [],
    // No edges are produced, so the edge order is never consulted.
    byEdgeKey: () => 0,
    program,
    sortedEntries,
    optionsSignature: `${optionsSignature}:type-checker-unavailable`,
  });
}
