/**
 * Node.js version, Linux musl libc detection, and staged runtime artifact
 * integrity checks for `causoryn doctor`.
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { getPersistentRuntimeDir } from "./runtime-stage.js";
import type { DoctorNodeCheck, DoctorRuntimeCheck } from "./types.js";

const REQUIRED_NODE_MAJOR = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkNodeVersion(rawNodeVersion: string): DoctorNodeCheck {
  const cleaned = rawNodeVersion.trim().replace(/^v/i, "");
  const majorStr = cleaned.split(".")[0] ?? "0";
  const major = Number.parseInt(majorStr, 10);
  const ok = Number.isFinite(major) && major >= REQUIRED_NODE_MAJOR;
  return {
    ok,
    version: cleaned,
    requiredMajor: REQUIRED_NODE_MAJOR,
    detail: ok
      ? `Node.js ${cleaned} (>= ${String(REQUIRED_NODE_MAJOR)})`
      : `Node.js ${cleaned} is not supported; Node.js >= ${String(REQUIRED_NODE_MAJOR)} is required`,
  };
}

export function isLinuxMusl(
  platform: NodeJS.Platform = process.platform,
  getReport: () => unknown = () => process.report?.getReport?.(),
): boolean {
  if (platform !== "linux") {
    return false;
  }
  try {
    const report = getReport();
    if (isRecord(report) && isRecord(report["header"])) {
      const glibc = report["header"]["glibcVersionRuntime"];
      return typeof glibc !== "string" || glibc.trim().length === 0;
    }
    return false;
  } catch {
    return false;
  }
}

function resolveCompiledRoslynDllExists(pkgRoot: string): boolean {
  const candidates = [
    path.join(pkgRoot, "native", "roslyn-worker", "Causoryn.RoslynWorker.dll"),
    path.join(
      pkgRoot,
      "native",
      "roslyn-worker",
      "bin",
      "Release",
      "net10.0",
      "Causoryn.RoslynWorker.dll",
    ),
    path.join(
      pkgRoot,
      "native",
      "roslyn-worker",
      "bin",
      "Debug",
      "net10.0",
      "Causoryn.RoslynWorker.dll",
    ),
  ];
  return candidates.some((candidate) => existsSync(candidate));
}

function inspectRuntimeRoot(
  pkgRoot: string,
  platform: NodeJS.Platform,
  arch: string,
  musl: boolean,
): {
  readonly bundlePresent: boolean;
  readonly sqlitePrebuildPresent: boolean;
  readonly typescriptLibPresent: boolean;
  readonly nativeWorkersPresent: boolean;
  readonly missingPaths: readonly string[];
} {
  const missing: string[] = [];
  const bundlePath = path.join(pkgRoot, "dist", "mcp-server.mjs");
  const bundlePresent = existsSync(bundlePath);
  if (!bundlePresent) missing.push(bundlePath);

  const prebuildTarget = platform === "linux" && musl ? "linuxmusl" : platform;
  const prebuildPath = path.join(
    pkgRoot,
    "dist",
    "node_modules",
    "better-sqlite3",
    "prebuilds",
    `${prebuildTarget}-${arch}.node`,
  );
  const sqlitePrebuildPresent = existsSync(prebuildPath);
  if (!sqlitePrebuildPresent) missing.push(prebuildPath);

  const tsLibPath = path.join(
    pkgRoot,
    "dist",
    "typescript-lib",
    "lib.es2022.full.d.ts",
  );
  const typescriptLibPresent = existsSync(tsLibPath);
  if (!typescriptLibPresent) missing.push(tsLibPath);

  const requiredNativeFiles = [
    path.join(pkgRoot, "native", "python-worker", "worker.py"),
    path.join(pkgRoot, "native", "go-worker", "cmd", "worker", "main.go"),
    path.join(pkgRoot, "native", "rust-worker", "Cargo.toml"),
    path.join(pkgRoot, "native", "roslyn-worker", "Causoryn.RoslynWorker.csproj"),
  ];
  let nativeWorkersPresent = true;
  for (const nativeFile of requiredNativeFiles) {
    if (!existsSync(nativeFile)) {
      nativeWorkersPresent = false;
      missing.push(nativeFile);
    }
  }
  if (!resolveCompiledRoslynDllExists(pkgRoot)) {
    nativeWorkersPresent = false;
    missing.push(path.join(pkgRoot, "native", "roslyn-worker", "Causoryn.RoslynWorker.dll"));
  }

  return {
    bundlePresent,
    sqlitePrebuildPresent,
    typescriptLibPresent,
    nativeWorkersPresent,
    missingPaths: missing,
  };
}

export function checkRuntime(
  packageRoot: string,
  homeDir: string,
  platform: NodeJS.Platform,
  arch: string,
  musl: boolean,
): DoctorRuntimeCheck {
  const primary = inspectRuntimeRoot(packageRoot, platform, arch, musl);
  const candidateStaged = getPersistentRuntimeDir(homeDir);
  const hasStaged = existsSync(candidateStaged);
  let stagedRuntimeOk: boolean | null = null;
  const allMissing = [...primary.missingPaths];

  if (hasStaged) {
    const stagedCheck = inspectRuntimeRoot(candidateStaged, platform, arch, musl);
    stagedRuntimeOk =
      stagedCheck.bundlePresent &&
      stagedCheck.sqlitePrebuildPresent &&
      stagedCheck.typescriptLibPresent &&
      stagedCheck.nativeWorkersPresent;
    if (!stagedRuntimeOk) {
      for (const m of stagedCheck.missingPaths) {
        allMissing.push(m);
      }
    }
  }

  const ok =
    primary.bundlePresent &&
    primary.sqlitePrebuildPresent &&
    primary.typescriptLibPresent &&
    primary.nativeWorkersPresent &&
    (stagedRuntimeOk === null || stagedRuntimeOk);

  return {
    ok,
    packageRoot,
    bundlePresent: primary.bundlePresent,
    sqlitePrebuildPresent: primary.sqlitePrebuildPresent,
    typescriptLibPresent: primary.typescriptLibPresent,
    nativeWorkersPresent: primary.nativeWorkersPresent,
    stagedRuntimeDir: hasStaged ? candidateStaged : null,
    stagedRuntimeOk,
    missingPaths: allMissing,
  };
}
