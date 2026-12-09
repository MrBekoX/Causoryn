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
- `src/local-declarations.ts` — The nodes of function-local, block-level and namespace declarations (functions, classes with their methods, named class expressions, interfaces): which declarations are nodes and the rule that names them.
- `src/extract-{declarations,imports,heritage,calls-routes}.ts`, `src/symbol-resolution.ts`, `src/framework-linkers.ts` — Declarations, ESM/CJS imports, CHA `INHERITS`/`IMPLEMENTS`, calls, Express/Next.js L3 routes, and `Test`/`TESTS` edges.
- `src/express-routes.ts`, `src/express-route-edges.ts` — Request-wide Express model (applications, routers, `use(prefix, router)` mounts, Express 4/5 path joining) and its Endpoint/`ROUTES_TO` facts.
- `src/test-collection.ts`, `src/test-config-objects.ts`, `src/glob-match.ts`, `src/test-titles.ts`, `src/extract-tests.ts` — Which runner collects a file (Jest 30, Vitest 5, Mocha 12, `node --test` default patterns and the configurations that are plain JSON or a literal object), the title of every block (including `each` tables), and the `Test` nodes with their `TESTS` edge caveats.
- `src/reassigned-callees.ts` — Bindings that are assigned again (their calls are `heuristic`).
- `src/confined-compiler-host.ts`, `src/confined-fs.ts`, `src/confined-host-policy.ts`, `src/ts-lib-dir.ts` — Link-aware read-only compiler host confinement and bundled `lib*.d.ts` resolution.
- `src/tsconfig-{loader,disk,options,paths,module-resolver,module-scopes,virtual-alias,workspace-exports,workspace-packages}.ts` — Confined `tsconfig.json`/`jsconfig.json` and monorepo workspace package resolution.
- `src/syntax-depth-screen.ts`, `src/types.ts` — Syntax depth pre-screening and adapter result/capability types.
- `src/cyclomatic.ts` — Cyclomatic complexity (`attributes.cyclomatic` on `Function`/`Method`/`Test` nodes with a body): the node-creating phases register each node's body-carrying declaration, and one final per-file phase counts decision points on the already parsed AST (explicit stack, per-body work budget, cap 100000). Counting rules: `docs/language-analyzers.md` §7. `TS_ADAPTER_VERSION` is `0.2.0` because of it.

### Capped forms

The worker emits a `verified` fact only for a form whose whole rule it models and the table oracle confirms (`tests/fixtures/standard/typescript/`, run by `tests/typescript-standard.test.ts`). Anything else is capped: the edge is `heuristic` with an `ambiguity` reason, or nothing is emitted and a warning says so. `unsupportedConstructs` lists them:

- Local and namespace declarations are nodes (`src/local-declarations.ts`). A function declaration, a class declaration with its methods, a named class expression and an interface get a node wherever they sit (a function body, a block, a namespace); the node owns the calls in its body, and a call the checker binds to it is a `verified` edge to that node (`extends N.Base` and `extends` of a local class too). The node name is the bare name when no module-level declaration of the file and no other local one has it, else the scope chain (`run.helper`, `N.Svc`, `make.Widget.render`), else the chain with `@<line>:<column>.` in front (two `helper` in two anonymous callbacks); the last segment is always the declared name.
- `local-value-bindings` — a parameter, a binding element, and a `const`/`let`/`var` that is not a top-level statement, with the arrow or function expression it holds, have no node: a call to them is no edge, and the calls in their bodies stay with the enclosing caller.
- `static-initializers-and-blocks-at-module-level` — an instance field initializer and a constructor body belong to the class constructor node; a static field initializer or static block of a module-level class runs at module level, where calls are not modelled.
- `reassigned-callee-bindings` — a callee binding that is assigned again in the analysis set is `heuristic`, with the types the checker sees as candidates.
- `unreadable-express-mount-prefixes` — a route on a router mounted under a prefix the worker cannot read (a computed path, a router passed through a parameter) gets no Endpoint and a warning; a router that is never mounted keeps a `heuristic` Endpoint at its own path. A factory function that returns one router (`app.use("/p", make())`) is followed.
- `express-regular-expression-paths` — a regular-expression path, a path built at run time, a `let` that is assigned again, a template with a run-time substitution, and an array with such an element give no Endpoint (an array of literal paths gives one per path; `route(p).get(h).post(h2)` and chained verb calls are read on the same proven receiver).
- `express-all-with-shared-path` — `all(path, h)` gives an Endpoint for each verb of the set (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS) only when it is the sole registration of its full path; with another registration at the path it may be middleware that passes the request on, and it gets none (a warning says so). The other methods Express registers for `all` (for example PROPFIND) are not listed.
- A `<x>.<verb>("/path", handler)` call on a receiver no framework rule proves (an HTTP client, a Fastify or Hono instance, an untyped plugin parameter) gives no Endpoint and a warning; the one exception is a receiver whose type is a plain class of the analysis set (the framework-agnostic router class of `examples/fixture-ts-orders`), whose edge is `heuristic`. Such a call is not lost for the contract layer: its method, path, span and (when it names a declared function) handler are kept as data in the `unprovenRoutes` attribute of the `File` node (at most 256 sites per file, routes up to 2048 characters). It is not a graph node or edge; `carriedRegistrationsOf` in `@causoryn/domain/ports` reads it for the index-time contract layer and for contract drift detection, always as an unproven registration (links capped at `heuristic`).
- `next-non-default-route-file-extensions` — an App Router file with an `mts`, `cts`, `mjs` or `cjs` extension is served only when `pageExtensions` says so; the worker creates no Endpoint and warns.
- `test-runner-configs-beyond-literal-patterns` — a Jest, Vitest or Mocha configuration with `testRegex`, `roots`, `projects`, a function or a computed pattern is not guessed: the files it governs are not declared as tests and the worker warns once. A project with no runner evidence is read as Jest or Vitest, so a Mocha-only project needs a `mocha` dependency, a script that runs `mocha`, or a `.mocharc` (every real Mocha project has one; the `TST-MOC-*` rows carry `"scripts": {"test": "mocha"}`).
- `test-registrations-in-helper-functions` — a `describe` / `it` call inside a function that is never called in its own file, or whose title is a parameter, is not a `Test` (a test whose body is a named function reference, `it("x", handler)`, is one); a `TESTS` edge from a file that mocks or spies, or has a `.only`, is `heuristic`.
