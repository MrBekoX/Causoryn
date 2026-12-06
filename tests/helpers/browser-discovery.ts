/**
 * Locates an installed Chromium-family browser (Google Chrome, Microsoft Edge,
 * Chromium) for the real-browser acceptance test. Nothing is downloaded and no
 * browser automation package is used: the test drives the system browser over
 * the Chrome DevTools Protocol (see `cdp-browser.ts`).
 *
 * Resolution order:
 *   1. `CAUSORYN_BROWSER_PATH`, then `CHROME_PATH`: an absolute path to the
 *      executable. A set but unusable value is reported (kind
 *      "invalid-override"); it is never silently ignored, so a typo in CI fails
 *      loudly instead of skipping the acceptance test.
 *   2. Well-known install locations per OS (Chrome before Edge before Chromium).
 *   3. Linux only: absolute `PATH` entries, looking for the usual executable names.
 *
 * The file-system probe, platform and environment are injected so the lookup is
 * unit-testable on any machine.
 */
import { statSync } from "node:fs";
import path from "node:path";

export const BROWSER_PATH_ENV_VARS = ["CAUSORYN_BROWSER_PATH", "CHROME_PATH"] as const;

export interface BrowserDiscoveryInput {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** True when the absolute path names an existing regular file. */
  readonly isFile: (absolutePath: string) => boolean;
}

export type BrowserDiscovery =
  | { readonly kind: "found"; readonly executable: string; readonly source: string }
  | { readonly kind: "invalid-override"; readonly variable: string; readonly value: string }
  | { readonly kind: "none" };

const WINDOWS_RELATIVE_LOCATIONS: readonly (readonly string[])[] = [
  ["Google", "Chrome", "Application", "chrome.exe"],
  ["Microsoft", "Edge", "Application", "msedge.exe"],
  ["Chromium", "Application", "chrome.exe"],
];

const WINDOWS_ROOT_VARIABLES = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] as const;

const MACOS_LOCATIONS: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

const LINUX_EXECUTABLE_NAMES: readonly string[] = [
  "google-chrome-stable",
  "google-chrome",
  "chromium-browser",
  "chromium",
  "microsoft-edge-stable",
  "microsoft-edge",
];

function pathApiFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
}

function wellKnownLocations(input: BrowserDiscoveryInput): string[] {
  if (input.platform === "win32") {
    const locations: string[] = [];
    for (const relative of WINDOWS_RELATIVE_LOCATIONS) {
      for (const variable of WINDOWS_ROOT_VARIABLES) {
        const root = nonEmpty(input.env[variable]);
        if (root !== undefined) locations.push(path.win32.join(root, ...relative));
      }
    }
    return locations;
  }
  if (input.platform === "darwin") return [...MACOS_LOCATIONS];
  return [];
}

function pathLocations(input: BrowserDiscoveryInput): string[] {
  if (input.platform === "win32") return [];
  const api = pathApiFor(input.platform);
  const entries = (nonEmpty(input.env["PATH"]) ?? "").split(":").filter((entry) => api.isAbsolute(entry));
  const locations: string[] = [];
  for (const name of LINUX_EXECUTABLE_NAMES) {
    for (const entry of entries) locations.push(api.join(entry, name));
  }
  return locations;
}

export function discoverBrowser(input: BrowserDiscoveryInput): BrowserDiscovery {
  const api = pathApiFor(input.platform);
  for (const variable of BROWSER_PATH_ENV_VARS) {
    const value = nonEmpty(input.env[variable]);
    if (value === undefined) continue;
    if (api.isAbsolute(value) && input.isFile(value)) {
      return { kind: "found", executable: value, source: variable };
    }
    return { kind: "invalid-override", variable, value };
  }
  for (const candidate of wellKnownLocations(input)) {
    if (input.isFile(candidate)) return { kind: "found", executable: candidate, source: "well-known location" };
  }
  for (const candidate of pathLocations(input)) {
    if (input.isFile(candidate)) return { kind: "found", executable: candidate, source: "PATH" };
  }
  return { kind: "none" };
}

/** Discovery against the real machine. */
export function discoverInstalledBrowser(): BrowserDiscovery {
  return discoverBrowser({
    platform: process.platform,
    env: process.env,
    isFile: (candidate) => {
      try {
        return statSync(candidate).isFile();
      } catch {
        return false;
      }
    },
  });
}
