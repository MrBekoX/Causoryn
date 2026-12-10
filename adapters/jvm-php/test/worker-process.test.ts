import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { workerCommandLine, runTreeSitterWorker, WORKER_ENV_ALLOWLIST } from "../src/index.js";
import type { TreeSitterLanguage } from "@causoryn/domain";
import { makeTempDir, READY_STUB, recordingSpawn, removeTempDirs, writeStubWorker } from "./helpers/stub-workers.js";

afterEach(removeTempDirs);

const REQUEST = {
  id: "req-1",
  type: "analyze",
  protocolVersion: "1",
  language: "java",
  files: [{ path: "src/A.java", content: "class A { /* SECRET-SOURCE-MARKER */ }" }],
};

describe("workerCommandLine", () => {
  const dir = makeTempDir();
  const workerPath = path.join(dir, "worker.mjs");

  it("builds the fixed Java command line", () => {
    expect(workerCommandLine("java", workerPath)).toEqual({
      command: process.execPath,
      args: [
        "--max-semi-space-size=8",
        "--max-old-space-size=1024",
        "--optimize-for-size",
        "--permission",
        `--allow-fs-read=${dir}`,
        workerPath,
        "--language",
        "java",
      ],
    });
  });

  it("gives only Kotlin the --liftoff-only flag, every language the young-generation cap and the size flag, in front of the fixed arguments", () => {
    expect(workerCommandLine("kotlin", workerPath).args).toEqual([
      "--liftoff-only",
      "--max-semi-space-size=4",
      "--max-old-space-size=1024",
      "--optimize-for-size",
      "--permission",
      `--allow-fs-read=${dir}`,
      workerPath,
      "--language",
      "kotlin",
    ]);
    expect(workerCommandLine("php", workerPath).args).toEqual([
      "--max-semi-space-size=8",
      "--max-old-space-size=1024",
      "--optimize-for-size",
      "--permission",
      `--allow-fs-read=${dir}`,
      workerPath,
      "--language",
      "php",
    ]);
  });

  it("uses the running Node binary by absolute path and exactly one read grant for every language", () => {
    for (const language of ["java", "kotlin", "php"] as const satisfies readonly TreeSitterLanguage[]) {
      const { command, args } = workerCommandLine(language, workerPath);
      expect(command).toBe(process.execPath);
      expect(path.isAbsolute(command)).toBe(true);
      expect(args.filter((arg) => arg.startsWith("--allow-fs-read="))).toHaveLength(1);
      expect(args.filter((arg) => arg === "--permission")).toHaveLength(1);
      expect(args.filter((arg) => arg === "--max-old-space-size=1024")).toHaveLength(1);
      expect(args.filter((arg) => arg === "--optimize-for-size")).toHaveLength(1);
      expect(args.slice(-2)).toEqual(["--language", language]);
    }
  });
});

describe("runTreeSitterWorker", () => {
  it("starts the worker with the allowlisted env, no shell and the worker directory as cwd", async () => {
    const workerPath = writeStubWorker(READY_STUB);
    const recorder = recordingSpawn();
    const before = process.env["NODE_OPTIONS"];
    process.env["NODE_OPTIONS"] = "--require ./evil.js";
    let outcome;
    try {
      outcome = await runTreeSitterWorker({
        language: "java",
        workerPath,
        requestPayload: REQUEST,
        requestTimeoutMs: 20_000,
        spawnProcess: recorder.spawnProcess,
      });
    } finally {
      if (before === undefined) delete process.env["NODE_OPTIONS"];
      else process.env["NODE_OPTIONS"] = before;
    }
    expect(outcome.status).toBe("ok");
    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0];
    expect(call?.command).toBe(process.execPath);
    expect(call?.args).toEqual(workerCommandLine("java", workerPath).args);
    expect(call?.options.shell).toBe(false);
    expect(call?.options.cwd).toBe(path.dirname(workerPath));
    const keys = Object.keys(call?.options.env ?? {});
    expect(keys.some((key) => key.toUpperCase() === "NODE_OPTIONS")).toBe(false);
    // The shared runner adds only the Windows executable-search hardening variable itself.
    for (const key of keys.filter((name) => name !== "NoDefaultCurrentDirectoryInExePath")) {
      expect(WORKER_ENV_ALLOWLIST as readonly string[]).toContain(key);
    }
  });

  it("sends the source only over stdin, never on the command line", async () => {
    const workerPath = writeStubWorker(READY_STUB);
    const recorder = recordingSpawn();
    await runTreeSitterWorker({
      language: "php",
      workerPath,
      requestPayload: { ...REQUEST, language: "php" },
      requestTimeoutMs: 20_000,
      spawnProcess: recorder.spawnProcess,
    });
    const commandLine = [recorder.calls[0]?.command ?? "", ...(recorder.calls[0]?.args ?? [])].join(" ");
    expect(commandLine).not.toContain("SECRET-SOURCE-MARKER");
    expect(commandLine).not.toContain("src/A.java");
  });

  it("reports the worker unavailable when the host runtime is not Node", async () => {
    const workerPath = writeStubWorker(READY_STUB);
    const recorder = recordingSpawn();
    const outcome = await runTreeSitterWorker({
      language: "java",
      workerPath,
      requestPayload: REQUEST,
      requestTimeoutMs: 20_000,
      spawnProcess: recorder.spawnProcess,
      runtime: { execPath: process.execPath, releaseName: "electron" },
    });
    expect(outcome.status).toBe("unavailable");
    expect(outcome.detail).toMatch(/not Node/i);
    expect(recorder.calls).toHaveLength(0);
  });

  it("reports the worker unavailable for a relative worker path or a relative runtime path", async () => {
    const recorder = recordingSpawn();
    const relative = await runTreeSitterWorker({
      language: "java",
      workerPath: "dist/tree-sitter-worker.mjs",
      requestPayload: REQUEST,
      requestTimeoutMs: 20_000,
      spawnProcess: recorder.spawnProcess,
    });
    expect(relative.status).toBe("unavailable");
    const relativeRuntime = await runTreeSitterWorker({
      language: "java",
      workerPath: writeStubWorker(READY_STUB),
      requestPayload: REQUEST,
      requestTimeoutMs: 20_000,
      spawnProcess: recorder.spawnProcess,
      runtime: { execPath: "node", releaseName: "node" },
    });
    expect(relativeRuntime.status).toBe("unavailable");
    expect(recorder.calls).toHaveLength(0);
  });
});
