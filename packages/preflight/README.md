# @causoryn/preflight

Pure pre-change analysis engine producing candidate-only Preflight Manifests (`candidateOnly: true`) and content-addressed candidate test plans without modifying code or executing tests.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/preflight`)
- **Allowed Dependencies:** `@causoryn/domain` and `@causoryn/graph` only (zero Node.js I/O).
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, `@causoryn/workspace`, `@causoryn/sidecar-ipc`, deep `@causoryn/*/{src,dist}/**`, direct `node:fs` / `node:child_process` / `node:module`, dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/preflight/test`

### Key Modules

- `src/manifest.ts`, `src/manifest-types.ts`, `src/manifest-serialization.ts` — `buildPreflightManifest` combining impact candidates, contract checks, disambiguation lists, and deterministic serialization.
- `src/test-plan.ts`, `src/test-plan-signals.ts`, `src/test-plan-types.ts` — `deriveTestPlan` deriving candidate tests from direct `TESTS` edges, call-site proximity, and naming signals.
- `src/errors.ts` — Typed `PreflightError` catalog for fail-closed input and target validation.
- `src/index.ts` — Public package barrel exporting manifest builders, test-plan derivation, and defaults/ceilings.
