import {
  symbolKey,
  type ContractIndexEndpoint,
  type ContractIndexSymbol,
} from "@causoryn/domain/ports";

import {
  attachPoints,
  groupSymbolsByFile,
  isTestSourcePath,
  type SymbolsOfFile,
} from "./contract-index-anchors.js";
import { MAX_ANCHOR_ROUTE_CHARS } from "./match.js";
import { compareStrings } from "./order.js";
import type { ServiceAnchor } from "./types.js";

/**
 * Endpoint anchors from the language adapters.
 *
 * The line scanner (`scanServiceAnchors`) only understands `router|app.<verb>("route"` in source
 * text. The adapters resolve route registrations of every language (ASP.NET attributes and minimal
 * APIs, Go `Handle`/`HandleFunc` and gin/echo/chi, Rust route attributes, Python decorators, Express
 * and Next.js) into `Endpoint` nodes with a verified `ROUTES_TO` handler. This module turns those
 * registrations into the same `ServiceAnchor`s the scanner produces, so the matcher decides exactly
 * as before: method and route shape equal give `verified`, similarity and a method-less ("*")
 * registration stay `heuristic`.
 *
 * Rules:
 * - A registration whose handler the adapter proved (`ContractIndexEndpoint.handler`: a verified
 *   `ROUTES_TO` to a declared `Function` / `Method` / `Handler`, and for TypeScript also a framework
 *   linker that identified the registration; see `registrationsOf`) gives a PROVEN anchor, which the
 *   matcher labels as it does a scanner anchor (`verified` for an exact route and method). Every other
 *   registration (an external or heuristic target, an inline handler, no `ROUTES_TO`) gives an
 *   UNPROVEN anchor: it may be an HTTP client call, so it is returned apart and its edges are capped at
 *   `heuristic` (see `matchAnchorGroups`). The scanner stays limited to `router|app` receivers; the
 *   adapters accept any receiver, which is why this split exists.
 * - The anchor attaches to the handler when the graph has it as a `Function` / `Method` / `Handler`;
 *   otherwise to the innermost symbol that encloses the registration line (else the `File` node), the
 *   same attach rule the scanner uses. No node to attach to: the anchor is dropped (an edge needs a
 *   real endpoint).
 * - Registrations in test files and in files that are not scanned sources are skipped, as for the scanner.
 * - A registration the scanner already found on the same line, method and route is skipped: the
 *   scanner's anchor (and so the edge TypeScript workspaces had before this layer) stays as it is.
 *   RESIDUAL (decided: no behaviour change): that skip runs before the proven /
 *   unproven split, so a scanner match on a `router|app` receiver stays `verified` even when the
 *   adapter has no proven handler for that line (`app.post("/api/orders", payload)` as a client call).
 *   Demoting it would turn the inline-handler routes TypeScript workspaces already had as verified
 *   into heuristic ones.
 * - A route longer than `MAX_ANCHOR_ROUTE_CHARS` is skipped and counted (`skippedRoutes`): the pair
 *   budget of the matcher counts pairs, not the cost of each. A line the scanner also read is counted
 *   once (by the matcher, for the scanner's anchor), not again for the registration.
 * - Pure and order independent: candidates are put in a canonical order first, so the anchors kept
 *   under the cap do not depend on the order of the input lists. When the budget bites, the proven
 *   registrations are kept first, then the unproven ones, each in canonical order.
 */

/** What is left of the anchor cap once `kept` anchors exist: the one budget rule of both callers. */
export function remainingAnchorBudget(maxAnchors: number, kept: number): number {
  return Math.max(0, maxAnchors - kept);
}

export interface EndpointAnchors {
  /** Anchors of registrations whose handler the adapter proved. */
  readonly anchors: readonly ServiceAnchor[];
  /** Anchors of registrations without a proven handler: their edges are capped at `heuristic`. */
  readonly unproven: readonly ServiceAnchor[];
  /** true when the budget stopped valid anchors that would otherwise have been kept. */
  readonly truncated: boolean;
  /** Registrations skipped because their route is over `MAX_ANCHOR_ROUTE_CHARS`. */
  readonly skippedRoutes: number;
}

interface Candidate {
  readonly method: string;
  readonly route: string;
  readonly handlerKey: string | undefined;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
}

function lineKey(relativePath: string, startLine: number, method: string, route: string): string {
  return `${relativePath}\u0000${String(startLine)}\u0000${method}\u0000${route}`;
}

function compareCandidates(a: Candidate, b: Candidate): number {
  return (
    compareStrings(a.relativePath, b.relativePath) ||
    a.startLine - b.startLine ||
    a.endLine - b.endLine ||
    compareStrings(a.method, b.method) ||
    compareStrings(a.route, b.route) ||
    compareStrings(a.handlerKey ?? "", b.handlerKey ?? "")
  );
}

/**
 * Well-formed registrations in a scanned, non-test source file, canonical order, duplicates removed.
 * A route over the length limit is not a candidate; `skippedRoutes` counts it once per registration
 * line and method, unless the line scanner read that very line (`scannedLines`): the matcher counts
 * the scanner's anchor itself, so one over-long line is one dropped route.
 */
function canonicalCandidates(
  endpoints: readonly ContractIndexEndpoint[],
  sourcePaths: ReadonlySet<string>,
  scannedLines: ReadonlySet<string>,
): { readonly candidates: Candidate[]; readonly skippedRoutes: number } {
  const candidates: Candidate[] = [];
  const skippedLines = new Set<string>();
  for (const endpoint of endpoints) {
    const { span } = endpoint;
    if (
      typeof endpoint.method !== "string" ||
      typeof endpoint.route !== "string" ||
      endpoint.method.length === 0 ||
      endpoint.route.length === 0 ||
      !sourcePaths.has(span.relativePath) ||
      isTestSourcePath(span.relativePath) ||
      !Number.isInteger(span.startLine) ||
      !Number.isInteger(span.endLine) ||
      span.startLine < 1
    ) {
      continue;
    }
    const method = endpoint.method.toUpperCase();
    if (endpoint.route.length > MAX_ANCHOR_ROUTE_CHARS) {
      if (!scannedLines.has(lineKey(span.relativePath, span.startLine, method, endpoint.route))) {
        skippedLines.add(`${span.relativePath}\u0000${String(span.startLine)}\u0000${method}`);
      }
      continue;
    }
    candidates.push({
      method,
      route: endpoint.route,
      handlerKey: endpoint.handler === undefined ? undefined : symbolKey(endpoint.handler),
      relativePath: span.relativePath,
      startLine: span.startLine,
      endLine: Math.max(span.startLine, span.endLine),
    });
  }
  candidates.sort(compareCandidates);
  return {
    candidates: candidates.filter((candidate, index) => {
      const previous = candidates[index - 1];
      return previous === undefined || compareCandidates(previous, candidate) !== 0;
    }),
    skippedRoutes: skippedLines.size,
  };
}

/** Keys of every declaration (`Function` / `Method` / `Handler`) the graph offers as an attach point. */
function declarationKeysOf(byFile: ReadonlyMap<string, SymbolsOfFile>): Set<string> {
  const keys = new Set<string>();
  for (const entry of byFile.values()) {
    for (const declaration of entry.declarations) keys.add(symbolKey(declaration.ref));
  }
  return keys;
}

/** Attach point of every registration line that has no known handler: the file's innermost symbol. */
function enclosingSymbols(
  candidates: readonly Candidate[],
  byFile: ReadonlyMap<string, SymbolsOfFile>,
): Map<string, ContractIndexSymbol | undefined> {
  const linesByPath = new Map<string, Set<number>>();
  for (const candidate of candidates) {
    let lines = linesByPath.get(candidate.relativePath);
    if (lines === undefined) {
      lines = new Set();
      linesByPath.set(candidate.relativePath, lines);
    }
    lines.add(candidate.startLine);
  }
  const attached = new Map<string, ContractIndexSymbol | undefined>();
  for (const [relativePath, lines] of linesByPath) {
    const entry = byFile.get(relativePath);
    if (entry === undefined) continue;
    for (const [line, symbol] of attachPoints(entry, [...lines])) {
      attached.set(`${relativePath}\u0000${String(line)}`, symbol);
    }
  }
  return attached;
}

/**
 * Anchors for the adapter registrations, at most `budget` of them (the share of the anchor cap the
 * line scanner left). `scanned` are the anchors the scanner kept: a registration on one of their
 * lines (same method and route) is not added again.
 */
export function endpointAnchorsOf(
  endpoints: readonly ContractIndexEndpoint[],
  symbols: readonly ContractIndexSymbol[],
  sourcePaths: ReadonlySet<string>,
  scanned: readonly ServiceAnchor[],
  budget: number,
): EndpointAnchors {
  const alreadyFound = new Set<string>();
  for (const anchor of scanned) {
    if (anchor.anchorKind === "endpoint" && anchor.method !== undefined && anchor.route !== undefined) {
      alreadyFound.add(lineKey(anchor.evidence.relativePath, anchor.evidence.startLine, anchor.method, anchor.route));
    }
  }
  const canonical = canonicalCandidates(endpoints, sourcePaths, alreadyFound);
  const { skippedRoutes } = canonical;
  const candidates = canonical.candidates.filter(
    (candidate) => !alreadyFound.has(lineKey(candidate.relativePath, candidate.startLine, candidate.method, candidate.route)),
  );
  if (candidates.length === 0) return { anchors: [], unproven: [], truncated: false, skippedRoutes };

  const byFile = groupSymbolsByFile(symbols);
  const declarations = declarationKeysOf(byFile);
  const fallbackCandidates = candidates.filter(
    (candidate) => candidate.handlerKey === undefined || !declarations.has(candidate.handlerKey),
  );
  const enclosing = enclosingSymbols(fallbackCandidates, byFile);

  const attachKeyOf = (candidate: Candidate): string | undefined => {
    if (candidate.handlerKey !== undefined && declarations.has(candidate.handlerKey)) return candidate.handlerKey;
    const symbol = enclosing.get(`${candidate.relativePath}\u0000${String(candidate.startLine)}`);
    return symbol === undefined ? undefined : symbolKey(symbol.ref);
  };

  const proven: ServiceAnchor[] = [];
  const guessed: ServiceAnchor[] = [];
  for (const candidate of candidates) {
    const symbol = attachKeyOf(candidate);
    if (symbol === undefined) continue;
    (candidate.handlerKey === undefined ? guessed : proven).push({
      anchorKind: "endpoint",
      symbol,
      method: candidate.method,
      route: candidate.route,
      evidence: {
        relativePath: candidate.relativePath,
        startLine: candidate.startLine,
        endLine: candidate.endLine,
      },
    });
  }
  // Proven registrations first, then unproven ones, each already in canonical order.
  const room = Math.max(0, budget);
  const anchors = proven.slice(0, room);
  const unprovenKept = guessed.slice(0, room - anchors.length);
  return {
    anchors,
    unproven: unprovenKept,
    truncated: anchors.length < proven.length || unprovenKept.length < guessed.length,
    skippedRoutes,
  };
}
