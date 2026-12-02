# @causoryn/contracts

Read-only static contract discovery, parser safety quotas, compatibility classification, and drift detection across OpenAPI, AsyncAPI, SQL DDL, JSON Schema, and Protobuf.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/contracts`)
- **Allowed Dependencies:** `@causoryn/domain`, `@causoryn/workspace`, `yaml`, and pure Node utilities (`node:buffer`, `node:path`).
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, deep `@causoryn/*/{src,dist}/**`, and direct `node:fs` / `node:child_process`.
- **Test Command:** `npx vitest run packages/contracts/test`

### Key Modules

- `src/discover.ts`, `src/spec-index.ts`, `src/anchor-scan.ts`, `src/match.ts` — Contract source orchestration and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` anchor matching.
- `src/{openapi,asyncapi,sql,json-schema,protobuf}-discovery.ts` — Format-specific parsers and contract candidate extractors.
- `src/parse-safety.ts`, `src/yaml-document.ts`, `src/yaml-conversion-budget.ts`, `src/projection-budget.ts` — Size/depth/work quotas and linear duplicate-key YAML parsing.
- `src/compatibility.ts`, `src/compatibility-pair.ts`, `src/schema-shape.ts`, `src/contract-drift.ts` — Static compatibility classification and revision-to-revision drift impact.
