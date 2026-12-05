# @causoryn/contracts

Read-only static contract discovery, parser safety quotas, compatibility classification, and drift detection across OpenAPI, AsyncAPI, SQL DDL, JSON Schema, Protobuf, and GraphQL SDL.

## Agent Map

- **Onion Ring:** `Ring 1` — Pure Core
- **Public Entrypoints:** `src/index.ts` (`@causoryn/contracts`)
- **Allowed Dependencies:** `@causoryn/domain`, `yaml`, and pure Node utilities (`node:buffer`, `node:path`); `@causoryn/workspace` (package root only) in `src/discover.ts` only — a documented ADR-014 §1a exception.
- **Forbidden Dependencies:** `@causoryn/indexing`, `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, `@causoryn/adapter-*`, `@causoryn/sidecar-ipc`, `@causoryn/workspace` outside `src/discover.ts` (and its subpaths everywhere), deep `@causoryn/*/{src,dist}/**`, direct `node:fs` / `node:child_process` / `node:module`, dynamic `import()`, and `require()`.
- **Test Command:** `npx vitest run packages/contracts/test`

### Key Modules

- `src/discover.ts`, `src/spec-index.ts`, `src/anchor-scan.ts`, `src/match.ts` — Contract source orchestration and `PRODUCES_CONTRACT` / `CONSUMES_CONTRACT` anchor matching.
- `src/{openapi,asyncapi,sql,json-schema,protobuf,graphql}-discovery.ts` — Format-specific parsers and contract candidate extractors. `src/openapi-responses.ts` projects bounded response shapes (status code, media type, body schema, top-level properties) for OpenAPI response drift; a local `#/components/responses/<Name>` `$ref` is followed one level, and bodies it cannot read (external or unresolved `$ref`, `allOf`/`oneOf`/`anyOf`) are carried as unresolved so the pair is `discovery-partial` instead of a fabricated verdict.
- `src/graphql-lexer.ts`, `src/graphql-parser.ts` — Hand-written bounded GraphQL SDL lexer and parser (spec October 2021): input byte limit, nesting depth limit, linear scanning, no backtracking regexes, errors never quote source text. No new dependency.
- `src/spec-limits.ts`, `src/parse-safety.ts`, `src/yaml-document.ts`, `src/yaml-conversion-budget.ts`, `src/projection-budget.ts` — Size/depth/work quotas and linear duplicate-key YAML parsing.
- `src/compatibility.ts`, `src/compatibility-pair.ts`, `src/schema-shape.ts`, `src/contract-drift.ts` — Static compatibility classification and revision-to-revision drift impact.
- `src/compat-types.ts` (leaf vocabulary: classifications, findings, assessment-marker rules), `src/compat-properties.ts` (rule profiles for the shared property diff, with certainty gating), `src/compat-responses.ts` (OpenAPI response-schema drift), `src/compat-sql-events.ts` (SQL drop/rename classification), `src/compat-event-version.ts` (AsyncAPI event version rules), `src/compat-graphql.ts` (GraphQL direction-aware rules) — Rule sets used by `compatibility-pair.ts`.
- `src/type-relation.ts` (leaf), `src/type-compat.ts`, `src/type-compat-sql.ts`, `src/type-compat-protobuf.ts`, `src/type-compat-graphql.ts` — Per-format type normalisation and widening/narrowing/incompatible/undecidable relation behind the `property-type-changed` rules. `unknown` is the answer whenever a relation cannot be proven.
