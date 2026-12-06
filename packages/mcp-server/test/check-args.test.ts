import { describe, expect, it } from "vitest";

import { CheckUsageError, CHECK_USAGE, parseCheckArgs } from "../src/check/check-args.js";

/**
 * `causoryn check` argument grammar (WP9-check, feature gap D16). Pure parser: every
 * invalid combination is rejected before any file, git or index work starts.
 */

function expectUsageError(argv: readonly string[], fragment: string): void {
  let caught: unknown;
  try {
    parseCheckArgs(argv);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected a usage error for ${JSON.stringify(argv)}`).toBeInstanceOf(CheckUsageError);
  expect((caught as CheckUsageError).message).toContain(fragment);
}

describe("parseCheckArgs: defaults and values", () => {
  it("uses the current directory, text format and the error threshold by default", () => {
    expect(parseCheckArgs([])).toEqual({
      workspace: ".",
      format: "text",
      failOn: "error",
      insights: [],
      contracts: [],
      help: false,
    });
  });

  it("accepts one positional workspace path", () => {
    expect(parseCheckArgs(["some/dir"]).workspace).toBe("some/dir");
  });

  it("reads every flag, in the spaced and in the --flag=value form", () => {
    const spaced = parseCheckArgs([
      "--base",
      "origin/main",
      "--format",
      "sarif",
      "--output",
      "out.sarif",
      "--fail-on",
      "warning",
      "--checks",
      "architecture,contracts",
      "--insights",
      "dead-code,dependencies",
      "--contract",
      "api/a.yaml",
      "--contract",
      "api/b.yaml",
    ]);
    const joined = parseCheckArgs([
      "--base=origin/main",
      "--format=sarif",
      "--output=out.sarif",
      "--fail-on=warning",
      "--checks=architecture,contracts",
      "--insights=dead-code,dependencies",
      "--contract=api/a.yaml",
      "--contract=api/b.yaml",
    ]);
    expect(joined).toEqual(spaced);
    expect(spaced).toEqual({
      workspace: ".",
      base: "origin/main",
      format: "sarif",
      output: "out.sarif",
      failOn: "warning",
      checks: ["architecture", "contracts"],
      insights: ["dead-code", "dependencies"],
      contracts: ["api/a.yaml", "api/b.yaml"],
      help: false,
    });
  });

  it("de-duplicates and sorts list values so the order of the command line does not matter", () => {
    const parsed = parseCheckArgs(["--insights", "dependencies,dead-code,dead-code"]);
    expect(parsed.insights).toEqual(["dead-code", "dependencies"]);
  });

  it("recognises --help and -h without any other requirement", () => {
    expect(parseCheckArgs(["--help"]).help).toBe(true);
    expect(parseCheckArgs(["-h"]).help).toBe(true);
    expect(CHECK_USAGE).toContain("causoryn check");
    expect(CHECK_USAGE).toContain("--fail-on");
  });

  it("allows --fail-on none, note and error", () => {
    for (const level of ["none", "note", "warning", "error"] as const) {
      expect(parseCheckArgs(["--fail-on", level]).failOn).toBe(level);
    }
  });
});

describe("parseCheckArgs: rejections", () => {
  it("rejects unknown flags and short flags other than -h", () => {
    expectUsageError(["--bogus"], "unknown option");
    expectUsageError(["-x"], "unknown option");
  });

  it("rejects a flag without a value, or whose value looks like another flag", () => {
    expectUsageError(["--base"], "requires a value");
    expectUsageError(["--format", "--output", "x"], "requires a value");
    expectUsageError(["--base="], "requires a value");
  });

  it("rejects values outside the allowed sets", () => {
    expectUsageError(["--format", "xml"], "--format must be one of");
    expectUsageError(["--fail-on", "fatal"], "--fail-on must be one of");
    expectUsageError(["--checks", "graph-diff"], "--checks must be a comma-separated list");
    expectUsageError(["--insights", "dead-code,magic"], "--insights must be a comma-separated list");
    expectUsageError(["--checks", ""], "requires a value");
  });

  it("rejects a flag given twice, except --contract", () => {
    expectUsageError(["--format", "text", "--format", "json"], "given more than once");
    expectUsageError(["--base", "a", "--base", "b"], "given more than once");
    expect(parseCheckArgs(["--base", "a", "--contract", "x.yaml", "--contract", "y.yaml"]).contracts).toEqual([
      "x.yaml",
      "y.yaml",
    ]);
  });

  it("rejects a second positional argument", () => {
    expectUsageError(["one", "two"], "at most one workspace path");
  });

  it("rejects NUL bytes in any argument", () => {
    expectUsageError(["--base", "a\0b"], "NUL");
    expectUsageError(["dir\0"], "NUL");
  });

  it("rejects an over-long --base and a --base that starts with a dash", () => {
    expectUsageError(["--base", "a".repeat(201)], "--base is longer than 200 characters");
    expectUsageError(["--base=-evil"], "--base must not start with a dash");
  });

  it("rejects --contract paths that are absolute, climb out of the workspace or are over-long", () => {
    expectUsageError(["--base", "a", "--contract", "/etc/passwd"], "workspace-relative");
    expectUsageError(["--base", "a", "--contract", "C:\\spec.yaml"], "workspace-relative");
    expectUsageError(["--base", "a", "--contract", "../spec.yaml"], "workspace-relative");
    expectUsageError(["--base", "a", "--contract", "api\\..\\..\\spec.yaml"], "workspace-relative");
    expectUsageError(["--base", "a", "--contract", `${"a/".repeat(600)}x.yaml`], "longer than 1024");
  });

  it("rejects more than 50 --contract files", () => {
    const argv = ["--base", "a"];
    for (let index = 0; index < 51; index += 1) argv.push("--contract", `api/spec-${String(index)}.yaml`);
    expectUsageError(argv, "at most 50");
  });

  it("requires --base for --contract and a --contract for an explicit contracts check", () => {
    expectUsageError(["--contract", "api/a.yaml"], "--contract requires --base");
    expectUsageError(["--checks", "contracts", "--base", "a"], "contracts check needs at least one --contract");
    expect(parseCheckArgs(["--checks", "architecture"]).checks).toEqual(["architecture"]);
  });

  it("rejects an empty --output value and an --output with a NUL byte", () => {
    expectUsageError(["--output", ""], "requires a value");
    expectUsageError(["--output", "x\0y"], "NUL");
  });

  it("rejects an --output that starts with a dash, including a bare dash (never stdout, never a flag-like file)", () => {
    expectUsageError(["--output", "-"], "--output must not start with a dash");
    expectUsageError(["--output", "-report.sarif"], "--output must not start with a dash");
    expectUsageError(["--output=-"], "--output must not start with a dash");
    expect(parseCheckArgs(["--output", "./-report.sarif"]).output).toBe("./-report.sarif");
  });
});
