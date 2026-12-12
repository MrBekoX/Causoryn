/**
 * Conditional compilation symbols of one SDK-style project, for the worker's parse
 * options. C# code under `#if` / `#elif` / `#else` is compiled only in the build
 * configurations that select its branch (ECMA-334 §6.5.4, conditional compilation
 * directives), so the worker parses a project's files once, with the symbols of one
 * configuration, and caps every fact that stands in a conditional region.
 *
 * The configuration modeled here is the one `dotnet build` / `dotnet test` use by
 * default: `Configuration=Debug`, the project's `DefineConstants` (the SDK defines
 * `TRACE` first; a project that sets `DefineConstants` replaces it), `DEBUG`, and the
 * symbols the SDK adds for the target framework (Microsoft.NET.Sdk.BeforeCommon.targets:
 * `GenerateTargetFrameworkDefineConstants`, `GenerateNETCompatibleDefineConstants`). The
 * result was checked against `dotnet msbuild -t:AddImplicitDefineConstants
 * -getProperty:DefineConstants` for net10.0, net9.0, net6.0, net5.0, netcoreapp3.1,
 * netcoreapp2.0, netstandard2.1, netstandard1.3, net48, net461 and net40.
 *
 * Not modeled: platform symbols of a target platform (`WINDOWS`, `ANDROID`, ...; a
 * `-windows` suffix is ignored), other configurations (a property group under
 * `'$(Configuration)' == 'Release'` is skipped), and multi-targeting (the highest target
 * framework is used, like the implicit global usings).
 */
import { preferredTargetFramework } from "./sdk-global-usings.js";
import { MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT } from "./types.js";

const SYMBOL_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Upper bound on modeled .NET major/minor versions to prevent OOM DoS from crafted TFMs like `net999999999.0`. */
const MAX_MODELED_NET_MAJOR = 100;
const MAX_MODELED_NET_MINOR = 99;

/** .NET Core / .NET versions with an `_OR_GREATER` symbol (`_NETCoreAppVersionsForDefines`). */
const NETCOREAPP_VERSIONS_BELOW_5: readonly (readonly [number, number])[] = [
  [1, 0],
  [1, 1],
  [2, 0],
  [2, 1],
  [2, 2],
  [3, 0],
  [3, 1],
];

const NETSTANDARD_VERSIONS: readonly (readonly [number, number])[] = [
  [1, 0],
  [1, 1],
  [1, 2],
  [1, 3],
  [1, 4],
  [1, 5],
  [1, 6],
  [2, 0],
  [2, 1],
];

/** .NET Framework versions with an `_OR_GREATER` symbol (`SupportedNETFrameworkTargetFramework`), as the digits of the symbol. */
const NETFRAMEWORK_VERSIONS: readonly string[] = [
  "20",
  "30",
  "35",
  "40",
  "45",
  "451",
  "452",
  "46",
  "461",
  "462",
  "47",
  "471",
  "472",
  "48",
  "481",
];

function atMost(version: readonly [number, number], major: number, minor: number): boolean {
  return version[0] < major || (version[0] === major && version[1] <= minor);
}

/** `[1, 0]` -> `1_0` (the SDK replaces the dot of the version by an underscore). */
function versionPart(version: readonly [number, number]): string {
  return `${String(version[0])}_${String(version[1])}`;
}

/** The framework-specific symbols the SDK adds for a target framework moniker, in the SDK's order; empty for a shape that is not modeled. */
export function targetFrameworkSymbols(tfm: string): string[] {
  const base = (tfm.split("-")[0] ?? "").trim().toLowerCase();
  const symbols: string[] = [];

  const modern = /^net(\d{1,3})\.(\d{1,2})$/.exec(base);
  if (modern !== null) {
    const major = Number(modern[1]);
    const minor = Number(modern[2]);
    if (major >= 5 && major <= MAX_MODELED_NET_MAJOR && minor <= MAX_MODELED_NET_MINOR) {
      symbols.push("NET", `NET${versionPart([major, minor])}`, "NETCOREAPP");
      for (let value = 5; value <= major && symbols.length < MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT; value += 1) {
        symbols.push(`NET${versionPart([value, 0])}_OR_GREATER`);
      }
      for (const version of NETCOREAPP_VERSIONS_BELOW_5) {
        if (symbols.length >= MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT) break;
        symbols.push(`NETCOREAPP${versionPart(version)}_OR_GREATER`);
      }
      return symbols;
    }
  }

  const core = /^netcoreapp(\d{1,3})\.(\d{1,2})$/.exec(base);
  if (core !== null) {
    const major = Number(core[1]);
    const minor = Number(core[2]);
    if (major <= MAX_MODELED_NET_MAJOR && minor <= MAX_MODELED_NET_MINOR) {
      symbols.push("NETCOREAPP", `NETCOREAPP${versionPart([major, minor])}`);
      for (const version of NETCOREAPP_VERSIONS_BELOW_5) {
        if (atMost(version, major, minor)) symbols.push(`NETCOREAPP${versionPart(version)}_OR_GREATER`);
      }
      return symbols;
    }
  }

  const standard = /^netstandard(\d{1,3})\.(\d{1,2})$/.exec(base);
  if (standard !== null) {
    const major = Number(standard[1]);
    const minor = Number(standard[2]);
    if (major <= MAX_MODELED_NET_MAJOR && minor <= MAX_MODELED_NET_MINOR) {
      symbols.push("NETSTANDARD", `NETSTANDARD${versionPart([major, minor])}`);
      for (const version of NETSTANDARD_VERSIONS) {
        if (atMost(version, major, minor)) symbols.push(`NETSTANDARD${versionPart(version)}_OR_GREATER`);
      }
      return symbols;
    }
  }

  const framework = /^net(\d{2,3})$/.exec(base);
  if (framework !== null) {
    const digits = framework[1] ?? "";
    symbols.push("NETFRAMEWORK", `NET${digits}`);
    const wanted = frameworkVersion(digits);
    for (const candidate of NETFRAMEWORK_VERSIONS) {
      if (compareFrameworkVersions(frameworkVersion(candidate), wanted) <= 0) symbols.push(`NET${candidate}_OR_GREATER`);
    }
    return symbols;
  }

  return symbols;
}

/** `461` -> [4, 6, 1], `48` -> [4, 8, 0], `20` -> [2, 0, 0]. */
function frameworkVersion(digits: string): readonly [number, number, number] {
  return [Number(digits[0] ?? "0"), Number(digits[1] ?? "0"), Number(digits[2] ?? "0")];
}

function compareFrameworkVersions(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * The conditional compilation symbols of the Debug configuration of a project: its
 * `DefineConstants` (the SDK's default `TRACE` when it sets none), `DEBUG`, and the
 * target framework symbols. Sorted and distinct, at most MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT.
 */
export function resolvePreprocessorSymbols(properties: ReadonlyMap<string, string>): string[] {
  const symbols = new Set<string>();
  const declared = properties.get("defineconstants");
  const constants = declared === undefined ? "TRACE" : declared;
  for (const part of constants.split(/[;, ]+/)) {
    const symbol = part.trim();
    if (SYMBOL_PATTERN.test(symbol)) symbols.add(symbol);
  }
  symbols.add("DEBUG");
  const tfm = preferredTargetFramework(properties);
  if (tfm !== undefined) {
    for (const symbol of targetFrameworkSymbols(tfm)) symbols.add(symbol);
  }
  return [...symbols].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT);
}
