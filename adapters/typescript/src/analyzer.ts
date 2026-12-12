import ts from "typescript";

import {
  DomainError,
  sha256Hex,
  utf8Encode,
  type SnapshotEdgeInput,
} from "@causoryn/domain";

import {
  TS_ADAPTER_FRAMEWORK_LINKERS,
  type FrameworkEdgesResult,
  type TypeScriptAdapterCapabilities,
  type TypeScriptAdapterDiagnostic,
  type TypeScriptAdapterInput,
  type TypeScriptAdapterResult,
  type TypeScriptAnalysisRun,
  type TypeScriptIncrementalAnalysisRun,
  type TsAdapterSourceFile,
} from "./types.js";
import {
  buildProgramCompilerOptions,
  createVirtualAliasResolutionState,
  loadWorkspacePackages,
  loadWorkspaceTsConfigs,
  resolveScopedModuleName,
} from "./tsconfig-loader.js";
import {
  edgeRecordKey,
  edgeRecordToInput,
  GraphAssembler,
  internalDiagnostic,
  type AnalysisContext,
  type AnalysisRun,
  type EdgeRecord,
  type NodeRecord,
  type SourceEntry,
} from "./analyzer-graph.js";
import {
  canonicalPath,
  joinRootAndRelative,
  languageForPath,
  normalizePosixPath,
  normalizeRelativePath,
  normalizeRootPosix,
  sanitizeWorkspacePaths,
} from "./analyzer-primitives.js";
import {
  configureConfinedCompilerHost,
  loadModuleFormatScopes,
} from "./confined-compiler-host.js";
import { extractCallsAndRoutes } from "./extract-calls-routes.js";
import { extractDeclarations } from "./extract-declarations.js";
import { extractHeritageClauses } from "./extract-heritage.js";
import { extractImports } from "./extract-imports.js";
import { createProjectJsonReader } from "./test-collection.js";
import {
  collectExpressRoutes,
  collectNextAppRouterRoutes,
  detectExpressFramework,
  detectNextAppRouterFramework,
} from "./framework-linkers.js";
import {
  attachNonEnumerableIncrementalState,
  buildAnalysisRunWithIncrementalState,
  buildFileLevelOnlyRun,
  createProgramWithIncrementalReuse,
} from "./incremental-program.js";
import {
  createTypeCheckerWithinBoundary,
  memoizeModuleResolver,
  reportSyntaxDepthLimits,
} from "./syntax-depth-screen.js";
import {
  createCompilerHostWithDefaultLib,
  resolveTypeScriptLibDir,
} from "./ts-lib-dir.js";

/**
 * TypeScript Language Adapter çekirdeği (TŞ v2.1 §6, §7, §7.1, §25/4;
 * sprint-1 görev 4).
 *
 * Çıkarım disiplini:
 * - CONTAINS  : File → üst düzey sembol; Class/Interface → üye Method.
 * - IMPORTS   : import/export-from beyanları; TypeChecker çözerse verified,
 *               relative aday eşleşme heuristic, kalanı açık UnknownExternal
 *               node üzerinde unresolved (uydurulmuş kenar yok).
 * - CALLS     : çağrı/new ifadeleri TypeChecker ile hedef sembole
 *               çözümlenir (verified); sembol analiz setinin DIŞINDAYSA
 *               açık UnknownExternal node (checker dayanaklı verified);
 *               hiç çözümlenemezse UnknownExternal + unresolved.
 * - ROUTES_TO : `<x>.<verb>("/path", handler)` çağrı kalıbı → Endpoint
 *               node + Endpoint → handler kenarı (route-attribute kanıtı).
 *
 * Invariant'lar (TŞ §8): (i) verified kenar ≥1 kanıt; (ii) dangling edge
 * yok — dış kaynaklar açık node; (iv/vi) deterministik çıktı — girdi
 * sırasızlaştırılıp anahtara göre sıralanır, saat okunmaz.
 *
 * Hata izolasyonu: tek dosyadaki parse/semantic sorunları analizi
 * düşürmez; tanılar dosya başına toplanır, `state: "partial"` bildirilir.
 */

export { MAX_QUALIFIED_NAME_CHARS } from "./analyzer-primitives.js";
export {
  configureConfinedCompilerHost,
  type ConfinedCompilerHostOptions,
} from "./confined-compiler-host.js";
export {
  createTypeCheckerWithinBoundary,
  MAX_SYNTAX_NESTING_DEPTH,
  memoizeModuleResolver,
} from "./syntax-depth-screen.js";
export {
  resolveTypeScriptLibDir,
  type ResolveTypeScriptLibDirOptions,
} from "./ts-lib-dir.js";

function runAnalysis(input: TypeScriptAdapterInput): AnalysisRun {
  if (input.workspaceId.trim().length === 0) {
    throw new DomainError("adapter/empty-workspace-id", "workspaceId must not be empty");
  }
  const rootPosix = normalizeRootPosix(input.rootDir);
  // Mutlaklık: POSIX ("/...") veya Windows sürücü harfi ("D:/...").
  const isAbsolute = rootPosix.startsWith("/") || /^[a-zA-Z]:\//.test(rootPosix);
  if (!isAbsolute) {
    throw new DomainError(
      "adapter/invalid-root-dir",
      `rootDir must be an absolute directory: ${input.rootDir}`,
    );
  }

  // 1) Kaynakları normalize et, sırala, çakışmayı reddet (determinizm).
  const entries = new Map<string, SourceEntry>();
  const entryByRelativePath = new Map<string, SourceEntry>();
  for (const source of input.sources as readonly TsAdapterSourceFile[]) {
    const relativePath = normalizeRelativePath(source.relativePath);
    const absolutePath = normalizePosixPath(joinRootAndRelative(rootPosix, relativePath));
    const absoluteKey = canonicalPath(absolutePath);
    if (entries.has(absoluteKey) || entryByRelativePath.has(relativePath)) {
      throw new DomainError(
        "adapter/duplicate-source-path",
        `The same source path was given twice: ${source.relativePath}`,
      );
    }
    const entry: SourceEntry = {
      relativePath,
      absolutePath,
      absoluteKey,
      language: languageForPath(relativePath),
      content: source.content,
      sourceHash: sha256Hex(utf8Encode(source.content)),
    };
    entries.set(absoluteKey, entry);
    entryByRelativePath.set(relativePath, entry);
  }
  const sortedEntries = [...entryByRelativePath.values()].sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : 1,
  );

  // 1.5) Güvenli, salt-okunur tsconfig.json / jsconfig.json + monorepo package.json yüklemesi.
  const loadedConfigs = loadWorkspaceTsConfigs(
    rootPosix,
    input.configFiles,
    input.configFiles === undefined ? input.rootDir : undefined,
    sortedEntries.map((entry) => entry.relativePath),
  );
  const loadedPackages = loadWorkspacePackages(
    rootPosix,
    input.packageFiles,
    input.packageFiles === undefined ? input.rootDir : undefined,
    sortedEntries.map((entry) => entry.relativePath),
  );
  const moduleFormat = loadModuleFormatScopes(input, rootPosix, sortedEntries);
  const compilerOptions = buildProgramCompilerOptions(loadedConfigs.configs);
  const resolvedLibDir = resolveTypeScriptLibDir();
  const host = createCompilerHostWithDefaultLib(compilerOptions, resolvedLibDir);
  /* SEC-04: workspace files outside `entries` (the sources allowed by the
   * WorkspaceAccessPolicy) are never read from disk (.env.js, ../secret.js,
   * links, bundles, ...); node_modules declarations skipped by the confined
   * host are reported as warnings. */
  const hostWarnings: string[] = [];
  const resolutionHost = configureConfinedCompilerHost(
    host,
    entries,
    rootPosix,
    resolvedLibDir,
    moduleFormat.projections,
    { addWarning: (message) => hostWarnings.push(message) },
  );
  const virtualAliasState = createVirtualAliasResolutionState(); // alias work budget of this run
  const resolveOne = memoizeModuleResolver((moduleName, containingFile) => resolveScopedModuleName({
    moduleName,
    containingFile,
    rootPosix,
    ...(resolvedLibDir === undefined ? {} : { allowedLibDir: resolvedLibDir }),
    programOptions: compilerOptions,
    configs: loadedConfigs.configs,
    workspacePackages: loadedPackages.packages,
    moduleScopes: moduleFormat.scopes,
    resolutionHost,
    entries,
    virtualAliasState,
  }));
  const resolveModuleNamesHook: ts.CompilerHost["resolveModuleNames"] = (
    moduleNames,
    containingFile,
  ) => moduleNames.map((moduleName) => resolveOne(moduleName, containingFile));
  const resolveModuleNameLiteralsHook: ts.CompilerHost["resolveModuleNameLiterals"] = (
    moduleLiterals,
    containingFile,
  ) =>
    moduleLiterals.map((literal) => ({
      resolvedModule: resolveOne(literal.text, containingFile),
    }));
  host.resolveModuleNames = resolveModuleNamesHook;
  host.resolveModuleNameLiterals = resolveModuleNameLiteralsHook;

  // 3) Program + TypeChecker (TŞ §7: TypeScript Compiler API) + incremental oldProgram.
  const { program, optionsSignature, depthLimitedKeys } = createProgramWithIncrementalReuse({
    input, rootPosix, compilerOptions, loadedConfigs: loadedConfigs.configs, moduleScopes: moduleFormat.scopes,
    workspacePackages: loadedPackages.packages, host, entries, sortedEntries, resolvedLibDir,
  });
  const { checker, failure: checkerFailure } = createTypeCheckerWithinBoundary(program);
  for (const sourceFile of program.getSourceFiles()) {
    const hit = entries.get(canonicalPath(sourceFile.fileName));
    if (hit !== undefined) hit.sourceFile = sourceFile;
  }

  let realRootPosix: string | undefined;
  try {
    const real = ts.sys.realpath?.(rootPosix);
    if (typeof real === "string" && real.length > 0) realRootPosix = normalizeRootPosix(real);
  } catch {
    realRootPosix = undefined;
  }
  const sanitizeMessage = (text: string): string =>
    sanitizeWorkspacePaths(text, rootPosix, realRootPosix);

  const assembler = new GraphAssembler(input.workspaceId, sanitizeMessage);
  for (const warning of [...loadedConfigs.warnings, ...loadedPackages.warnings, ...moduleFormat.warnings, ...hostWarnings]) assembler.addWarning(warning);
  const diagnostics: TypeScriptAdapterDiagnostic[] = reportSyntaxDepthLimits(assembler, sortedEntries, depthLimitedKeys, rootPosix);

  // File node'ları (deterministik: sıralı girdi, dosya uzantısına göre dil).
  for (const entry of sortedEntries) {
    assembler.ensureNode({
      kind: "File",
      qualifiedName: entry.relativePath,
      relativePath: entry.relativePath,
      language: entry.language,
      attributes: { sourceHash: entry.sourceHash },
    });
  }

  const capabilities: TypeScriptAdapterCapabilities = {
    astParse: true,
    symbolResolution: true,
    containsEdges: true,
    importEdges: true,
    callEdges: true,
    routeDetection: "http-verb-call-pattern",
    frameworkLinkers: TS_ADAPTER_FRAMEWORK_LINKERS,
  };

  if (checker === undefined) return buildFileLevelOnlyRun({ assembler, diagnostics, capabilities, program, sortedEntries, optionsSignature, failure: sanitizeMessage(checkerFailure ?? "unknown error"), aliasWarnings: virtualAliasState.warnings });
  const context: AnalysisContext = {
    workspaceId: input.workspaceId,
    compilerOptions,
    resolutionHost,
    resolveModule: resolveOne,
    checker,
    entries,
    entryByRelativePath,
    assembler,
    registry: new Map<ts.Symbol, NodeRecord>(),
    declarationNodes: new Map<ts.ClassLikeDeclaration | ts.InterfaceDeclaration, NodeRecord>(),
    testCallbacks: new Map<ts.Node, readonly NodeRecord[]>(),
    testBlockCalls: new Set<ts.CallExpression>(),
    lazy: {},
    readProjectJson: createProjectJsonReader(input.packageFiles, input.rootDir),
    framework: {
      detections: [],
      nodeKeys: new Set<string>(),
      edges: [],
      diagnostics: [],
    },
  };

  /* Geçiş fazları: her faz dosya başına try/catch ile izole edilir — tek
   * dosyanın sorunu motoru düşürmez, tanı olarak toplanır (TŞ §5.1). */
  const collectDiagnostics = (entry: SourceEntry): void => {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) {
      diagnostics.push({
        relativePath: entry.relativePath,
        code: "ADAPTER_INTERNAL",
        message: "The TypeScript program produced no SourceFile for this source",
        line: 0,
      });
      return;
    }
    // Untyped JS dosyalarında (checkJs: false) sahte TS tip-denetimi
    // gürültüsü üretilmez; bozuk JS sözdizimi syntactic tanılarla dürüstçe yakalanır.
    const all =
      entry.language === "javascript"
        ? [...program.getSyntacticDiagnostics(sourceFile)]
        : [
            ...program.getSyntacticDiagnostics(sourceFile),
            ...program.getSemanticDiagnostics(sourceFile),
          ];
    for (const diag of all) {
      diagnostics.push({
        relativePath: entry.relativePath,
        code: `TS${diag.code}`,
        message: sanitizeMessage(ts.flattenDiagnosticMessageText(diag.messageText, "\n")),
        line:
          diag.file !== undefined && diag.start !== undefined
            ? diag.file.getLineAndCharacterOfPosition(diag.start).line + 1
            : 0,
      });
    }
  };

  const runPhase = (
    entry: SourceEntry,
    phase: (sourceFile: ts.SourceFile) => void,
  ): void => {
    const sourceFile = entry.sourceFile;
    if (sourceFile === undefined) return;
    try {
      phase(sourceFile);
    } catch (error) {
      diagnostics.push({
        relativePath: entry.relativePath,
        code: "ADAPTER_INTERNAL",
        message: sanitizeMessage(error instanceof Error ? error.message : String(error)),
        line: 0,
      });
    }
  };

  // Faz 0: tanılar. Faz 1: CONTAINS + symbol registry (önce tüm dosyalar,
  // böylece çapraz-dosya sembol araması registry'de tam olur).
  for (const entry of sortedEntries) {
    try {
      collectDiagnostics(entry);
    } catch (error) {
      diagnostics.push({
        relativePath: entry.relativePath,
        code: "ADAPTER_INTERNAL",
        message: sanitizeMessage(error instanceof Error ? error.message : String(error)),
        line: 0,
      });
    }
  }
  for (const entry of sortedEntries) {
    runPhase(entry, (sourceFile) =>
      extractDeclarations(context, entry, sourceFile),
    );
  }
  for (const entry of sortedEntries) {
    runPhase(entry, (sourceFile) => extractHeritageClauses(context, entry, sourceFile));
  }
  for (const entry of sortedEntries) {
    runPhase(entry, (sourceFile) => extractImports(context, entry, sourceFile));
  }

  /* Faz 2.5: framework linker'ları (sprint-2 B3, extractFrameworkEdges
   * kapısı). Jenerik route fazından ÖNCE çalışır: framework Endpoint
   * node'ları `framework` özniteliğiyle oluşur; jenerik faz aynı
   * (kind, from, to) kenarını kanıt birleştirmeyle (aynı evidence ID)
   * paylaşır. Framework olmayan projelerde bu faz sessizdir — Faz A
   * davranışı bit-bit korunur. */
  const expressDetection = detectExpressFramework(sortedEntries, (entry, error) => {
    const diag = internalDiagnostic(entry, error);
    diagnostics.push({ ...diag, message: sanitizeMessage(diag.message) });
  });
  const nextDetection = detectNextAppRouterFramework(sortedEntries, context.readProjectJson);
  if (expressDetection !== undefined) {
    context.framework.detections.push(expressDetection);
    for (const entry of sortedEntries) {
      runPhase(entry, (sourceFile) =>
        collectExpressRoutes(context, entry, sourceFile),
      );
    }
  }
  if (nextDetection !== undefined) {
    context.framework.detections.push(nextDetection);
    for (const entry of sortedEntries) {
      runPhase(entry, (sourceFile) =>
        collectNextAppRouterRoutes(context, entry, sourceFile),
      );
    }
  }
  for (const diagnostic of context.framework.diagnostics) {
    diagnostics.push(diagnostic);
  }

  for (const entry of sortedEntries) {
    runPhase(entry, (sourceFile) =>
      extractCallsAndRoutes(context, entry, sourceFile),
    );
  }
  for (const warning of virtualAliasState.warnings) assembler.addWarning(warning);

  // Faz 3: cyclomatic complexity of the Function/Method/Test nodes. Last, because only
  // now is it known which nested function-likes are nodes of their own.
  for (const entry of sortedEntries) {
    runPhase(entry, () => assembler.applyCyclomatic(entry.relativePath));
  }

  // 4) Kanonik düzende çıktı (TŞ §8 invariant iv/vi).
  const byEdgeKey = (a: EdgeRecord, b: EdgeRecord): number => {
    const aKey = edgeRecordKey(a);
    const bKey = edgeRecordKey(b);
    return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
  };
  const nodeInputs = [...assembler.nodes.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((record) => record.node);

  const edgeInputs: SnapshotEdgeInput[] = [...assembler.edges.values()]
    .sort(byEdgeKey)
    .map(edgeRecordToInput);

  // 5) Framework linker katkısı (extractFrameworkEdges kapısı çıktısı).
  const frameworkNodes = [...context.framework.nodeKeys]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((key) => assembler.nodes.get(key))
    .filter((record): record is NodeRecord => record !== undefined)
    .map((record) => record.node);

  const totalEdges = edgeInputs.length;
  const verifiedEdges = edgeInputs.filter(
    (edge) => edge.resolution === "verified",
  ).length;
  const coverageRatio =
    totalEdges === 0
      ? 0
      : Math.round((verifiedEdges / totalEdges) * 10000) / 10000;

  return buildAnalysisRunWithIncrementalState({
    diagnostics,
    capabilities,
    coverageRatio,
    assembler,
    nodeInputs,
    edgeInputs,
    framework: context.framework,
    frameworkNodes,
    byEdgeKey,
    program,
    sortedEntries,
    optionsSignature,
  });
}

/**
 * TypeScript Language Adapter ana girişi: tam graph (framework kenarları
 * dahil) döner. `nextIncrementalState` non-enumerable olarak eklenir.
 */
export function analyzeTypeScriptProgram(
  input: TypeScriptAdapterInput,
): TypeScriptAdapterResult {
  return runAnalysis(input).result;
}

/**
 * Framework linker kapısı (sprint-2 B3, TŞ §7 L3): Express route kayıtları
 * ve Next.js App Router kural dosyaları için Endpoint node'ları + ROUTES_TO
 * kenarlarını üretir ve yalnızca framework katkısını raporlar.
 *
 * Aynı analiz çekirdeğini koşturur (handler çözümlemesi TypeChecker
 * dayanaklıdır); dönen kenarlar ana analizle aynı kimlik/evidence
 * birleştirmesine tabidir. Framework tespiti yapılamayan girdilerde
 * detections/nodes/edges/diagnostics boş döner (uydurma yasak).
 *
 * Hem ana sonucu hem framework katkısını isteyen istemciler iki ayrı çağrı
 * yerine `analyzeTypeScriptProgramWithFrameworks` kullanmalıdır: her iki
 * kapı da tüm analizi koşturur, ayrı çağrı 2x derleme maliyeti demektir
 * (denetim bulgusu 3).
 */
export function extractFrameworkEdges(
  input: TypeScriptAdapterInput,
): FrameworkEdgesResult {
  return runAnalysis(input).framework;
}

/**
 * Birleşik giriş (denetim bulgusu 3 düzeltmesi): TEK analiz koşumuyla ana
 * sonucu ve framework linker katkısını birlikte döndürür; `result` dilimi
 * `analyzeTypeScriptProgram` ile, `framework` dilimi
 * `extractFrameworkEdges` ile bit-bit eşdeğerdir.
 */
export function analyzeTypeScriptProgramWithFrameworks(
  input: TypeScriptAdapterInput,
): TypeScriptAnalysisRun {
  const run = runAnalysis(input);
  return attachNonEnumerableIncrementalState(
    { result: run.result, framework: run.framework },
    run.nextIncrementalState,
  );
}

/**
 * Incremental entry point returning `{ result, framework, nextIncrementalState }`
 * with enumerable `nextIncrementalState` for reusing unchanged `ts.SourceFile`
 * ASTs via `ts.createProgram(..., oldProgram)` on subsequent runs.
 */
export function analyzeTypeScriptProgramIncremental(
  input: TypeScriptAdapterInput,
): TypeScriptIncrementalAnalysisRun {
  return runAnalysis(input);
}
