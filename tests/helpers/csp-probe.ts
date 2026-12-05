import { expect } from "vitest";

import type { BrowserPage } from "./cdp-browser.js";

/**
 * Shared CSP probe for the real-browser suites. Call it only after the
 * "nothing was reported" baseline assertions: it deliberately provokes two CSP
 * violations and checks that the browser blocks both and reports them.
 *
 * 1. An inline script that is not the hash-pinned one must not run.
 * 2. The page must not be able to open a connection (`connect-src` falls back
 *    to `default-src 'none'`).
 */
export async function assertInjectionBlocked(page: BrowserPage): Promise<void> {
  const inlineRan = await page.evaluate<boolean>(
    `(() => { const s = document.createElement("script"); s.textContent = "window.__probeInline = true"; document.head.appendChild(s); return window.__probeInline === true; })()`,
  );
  expect(inlineRan).toBe(false);

  const fetchOutcome = await page.evaluate<string>(
    `fetch("http://127.0.0.1:9/probe").then(() => "allowed", () => "blocked")`,
  );
  expect(fetchOutcome).toBe("blocked");

  // The browser delivers the violation reports asynchronously.
  const cspReports = (): string[] =>
    page.problems().filter((entry) => entry.toLowerCase().includes("content security policy"));
  await page.waitUntil(() => cspReports().length >= 2, "two CSP violation reports (inline script, fetch)");
  const reports = cspReports().join(" | ");
  expect(reports).toMatch(/inline script/i);
  expect(reports).toMatch(/connect|fetch/i);
}
