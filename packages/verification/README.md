# @causoryn/verification

Pure post-change verification engine comparing a base snapshot or preflight manifest against a working-tree projection across architecture, graph-diff, test-plan, and contract checks.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/verification`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/contracts`, `@causoryn/graph`, `@causoryn/preflight`, and `zod` (zero Node.js I/O).
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, `@causoryn/workspace`, `@causoryn/sidecar-ipc`, deep `@causoryn/*/{src,dist}/**`, direct `node:fs` / `node:child_process` / `node:module`, dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/verification/test`

### Key Modules

- `src/verify-change.ts`, `src/verify-inputs.ts` — `verifyChange` orchestration and fail-closed authorization/input normalization.
- `src/verify-checks.ts` — Execution of the four checks (`architecture`, `graph-diff`, `test-plan`, optional `contracts`) with trusted `baseRef` rule provenance.
- `src/verify-contracts-check.ts`, `src/verify-contract-links.ts` — The `contracts` check (pure): the host hands in the drift of each changed spec (`contractDrift`), one entry per changed spec file (`contractSpecs`: `classified`, or `unclassified` with a fixed reason `before-unavailable` / `after-unavailable` / `parse-failed` / `over-cap` / `unchanged-at-ref`), notes and coverage gaps. An unclassified spec or a coverage gap makes the check `partial`, which the existing `contract-risk` rule turns into `review_required`; losing the last producer of a contract is a `risk` record (`link:<contractId>`). The check also lists the `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` links of the changed code (`retained` / `added` / `lost`, a code file counts as changed when its content hash differs between the snapshots). Lists are capped (specs and links 25, drift 100, producer loss 25) while the verdict is computed from the full lists; spec-derived text is made printable and bounded; the new report keys (`specs`, `links`) are hashed only when present.
- `src/verify-verdict.ts` — Deterministic 8-rule verdict chain with explicit `no_findings` safety disclaimer (`NO_FINDINGS_DISCLAIMER`).
- `src/test-status-schema.ts` — Zod validation recording caller-reported test runs honestly as `host_asserted` (`engineVerified: false`).
- `src/verify-serialization.ts`, `src/types.ts`, `src/errors.ts` — Byte-deterministic report serialization, contracts, and `VerificationError`.
