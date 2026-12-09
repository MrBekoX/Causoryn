/**
 * Pure .NET SDK implicit global using tables, target framework selection, and
 * `Using` directive validation/finalization for C# SDK-style projects.
 */
import {
  projectSdks,
  snippet,
  splitItemList,
  type FileItems,
  type UsingOperation,
} from "./msbuild-eval.js";
import type { XmlElement } from "./msbuild-xml.js";
import { MAX_GLOBAL_USINGS_PER_PROJECT, type CSharpGlobalUsing } from "./types.js";

/* ------------------------------------------------------------------ */
/* SDK default namespaces (Microsoft Learn table)                      */
/* ------------------------------------------------------------------ */

/** Microsoft.NET.Sdk. */
const SDK_BASE_USINGS: readonly string[] = [
  "System",
  "System.Collections.Generic",
  "System.IO",
  "System.Linq",
  "System.Net.Http",
  "System.Threading",
  "System.Threading.Tasks",
];

/** Microsoft.NET.Sdk.Web: Microsoft.NET.Sdk namespaces plus these. */
const SDK_WEB_USINGS: readonly string[] = [
  "System.Net.Http.Json",
  "Microsoft.AspNetCore.Builder",
  "Microsoft.AspNetCore.Hosting",
  "Microsoft.AspNetCore.Http",
  "Microsoft.AspNetCore.Routing",
  "Microsoft.Extensions.Configuration",
  "Microsoft.Extensions.DependencyInjection",
  "Microsoft.Extensions.Hosting",
  "Microsoft.Extensions.Logging",
];

/** Microsoft.NET.Sdk.Worker: Microsoft.NET.Sdk namespaces plus these. */
const SDK_WORKER_USINGS: readonly string[] = [
  "Microsoft.Extensions.Configuration",
  "Microsoft.Extensions.DependencyInjection",
  "Microsoft.Extensions.Hosting",
  "Microsoft.Extensions.Logging",
];

/** Windows Forms (`UseWindowsForms`): Microsoft.NET.Sdk namespaces plus these. */
const WINDOWS_FORMS_USINGS: readonly string[] = ["System.Drawing", "System.Windows.Forms"];

/** WPF (`UseWPF`): Microsoft.NET.Sdk namespaces without these. */
const WPF_REMOVED_USINGS: readonly string[] = ["System.IO", "System.Net.Http"];

type SdkFamily = "base" | "web" | "worker" | "windowsdesktop";

const MODELED_SDKS: ReadonlyMap<string, SdkFamily> = new Map([
  ["microsoft.net.sdk", "base"],
  ["microsoft.net.sdk.web", "web"],
  ["microsoft.net.sdk.worker", "worker"],
  ["microsoft.net.sdk.windowsdesktop", "windowsdesktop"],
]);

const MAX_DOTTED_NAME_LENGTH = 512;

/** Same identifier rule as the worker (ProjectModel.cs IdentifierPattern). */
const IDENTIFIER_PATTERN = /^@?[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}\p{Cf}]*$/u;

/** A UTF-16 surrogate code unit (half of a character outside the Basic Multilingual Plane). */
const SURROGATE_CODE_UNIT = /[\uD800-\uDFFF]/;

/** `source` of the SDK's implicit Using items (also quoted in warnings). */
const SDK_DEFAULTS_SOURCE = "the .NET SDK defaults";

/* ------------------------------------------------------------------ */
/* Target framework (only `System.Net.Http` depends on it)             */
/* ------------------------------------------------------------------ */

function frameworkScore(tfm: string): readonly [number, number] {
  const base = (tfm.split("-")[0] ?? "").toLowerCase();
  const modern = /^net(\d+)\.(\d+)$/.exec(base);
  if (modern !== null) return [3, Number(modern[1]) * 100 + Number(modern[2])];
  const core = /^netcoreapp(\d+)\.(\d+)$/.exec(base);
  if (core !== null) return [2, Number(core[1]) * 100 + Number(core[2])];
  const standard = /^netstandard(\d+)\.(\d+)$/.exec(base);
  if (standard !== null) return [1, Number(standard[1]) * 100 + Number(standard[2])];
  return [0, 0];
}

export function preferredTargetFramework(properties: ReadonlyMap<string, string>): string | undefined {
  const single = properties.get("targetframework")?.trim();
  if (single !== undefined && single.length > 0) return single;
  const multi = splitItemList(properties.get("targetframeworks") ?? "");
  if (multi.length === 0) return undefined;
  return [...multi].sort((a, b) => {
    const [ka, va] = frameworkScore(a);
    const [kb, vb] = frameworkScore(b);
    if (kb !== ka) return kb - ka;
    if (vb !== va) return vb - va;
    return a < b ? -1 : a > b ? 1 : 0;
  })[0];
}

/** `TargetFrameworkIdentifier == .NETFramework`: net20 ... net481 (no dot in the version). */
function isNetFrameworkTarget(tfm: string | undefined): boolean {
  if (tfm === undefined) return false;
  return /^net[1-4]\d{1,2}$/i.test(tfm.split("-")[0] ?? "");
}

/* ------------------------------------------------------------------ */
/* Global using list                                                   */
/* ------------------------------------------------------------------ */

/**
 * One C# identifier exactly as the worker accepts it (security finding F22,
 * round 2). The worker's .NET pattern classifies UTF-16 code units, and C#
 * (Roslyn) does too: a letter outside the BMP such as U+1D49C is a surrogate
 * pair (category Cs), no identifier character (CS1056). The `/u` pattern here
 * classifies code points and would accept it, so surrogates are refused first.
 */
function isWorkerIdentifier(value: string): boolean {
  return !SURROGATE_CODE_UNIT.test(value) && IDENTIFIER_PATTERN.test(value);
}

function isDottedName(name: string): boolean {
  if (name.length === 0 || name.length > MAX_DOTTED_NAME_LENGTH) return false;
  return name.split(".").every((segment) => isWorkerIdentifier(segment));
}

/**
 * At most MAX_GLOBAL_USINGS_PER_PROJECT directives (security finding F22): the
 * worker rejects a whole request when one project has more, which would drop
 * every C# file of the workspace to file-level facts. The SDK defaults are kept
 * first, then the other items in evaluation order; the rest is dropped with a
 * warning, so the project stays analyzable.
 */
function keepWithinGlobalUsingLimit(
  directives: readonly CSharpGlobalUsing[],
  sdkDefaults: ReadonlySet<CSharpGlobalUsing>,
  label: string,
  warnings: string[],
): CSharpGlobalUsing[] {
  if (directives.length <= MAX_GLOBAL_USINGS_PER_PROJECT) return [...directives];
  const prioritized = [
    ...directives.filter((directive) => sdkDefaults.has(directive)),
    ...directives.filter((directive) => !sdkDefaults.has(directive)),
  ];
  const dropped = directives.length - MAX_GLOBAL_USINGS_PER_PROJECT;
  warnings.push(
    `${label}: ${String(directives.length)} global usings exceed the limit of ${String(MAX_GLOBAL_USINGS_PER_PROJECT)} per project; ${String(dropped)} Using items were dropped (${SDK_DEFAULTS_SOURCE} and the first items in evaluation order were kept)`,
  );
  return prioritized.slice(0, MAX_GLOBAL_USINGS_PER_PROJECT);
}

function finalizeUsings(
  operations: readonly UsingOperation[],
  label: string,
  warnings: string[],
): CSharpGlobalUsing[] {
  let items: Array<{ readonly name: string; readonly alias: string | undefined; readonly isStatic: boolean; readonly source: string }> = [];
  for (const operation of operations) {
    if (operation.kind === "remove") {
      const removed = new Set(operation.specs.map((spec) => spec.toLowerCase()));
      items = items.filter((item) => !removed.has(item.name.toLowerCase()));
      continue;
    }
    for (const spec of operation.specs) {
      items.push({ name: spec, alias: operation.alias, isStatic: operation.isStatic, source: operation.source });
    }
  }

  const seen = new Set<string>();
  const result: CSharpGlobalUsing[] = [];
  const sdkDefaults = new Set<CSharpGlobalUsing>();
  for (const item of items) {
    if (!isDottedName(item.name)) {
      warnings.push(`${label}: Using item '${snippet(item.name)}' in ${item.source} is not a dotted C# name; skipped`);
      continue;
    }
    if (item.alias !== undefined && !isWorkerIdentifier(item.alias)) {
      warnings.push(`${label}: Using item '${snippet(item.name)}' in ${item.source} has an alias that is not a C# identifier (${snippet(item.alias)}); skipped`);
      continue;
    }
    if (item.alias !== undefined && item.isStatic) {
      warnings.push(`${label}: Using item '${item.name}' in ${item.source} is both static and aliased, which the .NET SDK rejects; skipped`);
      continue;
    }
    const key = `${item.name}\u0000${item.alias ?? ""}\u0000${item.isStatic ? "1" : "0"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const directive: CSharpGlobalUsing = {
      name: item.name,
      ...(item.alias !== undefined ? { alias: item.alias } : {}),
      ...(item.isStatic ? { static: true } : {}),
    };
    if (item.source === SDK_DEFAULTS_SOURCE) sdkDefaults.add(directive);
    result.push(directive);
  }

  const kept = keepWithinGlobalUsingLimit(result, sdkDefaults, label, warnings);
  const rank = (u: CSharpGlobalUsing): number => (u.alias !== undefined ? 2 : u.static === true ? 1 : 0);
  return kept.sort((a, b) => {
    const byRank = rank(a) - rank(b);
    if (byRank !== 0) return byRank;
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    const aliasA = a.alias ?? "";
    const aliasB = b.alias ?? "";
    return aliasA < aliasB ? -1 : aliasA > aliasB ? 1 : 0;
  });
}

/**
 * Resolves the SDK-generated implicit global usings and project/props `Using`
 * items for one parsed project file. Legacy (non-SDK) and unmodeled-SDK
 * projects yield no global usings.
 */
export function resolveProjectGlobalUsings(
  projectRoot: XmlElement,
  properties: ReadonlyMap<string, string>,
  propsItems: FileItems | null,
  projectItems: FileItems,
  label: string,
  warnings: string[],
): CSharpGlobalUsing[] {
  // SDK-style projects only: legacy projects have no implicit usings and no
  // GenerateGlobalUsings target.
  const sdks = projectSdks(projectRoot);
  if (sdks.length === 0) {
    return [];
  }
  const families = new Set<SdkFamily>();
  const unmodeled: string[] = [];
  for (const sdk of sdks) {
    const family = MODELED_SDKS.get(sdk.toLowerCase());
    if (family === undefined) unmodeled.push(sdk);
    else families.add(family);
  }
  if (families.size === 0) {
    warnings.push(
      `${label}: SDK '${snippet(unmodeled.join(";"))}' is not modeled; its implicit global usings and Using items were not added`,
    );
    return [];
  }
  if (unmodeled.length > 0) {
    warnings.push(
      `${label}: additional SDK '${snippet(unmodeled.join(";"))}' is not modeled; implicit global usings it may add were not added`,
    );
  }

  const operations: UsingOperation[] = [...(propsItems?.usingOperations ?? [])];
  const implicitUsings = (properties.get("implicitusings") ?? "").trim().toLowerCase();
  if (implicitUsings === "true" || implicitUsings === "enable") {
    const sdkSource = SDK_DEFAULTS_SOURCE;
    const netFramework = isNetFrameworkTarget(preferredTargetFramework(properties));
    operations.push({
      kind: "include",
      specs: SDK_BASE_USINGS.filter((name) => !(netFramework && name === "System.Net.Http")),
      alias: undefined,
      isStatic: false,
      source: sdkSource,
    });
    if ((properties.get("usewindowsforms") ?? "").trim().toLowerCase() === "true") {
      operations.push({ kind: "include", specs: WINDOWS_FORMS_USINGS, alias: undefined, isStatic: false, source: sdkSource });
    }
    if ((properties.get("usewpf") ?? "").trim().toLowerCase() === "true") {
      operations.push({ kind: "remove", specs: WPF_REMOVED_USINGS });
    }
    if (families.has("web")) {
      operations.push({ kind: "include", specs: SDK_WEB_USINGS, alias: undefined, isStatic: false, source: sdkSource });
    }
    if (families.has("worker")) {
      operations.push({ kind: "include", specs: SDK_WORKER_USINGS, alias: undefined, isStatic: false, source: sdkSource });
    }
  }
  operations.push(...projectItems.usingOperations);

  return finalizeUsings(operations, label, warnings);
}
