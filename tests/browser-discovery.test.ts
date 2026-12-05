import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  BROWSER_PATH_ENV_VARS,
  discoverBrowser,
  type BrowserDiscoveryInput,
} from "./helpers/browser-discovery.js";

/**
 * Unit tests for the Chromium-family browser discovery used by the real-browser
 * acceptance test. Everything is injected (platform, env, file system probe), so
 * these tests run identically on every OS and never start a browser.
 */

function input(
  platform: NodeJS.Platform,
  env: Record<string, string | undefined>,
  existing: readonly string[],
): BrowserDiscoveryInput {
  const present = new Set(existing);
  return { platform, env, isFile: (candidate) => present.has(candidate) };
}

describe("discoverBrowser", () => {
  it("honours CAUSORYN_BROWSER_PATH before any well-known location", () => {
    const override = "/opt/custom/chromium";
    const found = discoverBrowser(
      input("linux", { CAUSORYN_BROWSER_PATH: override, PATH: "/usr/bin" }, [
        override,
        "/usr/bin/google-chrome",
      ]),
    );
    expect(found).toEqual({ kind: "found", executable: override, source: "CAUSORYN_BROWSER_PATH" });
  });

  it("falls back to CHROME_PATH when the CAUSORYN override is unset", () => {
    const chromePath = "/opt/chrome/chrome";
    expect(BROWSER_PATH_ENV_VARS).toEqual(["CAUSORYN_BROWSER_PATH", "CHROME_PATH"]);
    expect(discoverBrowser(input("linux", { CHROME_PATH: chromePath }, [chromePath]))).toEqual({
      kind: "found",
      executable: chromePath,
      source: "CHROME_PATH",
    });
  });

  it("reports an override that does not point at a file instead of silently falling back", () => {
    const missing = "/opt/nowhere/chrome";
    const result = discoverBrowser(
      input("linux", { CAUSORYN_BROWSER_PATH: missing, PATH: "/usr/bin" }, ["/usr/bin/google-chrome"]),
    );
    expect(result).toEqual({ kind: "invalid-override", variable: "CAUSORYN_BROWSER_PATH", value: missing });
  });

  it("rejects a relative override (a bare name would be resolved against an unknown cwd)", () => {
    const result = discoverBrowser(input("linux", { CAUSORYN_BROWSER_PATH: "chrome" }, ["chrome"]));
    expect(result).toEqual({ kind: "invalid-override", variable: "CAUSORYN_BROWSER_PATH", value: "chrome" });
  });

  it("ignores an empty override", () => {
    expect(discoverBrowser(input("linux", { CAUSORYN_BROWSER_PATH: "  " }, []))).toEqual({ kind: "none" });
  });

  it("finds Chrome before Edge in the Windows install directories", () => {
    const programFiles = String.raw`C:\Program Files`;
    const programFilesX86 = String.raw`C:\Program Files (x86)`;
    expect(programFiles).toContain("\\");
    expect(programFilesX86).toContain("\\");
    const chrome = path.win32.join(programFiles, "Google", "Chrome", "Application", "chrome.exe");
    const edge = path.win32.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe");
    const env = { ProgramFiles: programFiles, "ProgramFiles(x86)": programFilesX86 };
    expect(discoverBrowser(input("win32", env, [edge, chrome]))).toEqual({
      kind: "found",
      executable: chrome,
      source: "well-known location",
    });
    expect(discoverBrowser(input("win32", env, [edge]))).toEqual({
      kind: "found",
      executable: edge,
      source: "well-known location",
    });
  });

  it("checks the per-user Windows install (LOCALAPPDATA)", () => {
    const localAppData = String.raw`E:\profile\AppData\Local`;
    expect(localAppData).toContain("\\");
    const chrome = path.win32.join(localAppData, "Google", "Chrome", "Application", "chrome.exe");
    expect(chrome).toContain("\\");
    expect(discoverBrowser(input("win32", { LOCALAPPDATA: localAppData }, [chrome]))).toMatchObject({
      kind: "found",
      executable: chrome,
    });
  });

  it("finds the macOS application bundles", () => {
    const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    expect(discoverBrowser(input("darwin", {}, [edge]))).toEqual({
      kind: "found",
      executable: edge,
      source: "well-known location",
    });
  });

  it("walks absolute PATH entries on Linux and skips relative ones", () => {
    const found = discoverBrowser(
      input("linux", { PATH: "relative/bin:/usr/local/bin:/usr/bin" }, [
        "relative/bin/google-chrome",
        "/usr/bin/chromium",
      ]),
    );
    expect(found).toEqual({ kind: "found", executable: "/usr/bin/chromium", source: "PATH" });
  });

  it("returns none when nothing is installed", () => {
    expect(discoverBrowser(input("linux", { PATH: "/usr/bin" }, []))).toEqual({ kind: "none" });
    expect(discoverBrowser(input("win32", {}, []))).toEqual({ kind: "none" });
  });
});
