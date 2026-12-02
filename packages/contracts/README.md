# @causoryn/contracts

Read-only static contract discovery, parser safety quotas, compatibility classification, and drift detection across OpenAPI, AsyncAPI, SQL DDL, JSON Schema, and Protobuf.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/contracts`)
- **Allowed Dependencies:** `@causoryn/domain`, `yaml`, and pure Node utilities (`node:buffer`, `node:path`); `@causoryn/workspace` (package root only) in `src/discover.ts` only — a documented ADR-014 §1a exception.
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, `@causoryn/sidecar-ipc`, `@causoryn/workspace` outside `src/discover.ts` (and its subpaths everywhere), deep `@causoryn/*/{src,dist}/**`, direct `node:fs` / `node:child_process` / `node:module`, dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/contracts/test`

### Key Modules

- `src/discover.ts`, `src/spec-index.ts`, `src/anchor-scan.ts`, `src/match.ts` — Contract source orchestration and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` anchor matching.
- `src/{openapi,asyncapi,sql,json-schema,protobuf}-discovery.ts` — Format-specific parsers and contract candidate extractors.
- `src/spec-limits.ts`, `src/parse-safety.ts`, `src/yaml-document.ts`, `src/yaml-conversion-budget.ts`, `src/projection-budget.ts` — Size/depth/work quotas and linear duplicate-key YAML parsing.
- `src/compatibility.ts`, `src/compatibility-pair.ts`, `src/schema-shape.ts`, `src/contract-drift.ts` — Static compatibility classification and revision-to-revision drift impact.
