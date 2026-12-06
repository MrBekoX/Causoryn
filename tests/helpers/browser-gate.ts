/**
 * Gate for the real-browser acceptance suites.
 *
 * - A usable Chromium-family browser: the suite runs.
 * - None found: the suite is skipped and the reason is printed once to stderr,
 *   unless `CAUSORYN_REQUIRE_BROWSER=1`, which turns the skip into a failure
 *   (use it in CI jobs that must prove the real-browser gate ran).
 * - `CAUSORYN_BROWSER_PATH` / `CHROME_PATH` set but unusable: always a failure.
 */
import { describe, it } from "vitest";

import { discoverInstalledBrowser } from "./browser-discovery.js";

export interface BrowserGate {
  readonly executable: string | undefined;
  /** Why the suite cannot run (never set together with `executable`). */
  readonly problem: string | undefined;
  /** True when the problem must fail the run instead of skipping. */
  readonly mustFail: boolean;
}

function resolveGate(): BrowserGate {
  const discovery = discoverInstalledBrowser();
  if (discovery.kind === "found") return { executable: discovery.executable, problem: undefined, mustFail: false };
  if (discovery.kind === "invalid-override") {
    return {
      executable: undefined,
      problem: `${discovery.variable}=${discovery.value} is not an absolute path to an existing browser executable`,
      mustFail: true,
    };
  }
  return {
    executable: undefined,
    problem:
      "no Chromium-family browser found (looked for Google Chrome, Microsoft Edge and Chromium in the well-known " +
      "install locations and on PATH); install one or set CAUSORYN_BROWSER_PATH to its absolute path",
    mustFail: process.env["CAUSORYN_REQUIRE_BROWSER"] === "1",
  };
}

export const browserGate: BrowserGate = resolveGate();

let skipReported = false;

/** `describe` that runs only when a browser is available (see the module comment). */
export function describeInBrowser(name: string, suite: (executable: string) => void): void {
  const executable = browserGate.executable;
  if (executable !== undefined) {
    describe(name, () => suite(executable));
    return;
  }
  if (browserGate.mustFail) {
    describe(name, () => {
      it("has a usable browser", () => {
        throw new Error(browserGate.problem);
      });
    });
    return;
  }
  if (!skipReported) {
    skipReported = true;
    process.stderr.write(`[browser-acceptance] suites skipped: ${browserGate.problem ?? "unknown"}\n`);
  }
  describe.skip(name, () => suite(""));
}
