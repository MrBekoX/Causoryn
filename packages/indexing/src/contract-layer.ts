import path from "node:path";

import type { SnapshotEdgeInput, SnapshotNodeInput } from "@causoryn/domain";
import {
  ATTACH_POINT_NODE_KINDS,
  isContractSpecPath,
  type AdapterDiagnostic,
  type ContractIndexResult,
  type ContractIndexSymbol,
  type ContractIndexingPort,
} from "@causoryn/domain/ports";

import { endpointsOf } from "./contract-endpoints.js";
import { countPathlessDiagnostic } from "./file-facts.js";
import type { AdapterOutput, IndexDiagnostic } from "./index-service-types.js";
import type { InventoryEntry } from "./inventory.js";
import { isLanguageSource } from "./inventory-planner.js";

/**
 * Index-time contract layer (WP7b, decision CD3).
 *
 * After the language adapters ran, the inventory text of the spec files (OpenAPI, AsyncAPI,
 * SQL, JSON Schema, Protobuf, GraphQL) and of the language sources goes to the injected
 * `ContractIndexingPort`. The contract nodes and PRODUCES_CONTRACT / CONSUMES_CONTRACT edges it
 * returns join the snapshot like another adapter's output (`addAdapterGraph`), under the same
 * inventory hashes and evidence conventions. No new path authority: only entries the inventory
 * already read under the workspace policy are used.
 *
 * Reporting: failures and cap truncation become diagnostics (they make the snapshot partial);
 * partial-coverage notes are one warning line with per-code counts. Raw parser text goes to
 * stderr only (stdout is the MCP channel).
 */

const CONTRACT_LANGUAGE = "contracts";
const MAX_STDERR_LINE = 500;
/** Raw detail lines written to stderr per run; the rest is counted in one closing line. */
const MAX_STDERR_LINES_PER_RUN = 50;

export interface ContractLayerInput {
  readonly contracts: ContractIndexingPort;
  readonly workspaceId: string;
  readonly entries: readonly InventoryEntry[];
  /** Node lists of every language adapter of the run (the attach points of the anchors). */
  readonly nodeSets: readonly (readonly SnapshotNodeInput[])[];
  /**
   * Edge lists of every language adapter of the run: the `ROUTES_TO` edges that tell the contract
   * layer where a route registration sits and which handler it reaches. Fresh or merged
   * from the `file_facts` cache, exactly like `nodeSets`.
   */
  readonly edgeSets: readonly (readonly SnapshotEdgeInput[])[];
}

export interface ContractLayerSinks {
  readonly warnings: string[];
  readonly diagnostics: IndexDiagnostic[];
  readonly pathlessByLanguage?: Map<string, number>;
}

function writeToStderr(text: string): void {
  try {
    process.stderr.write(`[causoryn] contract index: ${text}\n`);
  } catch {
    // A closed stderr must never break indexing.
  }
}

/**
 * One printable line: line breaks become a space, every other control character (ESC, BEL, the
 * C1 set, U+2028/U+2029) becomes U+FFFD. The raw text can quote spec content, and a terminal
 * would act on an escape sequence in it.
 */
function singleLine(message: string): string {
  return message.replace(/[\r\n]+/gu, " ").replace(/[\p{Cc}\u{2028}\u{2029}]/gu, "�");
}

/** Per-run raw-detail sink: bounded, single-line, stderr only (stdout is the MCP channel). */
function createRawLogger(): { readonly log: (message: string) => void; readonly flush: () => void } {
  let written = 0;
  let suppressed = 0;
  return {
    log(message) {
      if (written >= MAX_STDERR_LINES_PER_RUN) {
        suppressed += 1;
        return;
      }
      written += 1;
      writeToStderr(singleLine(message).slice(0, MAX_STDERR_LINE));
    },
    flush() {
      if (suppressed > 0) writeToStderr(`${String(suppressed)} more detail line(s) suppressed`);
    },
  };
}

function symbolsOf(
  nodeSets: readonly (readonly SnapshotNodeInput[])[],
  hashByPath: ReadonlyMap<string, string>,
): ContractIndexSymbol[] {
  const symbols: ContractIndexSymbol[] = [];
  for (const nodes of nodeSets) {
    for (const node of nodes) {
      if (!ATTACH_POINT_NODE_KINDS.has(node.kind) || node.relativePath === undefined) continue;
      const ref = { kind: node.kind, qualifiedName: node.qualifiedName, relativePath: node.relativePath };
      if (node.kind === "File") {
        symbols.push({ ref, startLine: 1, endLine: 1 });
        continue;
      }
      // The declared span counts only when it describes the inventory content (as in toGraphNode).
      const span = node.location;
      if (
        span === undefined ||
        span.relativePath !== node.relativePath ||
        span.sourceHash !== hashByPath.get(node.relativePath)
      ) {
        continue;
      }
      symbols.push({ ref, startLine: span.startLine, endLine: span.endLine });
    }
  }
  return symbols;
}

function noteSummary(notes: readonly AdapterDiagnostic[]): string | undefined {
  if (notes.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const note of notes) counts.set(note.code, (counts.get(note.code) ?? 0) + 1);
  const listed = [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([code, count]) => `${code} x${String(count)}`)
    .join(", ");
  return `contract notes (partial coverage): ${listed}`;
}

/**
 * Runs the contract layer. Returns the graph contribution (undefined when the workspace has no
 * spec file or the layer produced nothing); diagnostics and warnings are appended to `sinks`.
 * Never throws: a failure of the port itself becomes one diagnostic.
 */
export function runContractLayer(
  input: ContractLayerInput,
  sinks: ContractLayerSinks,
): AdapterOutput | undefined {
  const specEntries = input.entries.filter((entry) => isContractSpecPath(entry.relativePath));
  if (specEntries.length === 0) return undefined;

  const hashByPath = new Map(input.entries.map((entry) => [entry.relativePath, entry.contentHash]));
  const sourceEntries = input.entries.filter((entry) =>
    isLanguageSource(path.extname(entry.relativePath).toLowerCase(), entry.relativePath),
  );
  const raw = createRawLogger();
  let result: ContractIndexResult;
  try {
    result = input.contracts.indexContracts({
      workspaceId: input.workspaceId,
      specFiles: specEntries.map((entry) => ({
        relativePath: entry.relativePath,
        text: entry.content,
        contentHash: entry.contentHash,
      })),
      sourceFiles: sourceEntries.map((entry) => ({
        relativePath: entry.relativePath,
        text: entry.content,
        contentHash: entry.contentHash,
      })),
      symbols: symbolsOf(input.nodeSets, hashByPath),
      endpoints: endpointsOf(input.nodeSets, input.edgeSets, hashByPath),
      logRaw: raw.log,
    });
    raw.flush();
  } catch (error) {
    raw.log(error instanceof Error ? error.message : String(error));
    raw.flush();
    const failure: IndexDiagnostic = {
      relativePath: "",
      code: "contracts/index-failed",
      message: "Contract indexing failed unexpectedly; no contracts were indexed.",
      line: 1,
    };
    sinks.diagnostics.push(failure);
    sinks.warnings.push(`diagnostic: ${failure.relativePath}:${String(failure.line)} ${failure.code} ${failure.message}`);
    if (sinks.pathlessByLanguage !== undefined) {
      countPathlessDiagnostic(sinks.pathlessByLanguage, CONTRACT_LANGUAGE, failure);
    }
    return undefined;
  }

  for (const diagnostic of result.diagnostics) {
    const converted: IndexDiagnostic = {
      relativePath: diagnostic.relativePath,
      code: diagnostic.code,
      message: diagnostic.message,
      line: diagnostic.line,
    };
    sinks.diagnostics.push(converted);
    if (sinks.pathlessByLanguage !== undefined) {
      countPathlessDiagnostic(sinks.pathlessByLanguage, CONTRACT_LANGUAGE, converted);
    }
    sinks.warnings.push(
      `diagnostic: ${converted.relativePath}:${String(converted.line)} ${converted.code} ${converted.message}`,
    );
  }
  const summary = noteSummary(result.notes);
  if (summary !== undefined) sinks.warnings.push(summary);

  if (result.nodes.length === 0 && result.edges.length === 0) return undefined;
  return {
    analyzerId: result.analyzerId,
    analyzerVersion: result.analyzerVersion,
    state: "ready",
    nodes: result.nodes,
    edges: result.edges,
    evidence: [],
  };
}
