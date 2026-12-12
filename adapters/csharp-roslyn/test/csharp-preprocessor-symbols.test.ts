/**
 * Conditional compilation symbols of a project (`preprocessor-symbols.ts`): the list the adapter sends as
 * `projects[].preprocessorSymbols`. The expected symbol sets are the `DefineConstants` that
 * `dotnet msbuild -t:AddImplicitDefineConstants -getProperty:DefineConstants` prints for a default Debug build of each
 * target framework (the SDK's `TRACE`, the project's own constants, `DEBUG`, then the framework symbols).
 * Pure unit tests: no dotnet process, no file system.
 */
import { describe, expect, it } from "vitest";
import { resolvePreprocessorSymbols, targetFrameworkSymbols } from "../src/preprocessor-symbols.js";
import { MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT } from "../src/types.js";

const split = (value: string): string[] => value.split(";").sort();

describe("target framework symbols", () => {
  it("net10.0 defines NET, NET10_0, NETCOREAPP and the _OR_GREATER ladders", () => {
    expect(targetFrameworkSymbols("net10.0").sort()).toEqual(
      split(
        "NET;NET10_0;NETCOREAPP;NET5_0_OR_GREATER;NET6_0_OR_GREATER;NET7_0_OR_GREATER;NET8_0_OR_GREATER;NET9_0_OR_GREATER;NET10_0_OR_GREATER;" +
          "NETCOREAPP1_0_OR_GREATER;NETCOREAPP1_1_OR_GREATER;NETCOREAPP2_0_OR_GREATER;NETCOREAPP2_1_OR_GREATER;NETCOREAPP2_2_OR_GREATER;NETCOREAPP3_0_OR_GREATER;NETCOREAPP3_1_OR_GREATER",
      ),
    );
  });

  it("netcoreapp3.1 stops its ladder at 3.1", () => {
    expect(targetFrameworkSymbols("netcoreapp3.1").sort()).toEqual(
      split(
        "NETCOREAPP;NETCOREAPP3_1;NETCOREAPP1_0_OR_GREATER;NETCOREAPP1_1_OR_GREATER;NETCOREAPP2_0_OR_GREATER;NETCOREAPP2_1_OR_GREATER;NETCOREAPP2_2_OR_GREATER;NETCOREAPP3_0_OR_GREATER;NETCOREAPP3_1_OR_GREATER",
      ),
    );
  });

  it("netstandard2.0 lists every netstandard version up to 2.0", () => {
    expect(targetFrameworkSymbols("netstandard2.0").sort()).toEqual(
      split(
        "NETSTANDARD;NETSTANDARD2_0;NETSTANDARD1_0_OR_GREATER;NETSTANDARD1_1_OR_GREATER;NETSTANDARD1_2_OR_GREATER;NETSTANDARD1_3_OR_GREATER;NETSTANDARD1_4_OR_GREATER;NETSTANDARD1_5_OR_GREATER;NETSTANDARD1_6_OR_GREATER;NETSTANDARD2_0_OR_GREATER",
      ),
    );
  });

  it("net48 is NETFRAMEWORK with the .NET Framework ladder", () => {
    expect(targetFrameworkSymbols("net48").sort()).toEqual(
      split(
        "NETFRAMEWORK;NET48;NET20_OR_GREATER;NET30_OR_GREATER;NET35_OR_GREATER;NET40_OR_GREATER;NET45_OR_GREATER;NET451_OR_GREATER;NET452_OR_GREATER;NET46_OR_GREATER;NET461_OR_GREATER;NET462_OR_GREATER;NET47_OR_GREATER;NET471_OR_GREATER;NET472_OR_GREATER;NET48_OR_GREATER",
      ),
    );
  });

  it("ignores a target platform suffix and an unknown moniker", () => {
    expect(targetFrameworkSymbols("net8.0-windows")).toEqual(targetFrameworkSymbols("net8.0"));
    expect(targetFrameworkSymbols("uap10.0")).toEqual([]);
  });

  it("A-03 OOM DoS: rejects unreasonable major versions in < 5 ms without unbounded allocation", () => {
    for (const crafted of ["net999999999.0", "net100000.0", "net999.0", "net101.0", "netcoreapp999999999.0", "netstandard999999999.0"]) {
      const started = performance.now();
      const symbols = targetFrameworkSymbols(crafted);
      const elapsedMs = performance.now() - started;
      expect(elapsedMs, crafted).toBeLessThan(5);
      expect(symbols.length, crafted).toBeLessThanOrEqual(MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT);
      expect(symbols, crafted).toEqual([]);
    }
    // Reasonable future .NET versions up to net100.0 remain modeled and bounded.
    const maxModeled = targetFrameworkSymbols("net100.0");
    expect(maxModeled).toContain("NET100_0");
    expect(maxModeled).toContain("NET100_0_OR_GREATER");
    expect(maxModeled.length).toBeLessThanOrEqual(MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT);
  });
});

describe("project symbols", () => {
  it("a default project has TRACE, DEBUG and its framework symbols", () => {
    const symbols = resolvePreprocessorSymbols(new Map([["targetframework", "net10.0"]]));
    expect(symbols).toContain("TRACE");
    expect(symbols).toContain("DEBUG");
    expect(symbols).toContain("NET10_0_OR_GREATER");
    expect(symbols).not.toContain("NET48");
    expect([...symbols].sort()).toEqual(symbols);
  });

  it("DefineConstants replaces the SDK's TRACE and drops entries that are not identifiers", () => {
    const symbols = resolvePreprocessorSymbols(new Map([["targetframework", "net10.0"], ["defineconstants", "FOO;BAR, 1BAD;with-dash"]]));
    expect(symbols).toContain("FOO");
    expect(symbols).toContain("BAR");
    expect(symbols).not.toContain("TRACE");
    expect(symbols).not.toContain("1BAD");
    expect(symbols).not.toContain("with-dash");
  });

  it("a project without a target framework still has DEBUG", () => {
    expect(resolvePreprocessorSymbols(new Map())).toEqual(["DEBUG", "TRACE"]);
  });

  it("is bounded", () => {
    const many = Array.from({ length: MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT + 50 }, (_, index) => `S${String(index)}`).join(";");
    expect(resolvePreprocessorSymbols(new Map([["defineconstants", many]])).length).toBe(MAX_PREPROCESSOR_SYMBOLS_PER_PROJECT);
  });
});
