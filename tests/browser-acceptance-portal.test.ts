import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, expect, it } from "vitest";

import type { SnapshotGraph } from "@causoryn/domain";
import { ARCHITECTURE_INTERACTIVE_CSP, writeDocumentation } from "@causoryn/graph";
import { OutputAccessPolicy } from "@causoryn/workspace";

import {
  buildPortalAnnotations,
  buildPortalSnapshot,
  HOSTILE_TITLE,
  PORTAL_TEXTS,
  portalModuleIds,
  type PortalModules,
} from "./helpers/architecture-portal-fixture.js";
import { describeInBrowser } from "./helpers/browser-gate.js";
import { withBrowserPage, type BrowserPage } from "./helpers/cdp-browser.js";
import { assertInjectionBlocked } from "./helpers/csp-probe.js";

/**
 * Gate 10 — real-browser acceptance of the offline interactive architecture
 * portal. The page is produced exactly like `causoryn_export_documentation
 * (format="html", view="interactive")` does it (`writeDocumentation` with an
 * OutputAccessPolicy, then written atomically), opened from a file:// URL in a
 * headless Chrome/Edge/Chromium, and driven with real mouse and keyboard input
 * over the Chrome DevTools Protocol. See CONTRIBUTING.md ("Real-browser acceptance").
 *
 * Interactions the portal promises (docs/prompting-and-architecture-portals.md:
 * "pan/zoom, live search, evidence drawer, hash-pinned CSP") plus the filters,
 * tabs, guided-tour/flow jump buttons and theme toggle of the generated page.
 *
 * Every workspace-derived value in the fixture is hostile (see the fixture), so
 * each interaction that renders one also proves it stays inert text.
 */

interface PortalNodeState {
  readonly id: string;
  readonly dimmed: boolean;
  readonly selected: boolean;
  readonly language: string;
  readonly test: boolean;
  readonly cycle: boolean;
}

const NODE_STATES = `[...document.querySelectorAll(".arch-node")].map((el) => ({
  id: el.getAttribute("data-module-id"),
  dimmed: el.classList.contains("is-dimmed"),
  selected: el.classList.contains("is-selected"),
  language: el.getAttribute("data-language"),
  test: el.getAttribute("data-test") === "true",
  cycle: el.getAttribute("data-cycle") === "true",
}))`;

let workDir = "";
let portalPath = "";
let portalUrl = "";
let portalHtml = "";
let snapshot: SnapshotGraph;
let ids: PortalModules;

const nodeStates = (page: BrowserPage): Promise<PortalNodeState[]> => page.evaluate(NODE_STATES);
const moduleSelector = (id: string): string => `.arch-node[data-module-id=${JSON.stringify(id)}]`;
const inspectorHeading = (page: BrowserPage): Promise<string> =>
  page.evaluate(`document.querySelector("#causoryn-inspector h2")?.textContent ?? ""`);
const moduleLabel = (page: BrowserPage, id: string): Promise<string> =>
  page.evaluate(
    `JSON.parse(document.getElementById("causoryn-portal-data").textContent).modules.find((m) => m.id === ${JSON.stringify(id)}).label`,
  );
const inspectorText = (page: BrowserPage): Promise<string> =>
  page.evaluate(`document.getElementById("causoryn-inspector").textContent`);

/**
 * Nothing hostile ran or was created: none of the payload handlers fired, the
 * page has no image/handler-bearing element and no extra script, no console or
 * CSP problem was reported and the page still made its single document request.
 */
async function assertInert(page: BrowserPage): Promise<void> {
  expect(await page.evaluate<string[]>(`["__x1", "__x2", "__x3"].filter((name) => name in window)`)).toEqual([]);
  expect(await page.evaluate<number>(`document.querySelectorAll("img, [onerror], [onmouseover]").length`)).toBe(0);
  expect(await page.evaluate<number>(`document.querySelectorAll("script").length`)).toBe(2);
  expect(page.problems()).toEqual([]);
  expect(page.requests()).toHaveLength(1);
}

beforeAll(() => {
  workDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-portal-browser-"));
  snapshot = buildPortalSnapshot();
  ids = portalModuleIds(snapshot);
  const written = writeDocumentation(
    {
      snapshot,
      format: "html",
      view: "interactive",
      outputDir: workDir,
      annotations: buildPortalAnnotations(snapshot),
    },
    OutputAccessPolicy.create([workDir]),
  );
  portalPath = written.path;
  portalUrl = pathToFileURL(portalPath).href;
  portalHtml = readFileSync(portalPath, "utf8");
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describeInBrowser("real browser — interactive architecture portal", (executable) => {
  const open = (body: (page: BrowserPage) => Promise<void>): Promise<void> =>
    withBrowserPage({ executable, url: portalUrl }, body);

  it("loads offline: a single document request, no console/CSP/JS problems, and the CSP blocks injected code and network access", async () => {
    // The CSP pinned in the file is the hash of the one script that really ships.
    const inlineScript = /<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(portalHtml)?.[1];
    expect(inlineScript, "interactive script block").toBeDefined();
    const scriptHash = createHash("sha256").update(inlineScript ?? "", "utf8").digest("base64");
    expect(ARCHITECTURE_INTERACTIVE_CSP).toContain(`script-src 'sha256-${scriptHash}'`);

    await open(async (page) => {
      // Baseline: before any probe the page made exactly one request (itself) and reported nothing.
      const requests = page.requests();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.type).toBe("Document");
      expect(new URL(requests[0]?.url ?? "").protocol).toBe("file:");
      expect(page.problems()).toEqual([]);

      // The hash-pinned script ran (it fits the canvas), the page title is inert text,
      // and the hostile title did not open an extra script element.
      expect(await page.evaluate<string>(`document.getElementById("causoryn-stage-inner").style.transform`)).toMatch(
        /^translate\(.+\) scale\(/,
      );
      expect(await page.evaluate<string>("document.title")).toBe(HOSTILE_TITLE);
      expect(await page.evaluate<unknown>("window.__injected")).toBeUndefined();
      expect(await page.evaluate<number>(`document.querySelectorAll("script").length`)).toBe(2);
      expect(
        await page.evaluate<string>(`document.querySelector('meta[http-equiv="Content-Security-Policy"]').content`),
      ).toBe(ARCHITECTURE_INTERACTIVE_CSP);
      expect(ARCHITECTURE_INTERACTIVE_CSP).toContain("default-src 'none'");
      expect(ARCHITECTURE_INTERACTIVE_CSP).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);

      // The hostile title, summary and labels were rendered as text only.
      expect(await page.evaluate<string[]>(`["__x1", "__x2", "__x3"].filter((name) => name in window)`)).toEqual([]);
      expect(await page.evaluate<number>(`document.querySelectorAll("img, [onerror], [onmouseover]").length`)).toBe(0);

      // An unpinned inline script and a network connection are both blocked and reported.
      await assertInjectionBlocked(page);
    });
  }, 90_000);

  it("search and filters dim exactly the modules that do not match", async () => {
    await open(async (page) => {
      const initial = await nodeStates(page);
      expect(initial.length).toBeGreaterThanOrEqual(5);
      expect(initial.every((n) => !n.dimmed)).toBe(true);

      // Live search (real typing): only the persistence module matches.
      await page.typeKeys("#causoryn-search", "persistence");
      await page.waitFor(
        `${NODE_STATES}.filter((n) => !n.dimmed).length === 1`,
        "search to leave one module undimmed",
      );
      const searched = await nodeStates(page);
      expect(searched.filter((n) => !n.dimmed).map((n) => n.id)).toEqual([ids.persistence]);
      await page.typeKeys("#causoryn-search", "-no-such-module");
      await page.waitFor(`${NODE_STATES}.every((n) => n.dimmed)`, "a non-matching query to dim every module");
      await page.clearText("#causoryn-search");
      await page.waitFor(`${NODE_STATES}.every((n) => !n.dimmed)`, "clearing the search to restore every module");

      // The hostile directory name is searchable like any other text, and stays inert.
      await page.typeKeys("#causoryn-search", "orders-");
      await page.waitFor(
        `${NODE_STATES}.filter((n) => !n.dimmed).some((n) => n.id === ${JSON.stringify(ids.orders)})`,
        "searching the hostile directory name to keep the orders module",
      );
      await page.clearText("#causoryn-search");
      await page.waitFor(`${NODE_STATES}.every((n) => !n.dimmed)`, "clearing the search again");

      // Language filter, driven like a user does: focus the select and type the start of the
      // option's label (type-ahead). Typing is the one keyboard path every platform's Chrome
      // handles the same on a closed <select>; arrow keys open the popup on macOS instead of
      // changing the value. Each choice must fire a real `change` event.
      await page.evaluate<unknown>(
        `(() => { window.__langChanges = 0; document.getElementById("causoryn-lang-filter").addEventListener("change", () => { window.__langChanges += 1; }); })()`,
      );
      const languageValue = (): Promise<string> =>
        page.evaluate(`document.getElementById("causoryn-lang-filter").value`);
      const changeEvents = (): Promise<number> => page.evaluate(`window.__langChanges`);
      const chooseLanguage = async (typed: string, expectedValue: string): Promise<void> => {
        // Leaving the select ends its type-ahead session, so earlier letters never join this prefix.
        await page.evaluate<unknown>(`document.activeElement instanceof HTMLElement && document.activeElement.blur()`);
        const before = await changeEvents();
        await page.typeKeys("#causoryn-lang-filter", typed);
        expect(await languageValue()).toBe(expectedValue);
        expect(await changeEvents()).toBe(before + 1);
      };
      expect(await languageValue()).toBe("");
      await chooseLanguage("py", "python");
      await page.waitFor(`${NODE_STATES}.some((n) => n.dimmed)`, "the language filter to dim the other modules");
      const python = await nodeStates(page);
      expect(python.filter((n) => !n.dimmed).every((n) => n.language === "python")).toBe(true);
      expect(python.filter((n) => !n.dimmed).length).toBeGreaterThan(0);
      expect(python.filter((n) => n.dimmed).length).toBeGreaterThan(0);
      // ... and back to "all languages" (the first option, labelled "All languages").
      await chooseLanguage("All", "");
      await page.waitFor(`${NODE_STATES}.every((n) => !n.dimmed)`, "the language filter to be cleared");

      // Cycles only (real click): the modules that sit on the dependency cycle stay.
      await page.click("#causoryn-cycle-only");
      const cycles = await nodeStates(page);
      expect(cycles.some((n) => n.cycle)).toBe(true);
      expect(cycles.map((n) => [n.id, !n.dimmed])).toEqual(cycles.map((n) => [n.id, n.cycle]));
      await page.click("#causoryn-cycle-only");

      // Hide tests (real click): only the test module is dimmed.
      await page.click("#causoryn-hide-tests");
      const noTests = await nodeStates(page);
      expect(noTests.some((n) => n.test)).toBe(true);
      expect(noTests.map((n) => [n.id, n.dimmed])).toEqual(noTests.map((n) => [n.id, n.test]));
      await page.click("#causoryn-hide-tests");
      expect((await nodeStates(page)).every((n) => !n.dimmed)).toBe(true);

      await assertInert(page);
    });
  }, 90_000);

  it("selecting a module or an edge opens the evidence inspector and navigates between neighbours", async () => {
    await open(async (page) => {
      // Click a module: inspector shows summary, symbols and source-span evidence.
      await page.click(moduleSelector(ids.orders));
      const ordersLabel = await moduleLabel(page, ids.orders);
      expect(ordersLabel).toContain(PORTAL_TEXTS.ordersDir);
      expect(await inspectorHeading(page)).toBe(ordersLabel);
      // The module note, the symbol, the evidence path and the evidence rationale are
      // all hostile workspace/annotation text: they must appear literally, as text.
      const ordersInspector = await inspectorText(page);
      expect(ordersInspector).toContain(PORTAL_TEXTS.ordersNote);
      expect(ordersInspector).toContain(PORTAL_TEXTS.symbolName);
      expect(ordersInspector).toMatch(/Source-Span Evidence \([1-9]/);
      expect(ordersInspector).toContain(PORTAL_TEXTS.ordersFile);
      expect(ordersInspector).toContain(PORTAL_TEXTS.evidenceRationale);
      expect(await page.evaluate<number>(`document.querySelectorAll("#causoryn-inspector img").length`)).toBe(0);
      const selected = (await nodeStates(page)).filter((n) => n.selected).map((n) => n.id);
      expect(selected).toEqual([ids.orders]);
      await assertInert(page);

      // Connected-module button: jump to the neighbour (1-hop navigation).
      await page.click(`#causoryn-inspector button.ctrl-btn`);
      const afterJump = (await nodeStates(page)).filter((n) => n.selected).map((n) => n.id);
      expect(afterJump).toHaveLength(1);
      expect(afterJump[0]).not.toBe(ids.orders);
      expect(await inspectorHeading(page)).toBe(await moduleLabel(page, afterJump[0] ?? ""));

      // Keyboard: Enter on a focused module selects it (the hostile orders module as well).
      await page.pressKey(moduleSelector(ids.api), "Enter");
      expect(await inspectorHeading(page)).toBe(await moduleLabel(page, ids.api));
      await page.pressKey(moduleSelector(ids.orders), "Enter");
      expect(await inspectorHeading(page)).toBe(ordersLabel);
      expect(await inspectorText(page)).toContain(PORTAL_TEXTS.ordersNote);

      // Edge selection: shows direction (hostile module labels), weight and resolution.
      await page.click(`.arch-edge[data-from=${JSON.stringify(ids.api)}][data-to=${JSON.stringify(ids.orders)}] .edge-pill`);
      const edgeHeading = await inspectorHeading(page);
      expect(edgeHeading).toBe(`${await moduleLabel(page, ids.api)} → ${ordersLabel}`);
      expect(await inspectorText(page)).toMatch(/Weight: \d+ · Resolution: (verified|heuristic|unresolved)/);
      await assertInert(page);

      // Reset Selection button leaves nothing selected.
      await page.click(moduleSelector(ids.orders));
      await page.click(`#causoryn-inspector button.ctrl-btn[type="button"]:last-of-type`);
      expect((await nodeStates(page)).some((n) => n.selected)).toBe(false);

      await assertInert(page);
    });
  }, 90_000);

  it("tabs, the guided tour and the annotated flows navigate back into the map", async () => {
    await open(async (page) => {
      const display = (selector: string): Promise<string> =>
        page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).display`);
      expect(await display("#panel-map")).not.toBe("none");
      expect(await display("#panel-flows")).toBe("none");

      await page.click('label[for="tab-flows"]');
      expect(await display("#panel-flows")).not.toBe("none");
      expect(await display("#panel-map")).toBe("none");
      const flowsText = await page.evaluate<string>(`document.getElementById("panel-flows").textContent`);
      expect(flowsText).toContain("Onboarding Guided Tour (2 steps)");
      expect(flowsText).toContain("Annotated Business Flows");
      // Annotation texts (flow title, step label, tour title and explanation) are hostile: literal text only.
      expect(flowsText).toContain(PORTAL_TEXTS.flowTitle);
      expect(flowsText).toContain(PORTAL_TEXTS.flowStepLabel);
      expect(flowsText).toContain(PORTAL_TEXTS.tourTitle);
      expect(flowsText).toContain(PORTAL_TEXTS.tourExplanation);
      await assertInert(page);

      // Guided-tour stop 2 (the hostile orders module) jumps there and the inspector renders it.
      await page.click(`#panel-flows .step-list [data-jump-module=${JSON.stringify(ids.orders)}]`);
      expect(await display("#panel-map")).not.toBe("none");
      expect(await inspectorHeading(page)).toBe(await moduleLabel(page, ids.orders));
      expect(await inspectorText(page)).toContain(PORTAL_TEXTS.ordersNote);
      await assertInert(page);
      await page.click('label[for="tab-flows"]');

      // Guided-tour stop 1 jumps to the API module on the map.
      await page.click(`#panel-flows .step-list [data-jump-module=${JSON.stringify(ids.api)}]`);
      expect(await display("#panel-map")).not.toBe("none");
      expect(await inspectorHeading(page)).toBe(await moduleLabel(page, ids.api));
      expect((await nodeStates(page)).filter((n) => n.selected).map((n) => n.id)).toEqual([ids.api]);

      // A flow step jumps to its module as well.
      await page.click('label[for="tab-flows"]');
      await page.click(`#panel-flows table [data-jump-module=${JSON.stringify(ids.persistence)}]`);
      expect(await inspectorHeading(page)).toBe(await moduleLabel(page, ids.persistence));

      // The remaining tabs switch.
      for (const tab of ["modules", "risks", "mermaid"]) {
        await page.click(`label[for="tab-${tab}"]`);
        expect(await display(`#panel-${tab}`)).not.toBe("none");
      }
      expect(await page.evaluate<string>(`document.getElementById("causoryn-mmd-source").textContent`)).toContain(
        "flowchart",
      );

      await assertInert(page);
    });
  }, 90_000);

  it("zoom buttons, mouse wheel, drag-to-pan and the light/dark toggle work", async () => {
    await open(async (page) => {
      const transform = (): Promise<{ scale: number; x: number; y: number }> =>
        page.evaluate(
          `(() => { const m = /translate\\((-?\\d+)px,\\s*(-?\\d+)px\\) scale\\(([\\d.]+)\\)/.exec(document.getElementById("causoryn-stage-inner").style.transform); return { x: Number(m[1]), y: Number(m[2]), scale: Number(m[3]) }; })()`,
        );
      const fitted = await transform();

      await page.click("#causoryn-zoom-in");
      const zoomedIn = await transform();
      expect(zoomedIn.scale).toBeGreaterThan(fitted.scale);
      await page.click("#causoryn-zoom-out");
      await page.click("#causoryn-zoom-out");
      expect((await transform()).scale).toBeLessThan(fitted.scale);

      await page.click("#causoryn-zoom-fit");
      expect(await transform()).toEqual(fitted);

      await page.wheel("#causoryn-stage", -120);
      expect((await transform()).scale).toBeGreaterThan(fitted.scale);
      await page.click("#causoryn-zoom-fit");

      await page.dragBy("#causoryn-stage", 6, 40, 25);
      const panned = await transform();
      expect(panned.x - fitted.x).toBe(40);
      expect(panned.y - fitted.y).toBe(25);

      const background = (): Promise<string> =>
        page.evaluate(`getComputedStyle(document.querySelector(".portal-shell")).backgroundColor`);
      const dark = await background();
      await page.click('label[for="theme-light"]');
      expect(await page.evaluate<boolean>(`document.getElementById("theme-light").checked`)).toBe(true);
      expect(await background()).not.toBe(dark);

      await assertInert(page);
    });
  }, 90_000);
});
