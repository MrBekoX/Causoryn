import type { NodeRef, SnapshotEdgeInput, SnapshotNodeInput } from "../snapshot.js";
import type { AdapterDiagnostic } from "./diagnostic.js";

/**
 * Index-time contract discovery port (ADR-014 Ring 0; WP7b, decision CD3).
 *
 * `@causoryn/indexing` (Ring 1) hands the inventory text of spec files and source files to this
 * port and appends the returned contract nodes and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT`
 * edges to the snapshot it builds. The implementation lives in `@causoryn/contracts` and is
 * injected by the Ring 3 composition root, exactly like the language adapters. The port is pure:
 * it receives text that the inventory already read under the workspace access policy and
 * returns graph inputs; it reads no file, no clock and no environment.
 */

/** File extensions that can hold a contract spec (the port decides by content which ones do). */
export const CONTRACT_SPEC_EXTENSIONS: readonly string[] = [
  ".yaml",
  ".yml",
  ".json",
  ".sql",
  ".proto",
  ".graphql",
  ".graphqls",
  ".gql",
];

const CONTRACT_SPEC_EXTENSION_SET: ReadonlySet<string> = new Set(CONTRACT_SPEC_EXTENSIONS);

/** Lock files are never specs; an edit to one must not republish the snapshot. */
const NEVER_SPEC_BASENAMES: ReadonlySet<string> = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "composer.lock",
]);

/** True when `relativePath` has an extension that can hold a contract spec. */
export function isContractSpecPath(relativePath: string): boolean {
  const normalized = relativePath.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (NEVER_SPEC_BASENAMES.has(base.toLowerCase())) return false;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  return CONTRACT_SPEC_EXTENSION_SET.has(base.slice(dot).toLowerCase());
}

/** A candidate spec file: root-relative POSIX path, UTF-8 text and the inventory content hash. */
export interface ContractIndexSpecFile {
  readonly relativePath: string;
  readonly text: string;
  readonly contentHash: string;
}

/** A source file scanned for producer/consumer anchors. */
export interface ContractIndexSourceFile {
  readonly relativePath: string;
  readonly text: string;
  readonly contentHash: string;
}

/**
 * A graph node anchors can attach to: a `Function` / `Method` / `Handler` with its declaration
 * lines, or the `File` node (whole file) of the same source; the span of a `File` symbol is not
 * used (it is the fallback for a line no declaration covers). The edge `from` end is exactly
 * `ref`, so the indexing layer can resolve it against the snapshot it is building.
 */
export interface ContractIndexSymbol {
  readonly ref: NodeRef;
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * A route registration a language adapter resolved: an `Endpoint` node with its HTTP
 * `method` and `route`, and the `ROUTES_TO` handler when the adapter proved one. The contract layer
 * links the handler (or, without one, the symbol enclosing the registration site) to the spec
 * operation of the same route, with the labels of the request-time matcher.
 *
 * Only a registration with a proven `handler` can produce a `verified` edge. Any other one (an
 * external or unresolved target, a heuristic link, an inline handler with no `ROUTES_TO` at all) is
 * capped at `heuristic`: an adapter reads `axios.post("/api/orders", payload)` and `http.Post` calls as
 * registrations too, and a client call is not the producer of the operation it calls.
 *
 * A handler is proven when the link is `verified` and names a declared `Function` / `Method` /
 * `Handler` of a file, and, for the TypeScript adapter only, when a framework linker identified the
 * registration (its `Endpoint` carries a `framework` attribute: Express, Next.js). The adapter's
 * generic route phase takes any receiver, so `$.get("/api/orders", renderOrders)` links to the declared
 * function `renderOrders` without proving anything. The other adapters register routes through
 * attributes, decorators or framework calls, where the link is enough.
 *
 * RESIDUAL (decided, no behaviour change): a scanner match on a `router|app` receiver stays
 * `verified` even when the adapter has no proven handler for that line, because the scanner's
 * anchor on the same line replaces the adapter registration; demoting it would turn the
 * inline-handler routes TypeScript workspaces already had as verified into heuristic ones.
 * `registrationsOf` (same folder) builds these values from adapter nodes and edges.
 */
export interface ContractIndexEndpoint {
  /** HTTP verb as the adapter reports it, or `"*"` when the registration carries none (Go `Handle`). */
  readonly method: string;
  /** The route text of the registration (`Endpoint` attribute `path`), compared by path shape. */
  readonly route: string;
  /**
   * The handler of a verified `ROUTES_TO` edge: a `Function` / `Method` / `Handler` node. Left out
   * when the adapter found none or only a heuristic or external one; the anchor then attaches to the
   * symbol that encloses `span` and its edges stay `heuristic` (the handler is not proven).
   */
  readonly handler?: NodeRef;
  /**
   * The registration site: the first evidence span of the `ROUTES_TO` edge (`route-attribute`, or
   * `route-registration` for Go). An `Endpoint` with no `ROUTES_TO` edge (an inline handler) uses its
   * own location instead, when it describes the inventory content. Go declares none and a Rust
   * endpoint is virtual, but both have edges whose evidence names the site.
   */
  readonly span: {
    readonly relativePath: string;
    readonly startLine: number;
    readonly endLine: number;
  };
}

/** Hard caps of one run; anything beyond them is dropped deterministically and reported. */
export interface ContractIndexLimits {
  /** Spec files parsed (after the content sniff), in path order. */
  readonly maxSpecFiles: number;
  /** Total UTF-8 bytes of the parsed spec files. */
  readonly maxSpecBytes: number;
  /**
   * Total output the spec readers produced, in units (contracts + their properties + notes; a
   * file that is rejected counts 1). Files after the one that reaches it are not read. It bounds
   * the SIZE of the discovered output, not parse time: the time is bounded only by `maxSpecFiles`
   * and `maxSpecBytes`.
   */
  readonly maxSpecWork: number;
  /** Contract nodes kept (by kind, qualified name, path). */
  readonly maxContracts: number;
  /** Producer/consumer anchors collected over all source files. */
  readonly maxAnchors: number;
  /** Edges kept (verified before heuristic). */
  readonly maxEdges: number;
}

export interface ContractIndexInput {
  readonly workspaceId: string;
  readonly specFiles: readonly ContractIndexSpecFile[];
  readonly sourceFiles: readonly ContractIndexSourceFile[];
  readonly symbols: readonly ContractIndexSymbol[];
  /**
   * Route registrations the language adapters resolved. They count against
   * `limits.maxAnchors` together with the anchors the line scanner finds; a registration the scanner
   * already found on the same line is not counted twice. Optional: without it only the scanner runs.
   */
  readonly endpoints?: readonly ContractIndexEndpoint[];
  /** Overrides of the default caps (tests and embedders); unset fields keep the defaults. */
  readonly limits?: Partial<ContractIndexLimits>;
  /**
   * Sink for raw parser detail (the one place it may go: stderr at the call site). The structured
   * result carries fixed, redacted messages only.
   */
  readonly logRaw?: (message: string) => void;
}

export interface ContractIndexStats {
  /** Files that passed the content sniff and were read as specs. */
  readonly specFilesParsed: number;
  readonly contracts: number;
  readonly edges: number;
  readonly anchors: number;
  /** true when a cap dropped anything (a `contracts/index-truncated` diagnostic is then last). */
  readonly truncated: boolean;
}

export interface ContractIndexResult {
  readonly analyzerId: string;
  readonly analyzerVersion: string;
  /** Contract nodes, anchored on their spec file (`relativePath`, `location`). */
  readonly nodes: readonly SnapshotNodeInput[];
  /** `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` edges from a `ContractIndexSymbol.ref` to a contract node. */
  readonly edges: readonly SnapshotEdgeInput[];
  /**
   * Failures that degrade the snapshot (a spec that could not be parsed, a cap that cut content),
   * sorted; the truncation diagnostic (if any) is always last. Fixed English text, never raw
   * parser output.
   */
  readonly diagnostics: readonly AdapterDiagnostic[];
  /**
   * Partial-coverage hints that do NOT degrade the snapshot (a spec construct the simplified
   * parsers skip, e.g. a protobuf `map<>` field or a SQL `DROP COLUMN`), sorted. Same fixed-text
   * rule as `diagnostics`.
   */
  readonly notes: readonly AdapterDiagnostic[];
  readonly stats: ContractIndexStats;
}

export interface ContractIndexingPort {
  readonly analyzerId: string;
  readonly version: string;
  /** Never throws for spec content: parse failures become diagnostics. */
  indexContracts(input: ContractIndexInput): ContractIndexResult;
}
