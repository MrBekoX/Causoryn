import { Buffer } from "node:buffer";

import type { NodeRef, SnapshotEdgeInput } from "@causoryn/domain";
import {
  symbolKey,
  type AdapterDiagnostic,
  type ContractIndexInput,
  type ContractIndexResult,
  type ContractIndexSpecFile,
  type ContractIndexLimits,
  type ContractIndexingPort,
} from "@causoryn/domain/ports";

import { collectAttachedAnchors, type AttachedAnchors } from "./contract-index-anchors.js";
import {
  compareAdapterDiagnostics,
  failureDiagnostic,
  layerNote,
  noteDiagnostic,
  truncationDiagnostic,
  type TruncationPart,
} from "./contract-index-diagnostics.js";
import { endpointAnchorsOf, remainingAnchorBudget, type EndpointAnchors } from "./contract-index-endpoints.js";
import { toContractEdge, toContractNode } from "./contract-index-graph.js";
import { resolveContractIndexLimits } from "./contract-index-limits.js";
import { matchAnchorGroups } from "./contract-index-match.js";
import { MAX_ANCHOR_ROUTE_CHARS } from "./match.js";
import { MAX_QUALIFIED_NAME_CHARS, replaceControlCharacters } from "./contract-index-names.js";
import { looksLikeContractSpec } from "./contract-spec-select.js";
import { discoverContractsFromTexts } from "./discover.js";
import { compareContractCandidates, compareStrings } from "./order.js";
import type { ContractCandidate } from "./types.js";

/**
 * Index-time contract discovery (WP7b, decision CD3): the implementation of the
 * `ContractIndexingPort` that the indexing pipeline calls with inventory text.
 *
 * Pure and deterministic: no file, clock or environment access (the inventory read the text
 * under the workspace access policy and byte limits), and the output does not depend on the
 * order of the input lists. Spec parse failures never escape: they become fixed-text
 * diagnostics (raw parser detail goes to `logRaw` only). Work and output are bounded by the
 * caps of `ContractIndexLimits`; anything cut is reported by one `contracts/index-truncated`
 * diagnostic, always last (the K-036 pattern).
 *
 * Edge labels reuse the request-time matcher (TŞ v2.1 §11): `verified` only for an exact route,
 * topic identity or table name; case/separator similarity, direction conflicts and table names
 * on lines without a SQL statement keyword stay `heuristic`.
 *
 * Producers come from two sources that share the matcher and the anchor cap: the line
 * scanner over the source text, and the route registrations the language adapters resolved
 * (`input.endpoints`: ASP.NET, Go, Rust, Python, TypeScript). The scanner fills the cap first;
 * a registration it already read is not counted twice. A registration with no HTTP method (Go
 * `Handle`) links only as `heuristic` (`route-any-method`), and so does a registration whose handler
 * the adapter did not prove (a client call looks like one): `verified` needs a verified `ROUTES_TO`
 * to a declared function, method or handler.
 *
 * Boundary rules for spec-derived identity (review C7, SEC-3): a contract name is made printable
 * (control characters become U+FFFD) before it becomes a node identity or an edge endpoint, and a
 * name over {@link MAX_QUALIFIED_NAME_CHARS} is skipped with a note, never clipped.
 */

const ANALYZER_ID = "contracts-index";
const ANALYZER_VERSION = "0.1.0";

const EMPTY_ANCHORS: AttachedAnchors = { strong: [], weak: [], anchorCount: 0, truncated: false };
const NO_ENDPOINT_ANCHORS: EndpointAnchors = { anchors: [], unproven: [], truncated: false, skippedRoutes: 0 };

/** Spec files that look like specs, deduplicated by path, in canonical (path) order. */
function selectSpecFiles(files: readonly ContractIndexSpecFile[]): ContractIndexSpecFile[] {
  const seen = new Set<string>();
  const selected: ContractIndexSpecFile[] = [];
  const sorted = [...files].sort((a, b) => compareStrings(a.relativePath, b.relativePath));
  for (const file of sorted) {
    if (seen.has(file.relativePath)) continue;
    seen.add(file.relativePath);
    if (looksLikeContractSpec(file.relativePath, file.text)) selected.push(file);
  }
  return selected;
}

/** Spec files within the file-count and byte budgets (`parts` records what was dropped). */
function withinSizeBudgets(
  selected: readonly ContractIndexSpecFile[],
  limits: ContractIndexLimits,
  parts: TruncationPart[],
): ContractIndexSpecFile[] {
  const parsed: ContractIndexSpecFile[] = [];
  let bytes = 0;
  let droppedByCount = 0;
  let droppedByBytes = 0;
  for (const file of selected) {
    if (parsed.length >= limits.maxSpecFiles) {
      droppedByCount += 1;
      continue;
    }
    const size = Buffer.byteLength(file.text, "utf8");
    if (bytes + size > limits.maxSpecBytes) {
      droppedByBytes += 1;
      continue;
    }
    bytes += size;
    parsed.push(file);
  }
  if (droppedByCount > 0) parts.push({ what: "spec files", dropped: droppedByCount, cap: limits.maxSpecFiles });
  if (droppedByBytes > 0) parts.push({ what: "spec bytes", dropped: droppedByBytes, cap: limits.maxSpecBytes });
  return parsed;
}

/**
 * Contracts of every readable spec file, in path order, until the total work budget is spent.
 * Work is what the readers produced: one unit per contract, per property and per note.
 */
function discoverAll(
  input: ContractIndexInput,
  files: readonly ContractIndexSpecFile[],
  limits: ContractIndexLimits,
  diagnostics: AdapterDiagnostic[],
  notes: AdapterDiagnostic[],
  parts: TruncationPart[],
): { readonly contracts: ContractCandidate[]; readonly filesRead: number } {
  const byId = new Map<string, ContractCandidate>();
  let work = 0;
  let filesRead = 0;
  for (let index = 0; index < files.length; index += 1) {
    if (work >= limits.maxSpecWork) {
      parts.push({ what: "spec work", dropped: files.length - index, cap: limits.maxSpecWork });
      break;
    }
    const file = files[index] as ContractIndexSpecFile;
    filesRead += 1;
    try {
      const result = discoverContractsFromTexts(input.workspaceId, [
        { relativePath: file.relativePath, text: file.text },
      ]);
      for (const contract of result.contracts) {
        work += 1 + contract.properties.length;
        if (!byId.has(contract.contractId)) byId.set(contract.contractId, contract);
      }
      for (const note of result.diagnostics) {
        work += 1;
        notes.push(noteDiagnostic(note));
      }
      // A spec that was read but gave nothing must not look like "no spec": say so (C5).
      if (result.contracts.length === 0) notes.push(layerNote(file.relativePath, "contracts/spec-no-contracts", 1));
    } catch (error) {
      work += 1;
      diagnostics.push(failureDiagnostic(file.relativePath, error, input.logRaw));
    }
  }
  return { contracts: [...byId.values()].sort(compareContractCandidates), filesRead };
}

/**
 * Identity boundary: printable names, no name over the cap, one node per (kind, name, spec path).
 * Candidates arrive in canonical order, so the contract kept on a collision is deterministic.
 */
function boundIdentities(
  contracts: readonly ContractCandidate[],
  notes: AdapterDiagnostic[],
): ContractCandidate[] {
  const seen = new Set<string>();
  const kept: ContractCandidate[] = [];
  for (const contract of contracts) {
    const { relativePath, startLine } = contract.evidence;
    const qualifiedName = replaceControlCharacters(contract.qualifiedName);
    if (qualifiedName.length > MAX_QUALIFIED_NAME_CHARS) {
      notes.push(layerNote(relativePath, "contracts/name-too-long", startLine));
      continue;
    }
    const identity = `${contract.nodeKind}\u0000${qualifiedName}\u0000${relativePath}`;
    if (seen.has(identity)) {
      notes.push(layerNote(relativePath, "contracts/name-collision", startLine));
      continue;
    }
    seen.add(identity);
    kept.push(qualifiedName === contract.qualifiedName ? contract : { ...contract, qualifiedName });
  }
  return kept;
}

function indexContracts(input: ContractIndexInput): ContractIndexResult {
  const limits = resolveContractIndexLimits(input.limits);
  const diagnostics: AdapterDiagnostic[] = [];
  const notes: AdapterDiagnostic[] = [];
  const parts: TruncationPart[] = [];

  const hashByPath = new Map<string, string>();
  for (const file of input.sourceFiles) hashByPath.set(file.relativePath, file.contentHash);
  for (const file of input.specFiles) hashByPath.set(file.relativePath, file.contentHash);

  // 1. Which spec files are read: sniffed, in path order, within the file-count and byte budgets.
  const parsed = withinSizeBudgets(selectSpecFiles(input.specFiles), limits, parts);

  // 2. Contracts of every readable spec (within the work budget), identity-bounded and capped
  //    before matching so the matching work stays bounded.
  const discovered = discoverAll(input, parsed, limits, diagnostics, notes, parts);
  let contracts = boundIdentities(discovered.contracts, notes);
  if (contracts.length > limits.maxContracts) {
    parts.push({
      what: "contracts",
      dropped: contracts.length - limits.maxContracts,
      cap: limits.maxContracts,
    });
    contracts = contracts.slice(0, limits.maxContracts);
  }

  // 3. Producer/consumer anchors of the source files, attached to the enclosing graph symbol, plus
  //    the route registrations the language adapters resolved, which fill what is left of
  //    the anchor cap. Without a contract there is nothing to link to, so nothing is scanned.
  const scannedAnchors =
    contracts.length === 0
      ? EMPTY_ANCHORS
      : collectAttachedAnchors(input.sourceFiles, input.symbols, limits.maxAnchors);
  const registrations =
    contracts.length === 0 || input.endpoints === undefined || input.endpoints.length === 0
      ? NO_ENDPOINT_ANCHORS
      : endpointAnchorsOf(
          input.endpoints,
          input.symbols,
          new Set(input.sourceFiles.map((file) => file.relativePath)),
          scannedAnchors.strong,
          remainingAnchorBudget(limits.maxAnchors, scannedAnchors.anchorCount),
        );
  const anchorCount = scannedAnchors.anchorCount + registrations.anchors.length + registrations.unproven.length;
  if (scannedAnchors.truncated || registrations.truncated) parts.push({ what: "anchors", cap: limits.maxAnchors });

  // 4. Edges: strong anchors keep the matcher's labels; weak anchors and registrations without a
  //    proven handler are capped at heuristic. The matcher is bucketed and has a candidate-pair
  //    budget, so a hostile fan-out is never materialised (it is cut deterministically and reported).
  const matched = matchAnchorGroups(
    contracts,
    {
      strong: [...scannedAnchors.strong, ...registrations.anchors],
      weak: scannedAnchors.weak,
      unprovenEndpoints: registrations.unproven,
    },
    limits.maxEdges,
  );
  if (matched.pairTruncated) parts.push({ what: "edge candidate pairs", cap: matched.pairBudget });
  if (matched.droppedEdges > 0) parts.push({ what: "edges", dropped: matched.droppedEdges, cap: limits.maxEdges });
  // A route string over the limit never reaches the matcher: counted, fixed text.
  const skippedRoutes = registrations.skippedRoutes + matched.skippedRoutes;
  if (skippedRoutes > 0) parts.push({ what: "routes over the length limit", dropped: skippedRoutes, cap: MAX_ANCHOR_ROUTE_CHARS });
  const edges = matched.edges;

  // 5. Snapshot inputs.
  const contractById = new Map(contracts.map((contract) => [contract.contractId, contract]));
  const refBySymbol = new Map<string, NodeRef>();
  for (const symbol of input.symbols) refBySymbol.set(symbolKey(symbol.ref), symbol.ref);
  const analyzer = { id: ANALYZER_ID, version: ANALYZER_VERSION };
  const edgeInputs: SnapshotEdgeInput[] = [];
  for (const edge of edges) {
    const contract = contractById.get(edge.toContractId);
    const from = refBySymbol.get(edge.fromSymbol);
    if (contract === undefined || from === undefined) continue;
    edgeInputs.push(toContractEdge(edge, from, contract, hashByPath, analyzer));
  }
  const nodes = contracts.map((contract) => toContractNode(contract, hashByPath));

  diagnostics.sort(compareAdapterDiagnostics);
  notes.sort(compareAdapterDiagnostics);
  if (parts.length > 0) diagnostics.push(truncationDiagnostic(parts));

  return {
    analyzerId: ANALYZER_ID,
    analyzerVersion: ANALYZER_VERSION,
    nodes,
    edges: edgeInputs,
    diagnostics,
    notes,
    stats: {
      specFilesParsed: discovered.filesRead,
      contracts: nodes.length,
      edges: edgeInputs.length,
      anchors: anchorCount,
      truncated: parts.length > 0,
    },
  };
}

export const contractIndexingPort: ContractIndexingPort = {
  analyzerId: ANALYZER_ID,
  version: ANALYZER_VERSION,
  indexContracts,
};
