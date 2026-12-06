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
