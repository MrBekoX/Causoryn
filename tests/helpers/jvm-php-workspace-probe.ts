/**
 * Test helper: starts a built MCP server (the bundle, the staged plugin copy or the packed
 * tarball) on a tiny Java, Kotlin and PHP workspace and reports what the index holds, so a test
 * can tell real analysis (symbols and CALLS edges) from the file-only fallback.
 *
 * The workspace is written into a fresh private temp directory; nothing is written into the
 * repository. The server runs as a real child process over stdio.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** The workspace files, with names that appear nowhere else in the repository. */
export const PROBE_WORKSPACE_FILES: Readonly<Record<string, string>> = {
  "src/main/java/probe/JvmProbeOrderService.java": [
    "package probe;",
    "",
    "public class JvmProbeOrderService {",
    "  public int computeTotal(int amount) {",
    "    return applyFee(amount) + 1;",
    "  }",
    "",
    "  private int applyFee(int amount) {",
    "    return amount;",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/main/kotlin/probe/JvmProbeBilling.kt": [
    "package probe",
    "",
    "class JvmProbeBilling {",
    "  fun chargeCustomer(amount: Int): Int = computeFee(amount) + 1",
    "",
    "  private fun computeFee(amount: Int): Int = amount",
    "}",
    "",
  ].join("\n"),
  "app/JvmProbeInvoice.php": [
    "<?php",
    "namespace App;",
    "",
    "class JvmProbeInvoice",
    "{",
    "    public function issueInvoice(int $amount): int",
    "    {",
    "        return $this->taxFor($amount) + 1;",
    "    }",
    "",
    "    private function taxFor(int $amount): int",
    "    {",
    "        return $amount;",
    "    }",
    "}",
    "",
  ].join("\n"),
};

/** The symbol names the probe looks for, per language. */
export const PROBE_SYMBOLS: Readonly<Record<"java" | "kotlin" | "php", { readonly type: string; readonly member: string }>> = {
  java: { type: "JvmProbeOrderService", member: "computeTotal" },
  kotlin: { type: "JvmProbeBilling", member: "chargeCustomer" },
  php: { type: "JvmProbeInvoice", member: "issueInvoice" },
};

export type ProbeLanguage = keyof typeof PROBE_SYMBOLS;

interface JsonRpcMessage {
  readonly id?: unknown;
  readonly result?: { readonly structuredContent?: Record<string, unknown> };
}

export interface ProbeHit {
  readonly kind: string;
  readonly language: string;
  readonly qualifiedName: string;
}

export interface ProbeOutcome {
  /** `coverage.byLanguage[language].tier` of the status answer; `undefined` when absent. */
  readonly tiers: Readonly<Record<ProbeLanguage, string | undefined>>;
  /** Number of CALLS edges the snapshot holds. */
  readonly callsEdges: number;
  /** `find_symbols` hits per queried name. */
  readonly hits: Readonly<Record<string, readonly ProbeHit[]>>;
  /** Snapshot state of the status answer. */
  readonly snapshotState: string | undefined;
  readonly stderr: string;
}

export interface ProbeLaunch {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/** Writes the probe workspace into a fresh temp directory and returns its real path. */
export function createProbeWorkspace(): string {
  const root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "causoryn-jvm-php-probe-")));
  for (const [relative, content] of Object.entries(PROBE_WORKSPACE_FILES)) {
    const target = path.join(root, ...relative.split("/"));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
  return root;
}

export function removeProbeWorkspace(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

/**
 * The command line arguments that make a server index `workspaceRoot` the way an editor host does:
 * with `--root`, so the index runs as a background job through the full pipeline (the Java, Kotlin
 * and PHP worker). A server started with only an `allowRoots` configuration indexes once at start
 * through the synchronous bridge, which keeps every sidecar language at the file-only tier.
 */
export function probeRootArgs(workspaceRoot: string): string[] {
  return ["--root", workspaceRoot];
}

function structured(message: JsonRpcMessage | undefined): Record<string, unknown> {
  return message?.result?.structuredContent ?? {};
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** Runs the probe against a launch description. Rejects when a response does not arrive in time. */
export async function probeWorkspace(launch: ProbeLaunch, timeoutMs = 120_000): Promise<ProbeOutcome> {
  const child: ChildProcess = spawn(launch.command, [...launch.args], {
    cwd: launch.cwd,
    env: launch.env,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const stderrChunks: string[] = [];
  const responses = new Map<number, JsonRpcMessage>();
  let exited = false;
  child.on("close", () => {
    exited = true;
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => stderrChunks.push(chunk));
  child.stdout?.setEncoding("utf8");
  let buffer = "";
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (line.length === 0) continue;
      try {
        const message = JSON.parse(line) as JsonRpcMessage;
        if (typeof message.id === "number") responses.set(message.id, message);
      } catch {
        // A non-JSON line is reported by the stdout-purity checks of other suites.
      }
    }
  });

  const send = (message: unknown): void => {
    child.stdin?.write(`${JSON.stringify(message)}\n`);
  };
  const waitFor = async (id: number): Promise<JsonRpcMessage> => {
    const startedAt = Date.now();
    for (;;) {
      const message = responses.get(id);
      if (message !== undefined) return message;
      if (exited) throw new Error(`server exited before answering id ${String(id)}; stderr=${stderrChunks.join("")}`);
      if (Date.now() - startedAt > timeoutMs) {
        throw new Error(`no answer for id ${String(id)} within ${String(timeoutMs)} ms; stderr=${stderrChunks.join("")}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  try {
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "jvm-php-probe", version: "0.0.0" } },
    });
    await waitFor(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const queries = Object.values(PROBE_SYMBOLS).flatMap((symbols) => [symbols.type, symbols.member]);
    const idByQuery = new Map<string, number>();
    let nextId = 2;
    // find_symbols waits for the first index run, so the probe asks for symbols before the status.
    for (const query of queries) {
      const id = nextId++;
      idByQuery.set(query, id);
      send({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "causoryn_find_symbols", arguments: { query } } });
      await waitFor(id);
    }
    const statusId = nextId++;
    send({ jsonrpc: "2.0", id: statusId, method: "tools/call", params: { name: "causoryn_status", arguments: {} } });
    const status = structured(await waitFor(statusId));

    const hits: Record<string, ProbeHit[]> = {};
    for (const [query, id] of idByQuery) {
      const data = asRecord(structured(responses.get(id))["data"]);
      const rows = Array.isArray(data["hits"]) ? (data["hits"] as unknown[]) : [];
      hits[query] = rows.map((row) => {
        const record = asRecord(row);
        return {
          kind: String(record["kind"] ?? ""),
          language: String(record["language"] ?? ""),
          qualifiedName: String(record["qualifiedName"] ?? ""),
        };
      });
    }
    const byLanguage = asRecord(asRecord(status["coverage"])["byLanguage"]);
    const tierOf = (language: ProbeLanguage): string | undefined => {
      const tier = asRecord(byLanguage[language])["tier"];
      return typeof tier === "string" ? tier : undefined;
    };
    const summary = asRecord(asRecord(status["data"])["summary"]);
    const edgesByKind = asRecord(summary["edgesByKind"]);
    const calls = edgesByKind["CALLS"];
    const snapshotState = summary["snapshotState"];
    return {
      tiers: { java: tierOf("java"), kotlin: tierOf("kotlin"), php: tierOf("php") },
      callsEdges: typeof calls === "number" ? calls : 0,
      hits,
      snapshotState: typeof snapshotState === "string" ? snapshotState : undefined,
      stderr: stderrChunks.join(""),
    };
  } finally {
    child.stdin?.end();
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => {
      if (exited) resolve();
      else child.on("close", () => resolve());
    });
  }
}
