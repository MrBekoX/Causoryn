# @causoryn/adapter-typescript

In-process TypeScript and JavaScript (ESM/CJS) language adapter using the TypeScript Compiler API for AST parsing, symbol/heritage resolution, confined `tsconfig`/`jsconfig` resolution, Express/Next.js routes, and test extraction.

## Agent Map

- **Onion Ring:** `Ring 2` — Language Adapter
- **Public Entrypoints:** `src/index.ts` (`@causoryn/adapter-typescript`)
- **Allowed Dependencies:** `@causoryn/domain`, `typescript` (`5.9.3`), and Node.js fs/path built-ins.
- **Forbidden Dependencies:** All Ring 1 packages (`graph`, `contracts`, `preflight`, `verification`, `wiki`, `indexing`), `@causoryn/storage-sqlite`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run adapters/typescript/test`

### Key Modules

- `src/analyzer.ts`, `src/analyzer-graph.ts`, `src/analyzer-primitives.ts`, `src/incremental-program.ts` — In-process `ts.Program` analysis, `oldProgram` reuse, and snapshot candidate assembly.
- `src/extract-{declarations,imports,heritage,calls-routes}.ts`, `src/symbol-resolution.ts`, `src/framework-linkers.ts` — Declarations, ESM/CJS imports, CHA `INHERITS`/`IMPLEMENTS`, calls, Express/Next.js L3 routes, and `Test`/`TESTS` edges.
- `src/confined-compiler-host.ts`, `src/confined-fs.ts`, `src/confined-host-policy.ts`, `src/ts-lib-dir.ts` — Link-aware read-only compiler host confinement and bundled `lib*.d.ts` resolution.
- `src/tsconfig-{loader,disk,options,paths,module-resolver,module-scopes,virtual-alias,workspace-exports,workspace-packages}.ts` — Confined `tsconfig.json`/`jsconfig.json` and monorepo workspace package resolution.
- `src/syntax-depth-screen.ts`, `src/types.ts` — Syntax depth pre-screening and adapter result/capability types.
- `src/cyclomatic.ts` — Cyclomatic complexity (`attributes.cyclomatic` on `Function`/`Method`/`Test` nodes with a body): the node-creating phases register each node's body-carrying declaration, and one final per-file phase counts decision points on the already parsed AST (explicit stack, per-body work budget, cap 100000). Counting rules: `docs/language-analyzers.md` §7. `TS_ADAPTER_VERSION` is `0.2.0` because of it.
