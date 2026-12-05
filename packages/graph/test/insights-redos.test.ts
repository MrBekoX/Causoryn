import { describe, expect, it } from "vitest";

import { lastIdentifier, simpleName } from "../src/insights-graph-shared.js";
import { parseManifests } from "../src/insights-manifest-parse.js";

/**
 * Fix round 3 (CodeQL js/polynomial-redos): `simpleName`, `lastIdentifier` and the go.mod
 * comment handling must be linear. The hostile inputs are ~100k characters; the unfixed
 * regexes need seconds to minutes, the linear scans a few milliseconds, so the 200 ms bound
 * is far from both.
 */

const HOSTILE = 100_000;
const BOUND_MS = 200;

function timed<T>(run: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = run();
  return { value, ms: performance.now() - start };
}

describe("simpleName is linear", () => {
  it("handles many identifier characters that do not end the string", () => {
    const { ms } = timed(() => simpleName(`${"$".repeat(HOSTILE)}!`));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("handles many identifier characters followed by whitespace and a stray character", () => {
    const { ms } = timed(() => simpleName(`${"a".repeat(HOSTILE)} ;`));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it.each([
    ["A.b", "b"],
    ["ns::f", "f"],
    ["plain", "plain"],
    ["Owner.member  ", "member"],
    ["a.\t$dollar_1\n", "$dollar_1"],
    ["Ünï.çödé", "çödé"],
    ["x.日本語", "日本語"],
    ["x.\u{1D49C}bc", "\u{1D49C}bc"],
    ["foo(", "foo("],
    ["a.b!", "a.b!"],
    ["", ""],
    ["   ", "   "],
    ["$", "$"],
  ])("keeps behaviour for %j", (input, expected) => {
    expect(simpleName(input)).toBe(expected);
  });
});

describe("lastIdentifier is linear", () => {
  it("handles many non-identifier characters followed by an identifier character", () => {
    const { ms } = timed(() => lastIdentifier(`${"#".repeat(HOSTILE)}a`));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("handles many non-identifier characters around a name", () => {
    const { ms } = timed(() => lastIdentifier(`name${"( ".repeat(HOSTILE / 2)}`));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it.each([
    ["bus.handleEvent(", "handleEvent"],
    ["ns::fn  (", "fn"],
    ["plain", "plain"],
    ["a.b.c)", "c"],
    ["foo.$bar_9 ;", "$bar_9"],
    ["x.çödé()", "çödé"],
    ["((", ""],
    ["", ""],
    ["#a", "a"],
  ])("keeps behaviour for %j", (input, expected) => {
    expect(lastIdentifier(input)).toBe(expected);
  });
});

describe("go.mod comment handling is linear", () => {
  const goMod = (body: string): string => `module example.com/app\n\n${body}\n`;

  it("handles a line with 50000 // markers followed by a character that stops the comment match", () => {
    const content = goMod(`require github.com/a/b v1.0.0 ${"//".repeat(50_000)} x`);
    const { ms } = timed(() => parseManifests([{ relativePath: "go.mod", content }]));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("handles many // markers followed by whitespace and no 'indirect'", () => {
    const content = goMod(`require github.com/a/b v1.0.0 ${"// ".repeat(50_000)}x`);
    const { ms } = timed(() => parseManifests([{ relativePath: "go.mod", content }]));
    expect(ms).toBeLessThan(BOUND_MS);
  });

  it("keeps reading requirements, comments and the indirect marker", () => {
    const content = goMod(
      [
        "require github.com/direct/mod v1.2.3 // a note",
        "require (",
        "\tgithub.com/block/one v0.1.0",
        "\tgithub.com/block/two v0.2.0 // indirect",
        "\t// github.com/commented/out v9.9.9",
        "\tgithub.com/spaced/three v0.3.0 //   indirect",
        ")",
      ].join("\n"),
    );
    const manifest = parseManifests([{ relativePath: "go.mod", content }]).manifests[0];
    expect(manifest?.dependencies).toEqual([
      { name: "github.com/direct/mod", section: "dependencies", spec: "v1.2.3" },
      { name: "github.com/block/one", section: "dependencies", spec: "v0.1.0" },
      { name: "github.com/block/two", section: "indirect", spec: "v0.2.0" },
      { name: "github.com/spaced/three", section: "indirect", spec: "v0.3.0" },
    ]);
  });
});
