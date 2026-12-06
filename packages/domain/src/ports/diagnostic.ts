/**
 * Per-file diagnostic shared by the language-adapter ports and the contract index port (ADR-014
 * Ring 0). A leaf file: `indexing-adapters.ts` and `contract-indexing.ts` both import it, so
 * neither has to import the other (that would be a module cycle).
 */
export interface AdapterDiagnostic {
  readonly relativePath: string;
  readonly code: string;
  readonly message: string;
  readonly line: number;
}
