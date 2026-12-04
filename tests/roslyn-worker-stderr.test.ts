/**
 * The Roslyn worker writes its stderr log as UTF-8 in every console code page
 * and locale.
 *
 * .NET encodes `Console.Error` with the console's code page on Windows and
 * with the locale's charset on Linux and macOS. stdout (the protocol) was
 * already UTF-8; stderr was not, so the log line "worker started — protocol
 * v1" reached the adapter as "worker started - protocol v1" in a Turkish
 * Windows console (code page 857), in code page 437 and under an ISO-8859-1
 * locale: the em dash has no byte there and .NET writes its best fit.
 *
 * The test starts the worker the way such a machine would: on Windows in a
 * new hidden console set to code page 437 (PowerShell Start-Process opens it;
 * the test runner's own console is never changed), elsewhere with
 * LANG/LC_ALL set to an ISO-8859-1 locale. It reads stderr as raw bytes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildRoslynWorkerBinary, WORKER_DIR } from "./roslyn-worker-build.js";

const IS_WINDOWS = process.platform === "win32";
const WORKER_DLL = join(WORKER_DIR, "bin", "Debug", "net10.0", "Causoryn.RoslynWorker.dll");
const SYSTEM_ROOT = process.env["SystemRoot"] ?? "C:\\Windows";
const CHCP = join(SYSTEM_ROOT, "System32", "chcp.com");
const POWERSHELL = join(SYSTEM_ROOT, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const LEGACY_CODE_PAGE = 437;
const LEGACY_LOCALE = "en_US.ISO-8859-1";
const STARTED_LINE = "[roslyn-worker] worker started — protocol v1";

const dotnetAvailable = spawnSync("dotnet", ["--version"], { encoding: "utf8", shell: false }).status === 0;
if (!dotnetAvailable) {
  console.error("[roslyn-worker-stderr] dotnet SDK not found: the stderr encoding test was not run (reported as not executed)");
}

interface LegacyRun {
  /** The console code page the worker started in (Windows only). */
  readonly codePage: number | null;
  readonly status: number | null;
  readonly stderr: Buffer;
}

/** Starts the worker with stdin at EOF in a new console whose code page is LEGACY_CODE_PAGE. */
function runInLegacyConsole(sandbox: string): LegacyRun {
  const driver = join(sandbox, "console-driver.cjs");
  const job = join(sandbox, "console-job.json");
  const out = join(sandbox, "console-out.json");
  writeFileSync(
    driver,
    [
      'const { spawnSync } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const job = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));',
      'spawnSync(job.chcp, [String(job.codePage)], { stdio: ["ignore", "ignore", "ignore"] });',
      'const shown = spawnSync(job.chcp, [], { encoding: "latin1" });',
      'const match = /(\\d+)\\D*$/.exec(String(shown.stdout).trim());',
      'const run = spawnSync("dotnet", ["exec", job.dll], { input: "", timeout: 120000 });',
      "fs.writeFileSync(job.out, JSON.stringify({",
      "  codePage: match ? Number(match[1]) : null,",
      "  status: run.status,",
      '  stderr: Buffer.from(run.stderr ?? []).toString("base64"),',
      "}));",
      "",
    ].join("\n"),
  );
  writeFileSync(job, JSON.stringify({ chcp: CHCP, codePage: LEGACY_CODE_PAGE, dll: WORKER_DLL, out }));
  const quote = (text: string): string => `'"${text.replace(/'/g, "''")}"'`;
  const started = spawnSync(
    POWERSHELL,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${quote(driver)},${quote(job)} -WindowStyle Hidden -Wait`,
    ],
    { encoding: "utf8", timeout: 180_000 },
  );
  expect(existsSync(out), `${started.stdout}\n${started.stderr}`).toBe(true);
  const result = JSON.parse(readFileSync(out, "utf8")) as { codePage: number | null; status: number | null; stderr: string };
  return { codePage: result.codePage, status: result.status, stderr: Buffer.from(result.stderr, "base64") };
}

/** Starts the worker with stdin at EOF under an ISO-8859-1 locale. */
function runInLegacyLocale(): LegacyRun {
  const run = spawnSync("dotnet", ["exec", WORKER_DLL], {
    input: "",
    env: { ...process.env, LANG: LEGACY_LOCALE, LC_ALL: LEGACY_LOCALE },
    timeout: 120_000,
    shell: false,
  });
  return { codePage: null, status: run.status, stderr: Buffer.from(run.stderr ?? []) };
}

describe.skipIf(!dotnetAvailable)("roslyn-worker stderr encoding", () => {
  let sandbox = "";

  beforeAll(() => {
    const build = buildRoslynWorkerBinary();
    if (build.status !== 0 || !existsSync(WORKER_DLL)) {
      throw new Error(`worker build failed (exit=${String(build.status)}): ${build.stdout.slice(-400)}`);
    }
    sandbox = mkdtempSync(join(tmpdir(), "causoryn-roslyn-stderr-"));
  }, 300_000);

  afterAll(() => {
    if (sandbox !== "") rmSync(sandbox, { recursive: true, force: true });
  });

  it(
    IS_WINDOWS
      ? `writes the log as UTF-8 in a console set to code page ${String(LEGACY_CODE_PAGE)}`
      : `writes the log as UTF-8 under the ${LEGACY_LOCALE} locale`,
    () => {
      const run = IS_WINDOWS ? runInLegacyConsole(sandbox) : runInLegacyLocale();
      if (IS_WINDOWS) {
        // Control: the worker really started in a console of that code page.
        expect(run.codePage).toBe(LEGACY_CODE_PAGE);
      }
      expect(run.status).toBe(0);
      const firstLine = new TextDecoder("utf-8", { fatal: true }).decode(run.stderr).split(/\r?\n/)[0] ?? "";
      expect(firstLine.startsWith(STARTED_LINE), firstLine).toBe(true);
    },
    240_000,
  );
});
