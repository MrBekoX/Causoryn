# Decision Record: Built-in Tree-sitter WebAssembly Analyzer for Java, Kotlin and PHP

> **Language:** [Türkçe](../../adr/ADR-015-tree-sitter-wasm-languages.md) | **English** · [Documentation Hub](../README.md) · [Language Analyzers](../language-analyzers.md)
>
> **Status:** **Accepted; implemented and released in 0.6.0 (`CHANGELOG.md` `[0.6.0]`); live verification is pending** — covered by the automated CI only. The live four-host run, the Apple Silicon run and Linux/macOS timing measurements are `NOT RUN`; this record does not count them as done.
> **Date:** 2026-12-06.

## Context

Causoryn analyzes TypeScript/JavaScript in-process and C#, Python, Go and Rust through sidecars that run their own toolchains (Roslyn, `python`, `go`, `cargo`). Following the same path for Java, Kotlin and PHP would require a JDK, a Kotlin compiler or PHP on the user's machine, and running the build tools of the analyzed repository would reopen a surface that the [no-LLM and read-only policy](ADR-002-no-llm.md) already keeps closed.

Official tree-sitter grammars exist for all three languages and are published as WebAssembly builds. Running them with the `web-tree-sitter` runtime gives a fully local, deterministic syntactic analysis without asking the user for any toolchain.

## Decision

Java, Kotlin and PHP are analyzed **built in**, with tree-sitter grammars. The decision has these parts:

1. **One package, three language adapters.** The `adapters/jvm-php` package implements three separate `TreeSitterAdapterPort` objects for `java`, `kotlin` and `php`; they share one runner and one response mapper. Analyzer ids and versions are per language (`java-worker`, `kotlin-worker`, `php-worker`, all `0.1.0`), so a Kotlin grammar bump invalidates only Kotlin snapshots. The counted workspace numbers move once: 19 workspace packages, 18 `tsconfig` references, 5 `native/*` directories.
2. **Pinned runtime and grammars.** `web-tree-sitter` `0.27.2`; `tree-sitter-java` `0.23.5` (sha256 `4fdeac4c…`), `tree-sitter-kotlin` `1.1.0` (sha256 `7009d694…`), `tree-sitter-php` `0.25.2` (sha256 `48127939…`). Source URL, tag, commit, ABI version, licence and the full sha256 values are recorded in `native/tree-sitter-worker/grammars.lock.json`; versions are exact (no ranges), and the published `causoryn` package keeps `"dependencies": {}` because the runtime is bundled into the worker.
3. **A separate Node child process per language.** Analysis runs in a child process started with `process.execPath` through `packages/sidecar-ipc` (NDJSON protocol v1; contract in `native/tree-sitter-worker/PROTOCOL.md`). The process starts with `--permission` and a single `--allow-fs-read` that covers only the worker directory; the environment is allowlisted, `shell: false` is used, and source text and analyzed file paths travel only over `stdin` (the command line carries only the worker directory and the bundle path). Language-specific V8 flags: `--max-semi-space-size=8` for Java and PHP, `--liftoff-only --max-semi-space-size=4` for Kotlin.
4. **Worker source.** The worker TypeScript lives in `adapters/jvm-php/src/worker/**` and imports only `node:*`, `web-tree-sitter` and its own files; it imports no `@causoryn/*` package, so the trust boundary between the main process and the worker is the JSON protocol alone. esbuild bundles it to `dist/tree-sitter-worker.mjs`; `web-tree-sitter.wasm` and the three grammar files go to `dist/tree-sitter/`; all of them are listed with their sha256 in `bundle-manifest.json` (36 entries become 41).
5. **Integrity check before loading.** The worker compares every `.wasm` file with the sha256 and byte count in the embedded lock; on a mismatch it returns `GRAMMAR_INTEGRITY_FAILED` and the worker counts as unavailable for that language. If the worker or a grammar file is missing, corrupt or swapped, indexing does not crash: the files stay as L0 `File` nodes, an explicit warning is written and the run is `partial`.
6. **Memory abort recovery.** A wasm memory error leaves the module unusable, and a second `Parser.init` in the same process fails too (measured). After the first abort the worker stops parsing and returns `partial` with `abortedPath`; the adapter re-sends the whole request to a **fresh** process with that file skipped (at most 3 retries). The skipped file gets only its `File` node and a `FILE_SKIPPED` diagnostic.
7. **Time guards.** Request time is `max(30 s, 20 s + bytes / 64 KiB per s)`; the request deadline is `max(T/2, T - max(5 s, 20 % of T))`; the per-file parse time budget is `5,000 ms + bytes / 64` (exceeding it gives `PARSE_TIME_EXCEEDED`; files cut by the deadline get `REQUEST_DEADLINE_EXCEEDED`); the tick budget (progress callbacks) is `10,000 + bytes / 16`. Output is byte-identical for the same input unless a time guard fires, and then the affected files carry its diagnostic; if the host kills the worker at the request time, the whole language falls back to `L0` with a "worker unavailable" warning and no per-file diagnostic.
8. **Fingerprint.** The `fp4` schema stays. Language blocks of the form `java-worker@<version>|javastate=<state>|javaopts=<hash>` (the same form for Kotlin and PHP) are written only when the workspace has files of that language, so the fingerprint of every existing workspace does not change by a single bit. The derived-layer token changes from `modules1` to `modules2` because the Package layer now also reads `pom.xml`, `build.gradle(.kts)`, `settings.gradle(.kts)` and `composer.json`.
9. **Depth and honesty.** All three languages are syntactic `L2` only: lexical/class scope and declared types are used, with no expression type inference and no overload resolution. Unsupported constructs are reported in every response through `unsupportedConstructs`, and no edge is invented (details: [Language Analyzers](../language-analyzers.md) section 3.3). `*.gradle.kts` is a build script (a manifest), not Kotlin source.
10. **Doctor.** `causoryn doctor` reports Java, Kotlin and PHP as **built-in** languages that need no toolchain; a missing or altered grammar file is flagged by file name without a machine path.

## Alternatives Considered

**Unit boundary (one package or one per language):**

| Option | Outcome |
|---|---|
| `adapters/jvm-php`, three language adapters over one runner | **Chosen.** One runner, one mapper, one fallback path, one worker bundle; the counted docs and guard tests move once. |
| `adapters/java`, `adapters/kotlin`, `adapters/php` | Rejected: three copies of the same runner and mapper and three new packages; the languages share one engine, so the layout would lie. |
| One adapter with one analyzer id for all three | Rejected: one version for three grammars (a PHP fix would re-index Java users) and the fingerprint could not say which language changed. |

**Isolation:**

| Option | Outcome |
|---|---|
| In-process on the indexing worker thread | Rejected: a wasm abort poisons the module for the whole server, and Kotlin adds about 580 MiB to the MCP process. |
| `worker_threads` per language | Rejected: same V8 isolate family and memory accounting, `--liftoff-only` cannot be set per thread, no OS-level kill on a hang (only `terminate()`). |
| Per-language child process (`packages/sidecar-ipc`) | **Chosen.** Existing machinery (allowlisted environment, `shell:false`, timeout and process-tree kill, one-line NDJSON), per-language V8 flags, `--permission`, a bounded wasm memory and a fresh process after an abort. Cost: about 70-90 ms of Node start-up per language per request. |

**Analysis approach (reasoned, not compared in the same measurement run):**

- *The language's own toolchain (JDK/JavaParser, Kotlin compiler, PHP):* the path the existing Roslyn/Python/Go/Rust sidecars take; it would ask the user to install a runtime for Java, Kotlin and PHP. Rejected because a built-in experience without a toolchain is the goal.
- *Regular expressions or line-based heuristics:* they produce wrong facts without structure (nested types, comment and string content) and cannot tell an `@Test` or a route declaration inside a comment or string from a real one. Rejected.

## Consequences

- For Java, Kotlin and PHP the analyzer produces `Class`/`Interface`/`Function`/`Method`/`Test` nodes, `CONTAINS`, `IMPORTS`, `CALLS`, `INHERITS`, `IMPLEMENTS`, `TESTS` and L3 route edges (Spring/JAX-RS, `Endpoint` only for Ktor, Laravel/Symfony); resolution labels follow the `verified`, `heuristic` and `unresolved` rules.
- The language count becomes 8; the `coverage` output reports the three languages as L2.
- The package grows: the worker's files are 6,211,888 bytes (`tree-sitter-worker.mjs` 1,085,974 bytes + four `.wasm` files 5,125,914 bytes), and the `causoryn@0.6.0` tarball is 19.3 MB packed / 67.0 MB unpacked (354 files, measured on 2026-12-11 via `npm pack --dry-run`; `causoryn@0.5.3` baseline 17.7 MB packed / 57.6 MB unpacked); part of that growth comes from the server bundles since 0.5.3 and worker updates ([Benchmarks](../benchmarks.md)).
- Measured peak memory (1 MB generated source, Windows): Java 154 MiB, Kotlin 175 MiB, PHP 128 MiB; 20 MB of PHP about 507 MiB. On Linux (a `node:24` container run on the development machine) the same inputs peak at Java 156-161 MiB, Kotlin 176-177 MiB and PHP 142-149 MiB; macOS is measured by CI only. A worker response is about 26-27 times the source size; about 1.5 MB of Kotlin source in total, in one request that carries every Kotlin file of the workspace, reaches the `RESPONSE_TRUNCATED` limit.
- The only new runtime dependency is `web-tree-sitter`; no LLM, embedding or model dependency is added ([no-LLM decision record](ADR-002-no-llm.md) holds). The workspace stays read-only: the worker writes nothing and imports no network module.

## Residual Risks

These risks are accepted openly and are not closed by this design:

- **The permission model is a seat belt, not a sandbox.** `--permission` denies writes, child processes and reads outside the worker directory, but on Node 24 it does not cover network access. The absence of network access rests on the worker importing no network module, enforced by a test, not on operating-system isolation.
- **Grammar signatures were not verified locally; they are pinned by sha256 only.** For `web-tree-sitter` `0.27.2` the npm registry signature and the SLSA provenance are verified (`npm audit signatures`). The three grammar files are GitHub release assets and their build-provenance metadata was read through the API, but `gh attestation verify` fails on this machine with a generic Sigstore error, so the signatures themselves are not verified. The protection is the sha256 in the lock file and the integrity check before loading; that proves the file is the expected file, not that the expected file came from a trustworthy build.
- **An engine-level wasm escape is outside this design.** The wasm linear memory is isolated from the host; the worst cases are a wrong tree, an abort or a hang. A flaw in the WebAssembly engine itself is not a problem this decision promises to solve.
- **The Kotlin grammar is a small-maintainer project with no release since 2025-01.** The grammar may lag behind new Kotlin syntax; such constructs are expected to appear as error nodes in the tree, and no facts are produced for them (this behaviour was not measured separately in this release).
- **Time guards depend on the machine.** When a guard fires, the output may not be byte-identical; only the affected files carry a diagnostic. Timings vary by about 50 % between runs while peak memory is stable.
- **Unverified environments.** Timing measurements were taken on Windows 11 x64 only; Linux and macOS timings and the Apple Silicon run are `NOT RUN`. The live four-host run is to be done before release and is not counted as done in this record.
- **Known scope limits.** Laravel `Route::resource`, `apiResource`, `resources` and `apiResources` are modelled (including `only`, `except`, `shallow`, nested resources and bare `scoped()`), whereas `Route::singleton` and path-modifying `parameters`/`scoped([...])` maps are not modelled; Ktor handlers get no `ROUTES_TO`; annotation processors, reflection and calls that need type inference are not resolved (full list: [Language Analyzers](../language-analyzers.md) section 3.3).

## Related Documentation

- [Language Analyzers & Sidecar Protocol](../language-analyzers.md) · [Architecture Overview](../architecture.md) · [Performance Benchmarks](../benchmarks.md)
- [No-LLM Decision Record](ADR-002-no-llm.md) · [Security Audit](../security-pass.md)
