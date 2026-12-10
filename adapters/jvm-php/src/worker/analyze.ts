/**
 * One analysis request: phase A parses every file with the language runtime and extracts its
 * outline, phase B (assemble.ts) resolves the outlines into facts. File-level problems become
 * diagnostics, never error responses. Files are processed in path order, so the response does not
 * depend on the order they were sent in.
 *
 * Two guards read the clock: the parse time budget of a file (`PARSE_TIME_EXCEEDED`) and the
 * deadline of the request (`REQUEST_DEADLINE_EXCEEDED`). Phase A may use the parse share of the
 * deadline; a file that is not finished by then keeps its File node and nothing else, and so do all
 * later files. Phase B may use the rest; when it is cut, the facts emitted so far are kept and every
 * file whose facts may now be incomplete says so. Without a firing guard the response does not depend
 * on the clock.
 */
import { assembleFacts, settingsOf } from "./assemble.js";
import { markUnreadable } from "./common/unreadable.js";
import { WorkBudget } from "./common/work-budget.js";
import { NO_DEADLINE, type DeadlineView } from "./deadline.js";
import type { BuiltResponse } from "./facts.js";
import { ResponseBuilder } from "./facts.js";
import { scanLedger } from "./extras.js";
import { MAX_OUTLINE_ITEMS, type WorkerLimits } from "./limits.js";
import { boundedName, boundedQualifiedName, isCutName } from "./names.js";
import type { ParserRuntime } from "./runtime.js";
import type { LanguageSupport, OutlineFile, RouteDecl, RouteLoadFacts, SourceFile } from "./types.js";
import { newWalkLimits } from "./walk.js";
import type { AnalyzeRequest } from "./validate.js";

const bound = (text: string): string => boundedQualifiedName(text);
/** Short free text (framework, verb) and warnings are bounded like names, with their own limits. */
const boundLabel = (text: string): string => boundedName(text, 64);
const boundWarning = (text: string): string => boundedName(text, 1_000);
const boundOptional = (text: string | undefined): string | undefined => (text === undefined ? undefined : bound(text));
const spread = <K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, string>);

/** An outline whose names are bounded and whose size is within the request allowance. */
export interface BoundedOutline {
  readonly outline: OutlineFile;
  /** Items kept (all arrays together). */
  readonly used: number;
  /** True when items were dropped to stay within the allowance. */
  readonly cut: boolean;
  /** True when a name of the file was cut or rejected for being too long or unreadable (the outline is then marked `cut` and `unreadableImport`). */
  readonly nameCut: boolean;
}

/**
 * Keeps at most `allowance` items of an outline, in the order of their value for the graph
 * (declarations first, references last), and bounds every name. Names in an outline come from
 * source text: whatever a language support did, every name that reaches the graph is bounded here,
 * consistently across all fields, so lookups still match.
 */
export function boundOutline(outline: OutlineFile, allowance: number): BoundedOutline {
  const total = Math.max(0, allowance);
  let remaining = total;
  let cut = false;
  const take = <T>(items: readonly T[]): T[] => {
    const kept = items.slice(0, remaining);
    if (kept.length < items.length) cut = true;
    remaining -= kept.length;
    return kept;
  };
  const symbols = take(outline.symbols);
  const heritage = take(outline.heritage);
  const imports = take(outline.imports);
  const tests = take(outline.tests);
  const routes = take(outline.routes);
  const callSites = take(outline.callSites);
  const topLevelNames = outline.topLevelNames === undefined ? undefined : take(outline.topLevelNames);
  const topLevelProperties = outline.topLevelProperties === undefined ? undefined : take(outline.topLevelProperties);
  // The routes and the loads that the `finish` step places count with the other items; a part that is dropped leaves the file unreadable for that step (it keeps no route of it that rests on a loader).
  const routeLoads = outline.routeLoads === undefined ? undefined : takeRouteLoads(outline.routeLoads, take);
  const referencedNames = take(outline.referencedNames);
  const trimmed = {
    ...outline,
    ...(routeLoads === undefined ? {} : { routeLoads }),
    symbols,
    heritage,
    imports,
    tests,
    routes,
    callSites,
    ...(topLevelNames === undefined ? {} : { topLevelNames }),
    ...(topLevelProperties === undefined ? {} : { topLevelProperties }),
    referencedNames,
  };
  const named = boundNames(trimmed);
  return { outline: named, used: total - remaining, cut, nameCut: named.cut === true && outline.cut !== true };
}

/** True when a name that the file declares or binds with was shortened by a reader or here: lookups that take parts of it (its last segment, its namespace) cannot be trusted. */
function hasCutName(outline: OutlineFile): boolean {
  return (
    isCutName(outline.namespace) ||
    outline.symbols.some((symbol) => isCutName(symbol.qualifiedName) || isCutName(symbol.name) || (symbol.parent !== undefined && isCutName(symbol.parent)) || (symbol.namespace !== undefined && isCutName(symbol.namespace))) ||
    outline.imports.some((decl) => isCutName(decl.target) || (decl.member !== undefined && isCutName(decl.member)) || (decl.alias !== undefined && isCutName(decl.alias))) ||
    outline.heritage.some((decl) => isCutName(decl.owner) || isCutName(decl.target)) ||
    outline.callSites.some((site) => isCutName(site.caller) || isCutName(site.name) || ((site.receiver.kind === "type" || site.receiver.kind === "typed" || site.receiver.kind === "qualifiedSuper") && isCutName(site.receiver.typeName))) ||
    (outline.topLevelNames?.some(isCutName) ?? false) ||
    (outline.topLevelProperties?.some(isCutName) ?? false)
  );
}

/** The route facts of a file within the allowance (`take` is the one of `boundOutline`); a part that was dropped makes the facts unreadable for the step that uses them. */
function takeRouteLoads(facts: RouteLoadFacts, take: <T>(items: readonly T[]) => T[]): RouteLoadFacts {
  const extras = take(facts.extras);
  const loads = take(facts.loads);
  return { ...facts, extras, loads, unreadable: facts.unreadable || extras.length < facts.extras.length || loads.length < facts.loads.length };
}

/** A route with its names bounded like the names of every other fact. */
function boundRoute(route: RouteDecl): RouteDecl {
  const { handler, ...unbound } = route;
  const rest = { ...unbound, verb: boundLabel(route.verb), framework: boundLabel(route.framework) };
  if (handler === undefined) return rest;
  return {
    ...rest,
    handler:
      handler.kind === "symbol"
        ? { kind: "symbol" as const, qualifiedName: bound(handler.qualifiedName) }
        : { kind: "member" as const, typeName: bound(handler.typeName), member: bound(handler.member) },
  };
}

/** The route facts of a file with every name bounded: the routes the step places later carry only bounded names. */
function boundRouteLoads(facts: RouteLoadFacts): RouteLoadFacts {
  return {
    ...facts,
    extras: facts.extras.map((extra) => ({
      ...extra,
      route: boundRoute(extra.route),
      ...spread("uses", boundOptional(extra.uses)),
      ...spread("namespace", boundOptional(extra.namespace)),
    })),
    loads: facts.loads.map((site) => ({
      ...site,
      target: site.target === undefined ? undefined : { base: site.target.base, path: bound(site.target.path) },
      prefix: bound(site.prefix),
      ...spread("namespace", boundOptional(site.namespace)),
    })),
  };
}

function boundNames(outline: OutlineFile): OutlineFile {
  // A name that is cut keeps a stable key, so two cut names still differ, but the parts a lookup takes from it are gone: the file is then not fully analyzed, and a name that
  // an import or a namespace of it may have bound is not told from a name of the package (see `OutlineFile.cut` and `OutlineFile.unreadableImport`).
  const cutName = hasCutName(outline);
  return {
    ...outline,
    ...(cutName ? { cut: true as const, unreadableImport: true as const } : {}),
    namespace: bound(outline.namespace),
    symbols: outline.symbols.map((symbol) => ({
      ...symbol,
      qualifiedName: bound(symbol.qualifiedName),
      name: bound(symbol.name),
      ...spread("parent", boundOptional(symbol.parent)),
      ...spread("namespace", boundOptional(symbol.namespace)),
      ...(symbol.attributeUsages === undefined ? {} : { attributeUsages: symbol.attributeUsages.map((usage) => ({ ...usage, written: bound(usage.written) })) }),
    })),
    imports: outline.imports.map((decl) => ({
      ...decl,
      target: bound(decl.target),
      ...spread("member", boundOptional(decl.member)),
      ...spread("alias", boundOptional(decl.alias)),
    })),
    heritage: outline.heritage.map((decl) => ({ ...decl, owner: bound(decl.owner), target: bound(decl.target) })),
    callSites: outline.callSites.map((site) => ({
      ...site,
      caller: bound(site.caller),
      name: bound(site.name),
      text: bound(site.text),
      receiver:
        site.receiver.kind === "type" || site.receiver.kind === "typed" || site.receiver.kind === "qualifiedSuper"
          ? { kind: site.receiver.kind, typeName: bound(site.receiver.typeName) }
          : site.receiver,
    })),
    tests: outline.tests.map((test) => ({
      ...test,
      qualifiedName: bound(test.qualifiedName),
      name: bound(test.name),
      framework: boundLabel(test.framework),
      ...spread("parent", boundOptional(test.parent)),
      ...(test.requiresBase === undefined
        ? {}
        : { requiresBase: { owner: bound(test.requiresBase.owner), baseNames: test.requiresBase.baseNames.map(bound) } }),
    })),
    routes: outline.routes.map(boundRoute),
    ...(outline.routeLoads === undefined ? {} : { routeLoads: boundRouteLoads(outline.routeLoads) }),
    ...(outline.topLevelNames === undefined ? {} : { topLevelNames: outline.topLevelNames.map(bound) }),
    ...(outline.topLevelProperties === undefined ? {} : { topLevelProperties: outline.topLevelProperties.map(bound) }),
    referencedNames: outline.referencedNames.map(bound),
    warnings: outline.warnings.map(boundWarning),
  };
}

/** Everything one analysis needs. */
export interface AnalyzeContext {
  readonly support: LanguageSupport;
  readonly runtime: ParserRuntime;
  readonly limits: WorkerLimits;
  readonly analyzerVersion: string;
  readonly maxResponseBytes: number;
  /** Items of all outlines of the request that are kept (see boundOutline); defaults to the protocol limit. */
  readonly maxOutlineItems?: number;
  /** The request deadline; defaults to none. */
  readonly deadline?: DeadlineView;
  /** Told the steps of the work budget that the request took, once its facts are assembled (the tests pin the share of the budget that real code uses). */
  readonly onWork?: (steps: number) => void;
  /** The steps the work budget of the request takes (the tests shorten it); defaults to `MAX_REQUEST_WORK`. */
  readonly workLimit?: number;
  readonly log: (message: string) => void;
}

function emptyOutline(file: SourceFile, language: LanguageSupport["language"]): OutlineFile {
  return {
    path: file.path,
    language,
    hash: file.hash,
    namespace: "",
    symbols: [],
    imports: [],
    heritage: [],
    callSites: [],
    tests: [],
    routes: [],
    referencedNames: [],
    warnings: [],
  };
}

/** A file that the request deadline kept from being analyzed: its File node is all the response has of it. */
function addUnfinishedDiagnostic(builder: ResponseBuilder, relativePath: string): void {
  builder.addDiagnostic({
    relativePath,
    code: "REQUEST_DEADLINE_EXCEEDED",
    message: "the request deadline was reached before this file was analyzed; only its File node was emitted",
    line: 0,
  });
}

/** The outline of a file, or why there is none. */
interface OutlineResult {
  readonly outline?: OutlineFile;
  readonly aborted?: boolean;
  readonly used?: number;
  /** True when the request deadline ended this file's analysis. */
  readonly deadline?: boolean;
  /** True when the outline does not hold everything of the file (a skipped subtree, an exhausted walk budget, a cut for the request allowance). */
  readonly partial?: boolean;
}

/** Parses one file and extracts its outline, or reports why not. */
function outlineFile(context: AnalyzeContext, builder: ResponseBuilder, file: SourceFile, allowance: number): OutlineResult {
  const { runtime, support, limits } = context;
  const deadline = context.deadline ?? NO_DEADLINE;
  const bytes = Buffer.byteLength(file.content, "utf8");
  const outcome = runtime.parse(file.content, bytes, deadline);
  if (outcome.kind === "aborted") {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "PARSE_ABORTED",
      message: "the parser ran out of memory while parsing this file, or an earlier file did; the file was not analyzed",
      line: 0,
    });
    return { aborted: true };
  }
  if (outcome.kind === "budget") {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "PARSE_BUDGET_EXCEEDED",
      message: `the parse was cancelled at byte offset ${outcome.offset} after ${outcome.ticks} progress callbacks (budget ${outcome.budget})`,
      line: 0,
    });
    return {};
  }
  if (outcome.kind === "time") {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "PARSE_TIME_EXCEEDED",
      message: `the parse took longer than its time budget of ${outcome.budgetMs} ms and was cancelled`,
      line: 0,
    });
    return {};
  }
  if (outcome.kind === "deadline") {
    addUnfinishedDiagnostic(builder, file.path);
    return { deadline: true };
  }
  if (outcome.kind === "failed") {
    builder.addDiagnostic({ relativePath: file.path, code: "ADAPTER_INTERNAL", message: "the parser failed on this file", line: 0 });
    return {};
  }
  const tree = outcome.tree;
  const walkLimits = newWalkLimits(limits.maxWalkDepth, limits.maxWalkWork, () => deadline.parseExpired);
  let outline: OutlineFile | undefined;
  const unreadBefore = scanLedger.unreadScans;
  try {
    const cursor = tree.walk();
    try {
      outline = support.outline(cursor, file, walkLimits);
    } finally {
      cursor.delete();
    }
  } catch (error) {
    context.log(`outline extraction failed (${error instanceof Error ? error.name : "unknown error"})`);
    builder.addDiagnostic({
      relativePath: file.path,
      code: "ADAPTER_INTERNAL",
      message: "the outline of this file could not be extracted",
      line: 0,
    });
  } finally {
    try {
      tree.delete();
    } catch {
      // A module that aborted cannot free anything; the process is replaced by the host.
    }
  }
  if (walkLimits.outcome.stopped) {
    // The outline is incomplete; facts from half a file would mislead, so the file keeps its File node only.
    addUnfinishedDiagnostic(builder, file.path);
    return { deadline: true };
  }
  // A subtree or a tail of the file that was skipped may have held declarations: the outline is not the whole file.
  const partial = walkLimits.outcome.depthExceeded || walkLimits.outcome.workExceeded;
  if (walkLimits.outcome.depthExceeded) {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "ADAPTER_INTERNAL",
      message: `the syntax tree is deeper than ${walkLimits.maxDepth} levels; the deeper subtrees were skipped`,
      line: 0,
    });
  }
  if (walkLimits.outcome.workExceeded) {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "ADAPTER_INTERNAL",
      message: `the walk budget of ${walkLimits.maxWork} nodes was spent; the rest of the file was skipped`,
      line: 0,
    });
  }
  if (outline === undefined) return {};
  // A scan that ended before the end of its node, or a walk that skipped a subtree, left a part of the file unknown: the file is unreadable (see `markUnreadable`).
  if (scanLedger.unreadScans !== unreadBefore || partial) outline = markUnreadable(outline);
  const bounded = boundOutline(outline, allowance);
  if (bounded.cut) {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "ADAPTER_INTERNAL",
      message: "the outline of this file was cut: the request's budget of analyzed declarations, imports and calls was spent",
      line: 0,
    });
  }
  if (bounded.nameCut) {
    builder.addDiagnostic({
      relativePath: file.path,
      code: "ADAPTER_INTERNAL",
      message: "a name in this file is longer than the analyzer keeps (or cannot be read), so it was cut; no proof rests on the parts of that name",
      line: 0,
    });
  }
  return { outline: bounded.outline, used: bounded.used, ...(partial || bounded.cut || bounded.nameCut || outline.cut === true ? { partial: true } : {}) };
}

/** True when the outline holds anything the fact resolution turns into nodes or edges. */
function hasFacts(outline: OutlineFile): boolean {
  return (
    outline.symbols.length + outline.tests.length + outline.routes.length + outline.callSites.length + outline.imports.length + outline.heritage.length >
    0
  );
}

/**
 * Runs the optional `finish` step of the language support: it joins the files of the request (see `LanguageSupport.finish`). A step that throws leaves the outlines without the route facts
 * (and without the routes of the files that held them) and the request incomplete: nothing that the step would have placed is a fact.
 */
function finishOutlines(
  context: AnalyzeContext,
  outlines: OutlineFile[],
  incomplete: boolean,
  budget: WorkBudget,
  deadline: DeadlineView,
): { readonly outlines: OutlineFile[]; readonly failed: boolean } {
  const { support } = context;
  if (support.finish === undefined) return { outlines, failed: false };
  try {
    return { outlines: support.finish(outlines, { incomplete, deadline, budget }), failed: false };
  } catch (error) {
    context.log(`the step that joins the files failed (${error instanceof Error ? error.name : "unknown error"})`);
    // A file that holds route facts has its routes placed by the step: without it they have no known position, so none is kept.
    return { outlines: outlines.map(({ routeLoads, ...rest }) => (routeLoads === undefined ? rest : { ...rest, routes: [] })), failed: true };
  }
}

/** Analyzes a validated request and returns the response (never throws for file-level problems). */
export function analyzeRequest(request: AnalyzeRequest, context: AnalyzeContext): BuiltResponse {
  const { support } = context;
  const builder = new ResponseBuilder({
    language: support.language,
    analyzerId: support.analyzerId,
    analyzerVersion: context.analyzerVersion,
    routeDetection: support.routeDetection,
    unsupportedConstructs: support.unsupportedConstructs,
    maxResponseBytes: context.maxResponseBytes,
    ...(context.deadline === undefined ? {} : { deadline: context.deadline }),
  });
  const deadline = context.deadline ?? NO_DEADLINE;
  const outlines: OutlineFile[] = [];
  const unfinished = new Set<string>();
  let abortedPath: string | undefined;
  // True when a file the worker received ends without its whole outline: its declarations are unknown, like those of a file the host withheld.
  let unanalyzed = false;
  let allowance = context.maxOutlineItems ?? MAX_OUTLINE_ITEMS;
  for (const file of request.files) {
    builder.addFileNode(file.path, file.hash);
    if (request.skipPaths.has(file.path)) {
      builder.addDiagnostic({
        relativePath: file.path,
        code: "FILE_SKIPPED",
        message: "the file was listed in skipPaths and was not parsed",
        line: 0,
      });
      continue;
    }
    if (deadline.parseExpired) {
      addUnfinishedDiagnostic(builder, file.path);
      unfinished.add(file.path);
      unanalyzed = true;
      outlines.push(emptyOutline(file, support.language));
      continue;
    }
    const result = outlineFile(context, builder, file, allowance);
    if (result.deadline === true) unfinished.add(file.path);
    if (result.outline === undefined || result.partial === true) unanalyzed = true;
    allowance -= result.used ?? 0;
    if (result.aborted === true && abortedPath === undefined) abortedPath = file.path;
    outlines.push(result.outline ?? emptyOutline(file, support.language));
  }
  // A file the host withheld, the worker skipped or could not analyze is invisible: a resolution that rests on the absence of a closer declaration is not proven.
  const incomplete = request.incomplete === true || request.skipPaths.size > 0 || unanalyzed;
  // One work budget for the whole request: the `finish` step of the language support pays from it first, the resolvers pay what is left.
  const budget = new WorkBudget(context.workLimit);
  const resolved = finishOutlines(context, outlines, incomplete, budget, deadline);
  assembleFacts(resolved.outlines, { ...settingsOf(support), ...(incomplete || resolved.failed ? { incomplete: true } : {}), budget, ...(context.workLimit === undefined ? {} : { workLimit: context.workLimit }) }, builder, context.onWork);
  if (resolved.failed) {
    builder.addDiagnostic({ relativePath: "", code: "ADAPTER_INTERNAL", message: "the step that joins the files of the request failed; the facts that depend on other files were not resolved", line: 0 });
  }
  if (builder.wasStopped) {
    for (const outline of resolved.outlines) {
      if (unfinished.has(outline.path) || !hasFacts(outline)) continue;
      builder.addDiagnostic({
        relativePath: outline.path,
        code: "REQUEST_DEADLINE_EXCEEDED",
        message: "the request deadline was reached while the facts of the request were being resolved; the facts of this file may be incomplete",
        line: 0,
      });
    }
  }
  return builder.build(request.id, request.maxNodes, abortedPath);
}
