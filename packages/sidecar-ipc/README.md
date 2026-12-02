# @causoryn/sidecar-ipc

Shared Ring 2 sidecar worker IPC core providing fresh-process NDJSON framing, per-request timeouts, stdout/stderr character budgets, allowlisted environments, and per-thread process cleanup.

## Agent Map

- **Onion Ring:** `Ring 2` — Infrastructure Leaf (Sidecar Transport)
- **Public Entrypoints:** `src/index.ts` (`@causoryn/sidecar-ipc`)
- **Allowed Dependencies:** `@causoryn/workspace/exec` only among `@causoryn/*` packages (zero external npm dependencies) plus Node.js process/fs built-ins.
- **Forbidden Dependencies:** `@causoryn/domain`, root `@causoryn/workspace` and `@causoryn/workspace/{security,git,io}`, all Ring 1 packages, `@causoryn/storage-sqlite`, `@causoryn/adapter-*`, `@causoryn/mcp-server`, `causoryn`, and deep `@causoryn/*/{src,dist}/**`.
- **Test Command:** `npx vitest run packages/sidecar-ipc/test`

### Key Modules

- `src/worker-runner.ts` — `executeSidecarAnalyze`, `runLineJsonWorker`, `resolveWorkerCommand`, `shell: false` + `windowsHide: true` spawning, 64 MiB stdout/stderr budgets, stdin `EPIPE` suppression, and Win32 tree-kill helpers.
- `src/process-registry.ts` — Per-thread sidecar process registry (`registerSidecarProcess`, `terminateSidecarProcesses`), `buildAllowlistedWorkerEnv`, and `resolveCausorynAssetRoot`.
- `src/index.ts` — Public package barrel re-exporting sidecar lifecycle runners, process registry controls, and `@causoryn/workspace/exec` helpers.
