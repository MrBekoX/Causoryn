/**
 * Starts a throwaway headless Chromium-family browser and drives one page over
 * the Chrome DevTools Protocol, for the real-browser acceptance tests.
 *
 * Safety properties (see CONTRIBUTING.md, "Real-browser acceptance"):
 * - The browser is started from an absolute executable path with an argv array
 *   and `shell: false`; the working directory is the OS temp directory.
 * - The environment is an allowlist copy, not the whole parent environment.
 * - The profile is a fresh directory under `os.tmpdir()`; it is removed, and
 *   the browser (process tree) is stopped, in every path, including failures
 *   and timeouts.
 * - `--host-resolver-rules=MAP * ~NOTFOUND` makes every host name unresolvable,
 *   so even a page that tried to reach the network could not; the tests also
 *   assert from the DevTools Network domain that no such request is attempted.
 * - DevTools is reached over `--remote-debugging-pipe` (inherited file
 *   descriptors 3 and 4): no TCP port is opened, so no other local process can
 *   attach to the browser, and the browser exits by itself when this process
 *   dies, even without any cleanup code running.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

import { CdpConnection, type CdpEvent, type CdpParams } from "./cdp-connection.js";
import { asRecord, sleep } from "./test-utils.js";

export interface NetworkRequestRecord {
  readonly url: string;
  readonly type: string;
}

export interface BrowserPage {
  /** Every network request the page started (documents, scripts, fetches, WebSockets). */
  requests(): readonly NetworkRequestRecord[];
  /** Console errors/warnings, log-domain errors/warnings (CSP violations), uncaught exceptions, failed loads, dialogs. */
  problems(): readonly string[];
  evaluate<T>(expression: string): Promise<T>;
  /** Polls an in-page expression until it is exactly `true`. */
  waitFor(expression: string, description: string, timeoutMs?: number): Promise<void>;
  /** Polls a test-side predicate (for example over `problems()` or `requests()`). */
  waitUntil(predicate: () => boolean, description: string, timeoutMs?: number): Promise<void>;
  /** Real mouse click at the centre of the first element matching `selector`. */
  click(selector: string): Promise<void>;
  /**
   * Focuses the element and types `text` with real key events (keyDown with text, keyUp per
   * character), so key handlers, `input` events and type-ahead on a `<select>` all fire.
   */
  typeKeys(selector: string, text: string): Promise<void>;
  /** Focuses the element, then sends a real key press (keydown + keyup). */
  pressKey(selector: string, key: PressableKey): Promise<void>;
  /** Selects all text of an input and deletes it with a real Backspace. */
  clearText(selector: string): Promise<void>;
  /** Real mouse-wheel event over the centre of the element (negative deltaY zooms in the portal). */
  wheel(selector: string, deltaY: number): Promise<void>;
  /** Real mouse drag that starts `offset` pixels inside the element's top-left corner. */
  dragBy(selector: string, offset: number, dx: number, dy: number): Promise<void>;
}

export interface WithBrowserPageOptions {
  readonly executable: string;
  readonly url: string;
  readonly viewport?: { readonly width: number; readonly height: number };
}

const ENV_ALLOWLIST = [
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "LANG",
  "LC_ALL",
  "XDG_RUNTIME_DIR",
] as const;

const KEY_DETAILS = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  " ": { code: "Space", keyCode: 32, text: " " },
  Backspace: { code: "Backspace", keyCode: 8, text: "" },
} as const;

export type PressableKey = keyof typeof KEY_DETAILS;

/** Windows virtual-key codes for the punctuation the tests type (letters and digits use their char codes). */
const PUNCTUATION_KEY_CODES: Readonly<Record<string, number>> = { "-": 189, ".": 190, "/": 191 };

function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

function sandboxFlags(): string[] {
  if (process.platform !== "linux") return [];
  const unprivilegedUserNamespacesUnavailable =
    process.env["CI"] === "true" ||
    process.env["CAUSORYN_BROWSER_NO_SANDBOX"] === "1" ||
    process.getuid?.() === 0;
  // GitHub-hosted Linux runners and containers cannot create the user namespaces
  // Chromium's sandbox needs; the page under test is a locally generated file.
  return unprivilegedUserNamespacesUnavailable ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
}

function browserArgs(profileDir: string, viewport: { width: number; height: number }): string[] {
  return [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-gpu",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    `--window-size=${String(viewport.width)},${String(viewport.height)}`,
    ...sandboxFlags(),
    "about:blank",
  ];
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    const systemRoot = process.env["SystemRoot"] ?? process.env["windir"] ?? "";
    spawnSync(path.win32.join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function describeConsoleArgs(params: CdpParams): string {
  const args = Array.isArray(params["args"]) ? params["args"] : [];
  return args
    .map((arg) => {
      const record = arg as { value?: unknown; description?: unknown };
      return typeof record.value === "string" ? record.value : String(record.description ?? record.value);
    })
    .join(" ");
}

class Page implements BrowserPage {
  private readonly requestLog: NetworkRequestRecord[] = [];
  private readonly problemLog: string[] = [];

  constructor(
    private readonly connection: CdpConnection,
    private readonly sessionId: string,
  ) {
    connection.onEvent((event) => this.record(event));
  }

  requests(): readonly NetworkRequestRecord[] {
    return [...this.requestLog];
  }

  problems(): readonly string[] {
    return [...this.problemLog];
  }

  command(method: string, params: CdpParams = {}): Promise<CdpParams> {
    return this.connection.send(method, params, this.sessionId);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.command("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const exception = asRecord(result["exceptionDetails"]);
    if (Object.keys(exception).length > 0) {
      const description = asRecord(exception["exception"])["description"];
      throw new Error(`evaluate failed: ${String(description ?? exception["text"])}\n${expression}`);
    }
    return asRecord(result["result"])["value"] as T;
  }

  async waitFor(expression: string, description: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await this.evaluate<unknown>(expression)) === true) return;
      await sleep(40);
    }
    throw new Error(`timed out after ${String(timeoutMs)} ms waiting for: ${description}`);
  }

  async waitUntil(predicate: () => boolean, description: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await sleep(40);
    }
    throw new Error(`timed out after ${String(timeoutMs)} ms waiting for: ${description}`);
  }

  async click(selector: string): Promise<void> {
    // The centre of an element's bounding box is not always on the element: an SVG group
    // whose text overflows its box has a box centre in the gap next to it, and fixed
    // overlays can cover part of it. Like a user, pick a point of the box that really
    // belongs to the element: the centre first, then points ordered by distance from it.
    const probe = await this.evaluate<{ x: number; y: number } | { blockedBy: string } | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        const fractions = [0.5, 0.35, 0.65, 0.2, 0.8, 0.08, 0.92];
        const candidates = [];
        for (const fx of fractions) for (const fy of fractions) candidates.push([fx, fy]);
        candidates.sort((a, b) => Math.hypot(a[0] - 0.5, a[1] - 0.5) - Math.hypot(b[0] - 0.5, b[1] - 0.5));
        const inView = (x, y) => x >= 0 && y >= 0 && x < window.innerWidth && y < window.innerHeight;
        for (const [fx, fy] of candidates) {
          const x = r.left + r.width * fx;
          const y = r.top + r.height * fy;
          if (!inView(x, y)) continue;
          const top = document.elementFromPoint(x, y);
          if (top !== null && (el === top || el.contains(top))) return { x, y };
        }
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const at = inView(cx, cy) ? document.elementFromPoint(cx, cy) : null;
        const describe = at === null ? "nothing (centre outside the viewport)" : at.tagName + (at.id ? "#" + at.id : "") + (at.getAttribute("class") ? "." + at.getAttribute("class") : "");
        return { blockedBy: describe + "; box " + [r.left, r.top, r.width, r.height].map(Math.round).join(",") };
      })()`,
    );
    if (probe === null) throw new Error(`click: no element matches ${selector}`);
    if ("blockedBy" in probe) {
      throw new Error(`click: no point of ${selector} is exposed; at its centre there is ${probe.blockedBy}`);
    }
    const point = probe;
    const base = { x: point.x, y: point.y, button: "left", clickCount: 1 };
    await this.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await this.command("Input.dispatchMouseEvent", { ...base, type: "mousePressed" });
    await this.command("Input.dispatchMouseEvent", { ...base, type: "mouseReleased" });
  }

  async typeKeys(selector: string, text: string): Promise<void> {
    await this.focus(selector);
    for (const character of text) {
      const base = {
        key: character,
        code: /^[a-z]$/i.test(character) ? `Key${character.toUpperCase()}` : "",
        windowsVirtualKeyCode: PUNCTUATION_KEY_CODES[character] ?? character.toUpperCase().charCodeAt(0),
      };
      await this.command("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: character });
      await this.command("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
    }
  }

  async pressKey(selector: string, key: PressableKey): Promise<void> {
    await this.focus(selector);
    const details = KEY_DETAILS[key];
    const base = { key, code: details.code, windowsVirtualKeyCode: details.keyCode };
    await this.command("Input.dispatchKeyEvent", {
      ...base,
      type: details.text.length > 0 ? "keyDown" : "rawKeyDown",
      ...(details.text.length > 0 ? { text: details.text } : {}),
    });
    await this.command("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  async clearText(selector: string): Promise<void> {
    await this.focus(selector);
    await this.evaluate<unknown>(`document.querySelector(${JSON.stringify(selector)}).select()`);
    await this.pressKey(selector, "Backspace");
  }

  async wheel(selector: string, deltaY: number): Promise<void> {
    const point = await this.pointIn(selector, 0.5, 0.5);
    await this.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await this.command("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: point.x,
      y: point.y,
      deltaX: 0,
      deltaY,
    });
  }

  async dragBy(selector: string, offset: number, dx: number, dy: number): Promise<void> {
    const start = await this.pointIn(selector, 0, 0, offset);
    const base = { button: "left", clickCount: 1 };
    await this.command("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x, y: start.y });
    await this.command("Input.dispatchMouseEvent", { ...base, type: "mousePressed", x: start.x, y: start.y });
    await this.command("Input.dispatchMouseEvent", { ...base, type: "mouseMoved", x: start.x + dx, y: start.y + dy });
    await this.command("Input.dispatchMouseEvent", { ...base, type: "mouseReleased", x: start.x + dx, y: start.y + dy });
  }

  private async pointIn(selector: string, fx: number, fy: number, inset = 0): Promise<{ x: number; y: number }> {
    const point = await this.evaluate<{ x: number; y: number } | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width * ${String(fx)} + ${String(inset)}, y: r.top + r.height * ${String(fy)} + ${String(inset)} };
      })()`,
    );
    if (point === null) throw new Error(`no element matches ${selector}`);
    return point;
  }

  private async focus(selector: string): Promise<void> {
    const focused = await this.evaluate<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); return document.activeElement === el; })()`,
    );
    if (!focused) throw new Error(`could not focus ${selector}`);
  }

  private record(event: CdpEvent): void {
    if (event.sessionId !== this.sessionId) return;
    const p = event.params;
    switch (event.method) {
      case "Network.requestWillBeSent":
        this.requestLog.push({
          url: String(asRecord(p["request"])["url"]),
          type: String(p["type"] ?? "unknown"),
        });
        break;
      case "Network.webSocketCreated":
        this.requestLog.push({ url: String(p["url"]), type: "WebSocket" });
        break;
      case "Network.loadingFailed":
        this.problemLog.push(`load failed: ${String(p["errorText"])} (${String(p["type"])})`);
        break;
      case "Runtime.consoleAPICalled": {
        const type = String(p["type"]);
        if (type === "error" || type === "warning" || type === "assert") {
          this.problemLog.push(`console.${type}: ${describeConsoleArgs(p)}`);
        }
        break;
      }
      case "Runtime.exceptionThrown": {
        const details = asRecord(p["exceptionDetails"]);
        const description = asRecord(details["exception"])["description"];
        this.problemLog.push(`uncaught exception: ${String(description ?? details["text"])}`);
        break;
      }
      case "Log.entryAdded": {
        const entry = asRecord(p["entry"]);
        const level = String(entry["level"]);
        if (level === "error" || level === "warning") {
          this.problemLog.push(`log.${level} [${String(entry["source"])}]: ${String(entry["text"])}`);
        }
        break;
      }
      case "Page.javascriptDialogOpening":
        this.problemLog.push(`dialog opened: ${String(p["message"])}`);
        break;
      default:
        break;
    }
  }
}

/**
 * Opens `url` in a fresh headless browser, runs `body` against the loaded page
 * and always tears the browser and its profile down afterwards.
 */
export async function withBrowserPage(
  options: WithBrowserPageOptions,
  body: (page: BrowserPage) => Promise<void>,
): Promise<void> {
  const viewport = options.viewport ?? { width: 1400, height: 900 };
  const profileDir = mkdtempSync(path.join(os.tmpdir(), "causoryn-browser-profile-"));
  let stderrBuffer = "";
  const child = spawn(options.executable, browserArgs(profileDir, viewport), {
    cwd: os.tmpdir(),
    env: minimalEnv(),
    shell: false,
    windowsHide: true,
    detached: process.platform !== "win32",
    // fd 3 = commands to the browser, fd 4 = responses and events (--remote-debugging-pipe).
    stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderrBuffer = (stderrBuffer + chunk).slice(-4000);
  });
  const onProcessExit = (): void => {
    killProcessTree(child);
    rmSync(profileDir, { recursive: true, force: true });
  };
  process.once("exit", onProcessExit);
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  let connection: CdpConnection | undefined;
  try {
    connection = new CdpConnection(child.stdio[4] as Readable, child.stdio[3] as Writable);
    const created = await connection
      .send("Target.createTarget", { url: "about:blank" }, undefined, 30_000)
      .catch((error: unknown) => {
        throw new Error(`browser did not answer on the DevTools pipe: ${String(error)}; stderr tail: ${stderrBuffer}`);
      });
    const attached = await connection.send("Target.attachToTarget", {
      targetId: created["targetId"],
      flatten: true,
    });
    const sessionId = String(attached["sessionId"]);
    const page = new Page(connection, sessionId);
    for (const domain of ["Page", "Network", "Runtime", "Log"]) await page.command(`${domain}.enable`);
    await page.command("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const navigation = await page.command("Page.navigate", { url: options.url });
    if (typeof navigation["errorText"] === "string") {
      throw new Error(`navigation to ${options.url} failed: ${navigation["errorText"]}`);
    }
    await page.waitFor("document.readyState === 'complete'", "the document to finish loading", 30_000);
    await body(page);
  } finally {
    try {
      await connection?.send("Browser.close", {}, undefined, 3_000);
    } catch {
      // the browser may already be gone; the process kill below is the fallback
    }
    connection?.close();
    await Promise.race([exited, sleep(8_000)]);
    killProcessTree(child);
    await Promise.race([exited, sleep(2_000)]);
    process.removeListener("exit", onProcessExit);
    await removeProfileDir(profileDir);
  }
}

/**
 * Removes the throwaway profile. Browser helper processes can hold files for a
 * moment after the main process exits (observed under load on Windows), so the
 * removal is retried for a few seconds; a profile that still cannot be removed
 * is reported on stderr instead of failing an otherwise passing test.
 */
async function removeProfileDir(profileDir: string): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      rmSync(profileDir, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      await sleep(250);
    }
  }
  process.stderr.write(
    `[browser-acceptance] could not remove temporary profile ${profileDir}: ${String(lastError)}\n`,
  );
}
