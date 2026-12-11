# Connecting Causoryn to ZCode (GLM) (CLI Config + Plugin Marketplace)

> **Language:** [Türkçe](../../hosts/zcode.md) | **English** · [Documentation Hub](../README.md) · [Compatibility Matrix](../compatibility-matrix.md)

> **Status:** reflects Causoryn 0.6.0 (default `core` tool profile with 11 tools; one shared per-workspace `graph.sqlite` for all hosts). Interactive ZCode desktop GUI installation is **`NOT RUN`** (see the verification section). No live host run exists for 0.6.0: the live four-host run is `NOT RUN`, and 0.6.0 is covered by the automated CI only.

> **Sources checked for this page:** `packages/causoryn/src/{setup.ts,doctor.ts,cli.ts,runtime-stage.ts}`, `scripts/build-zcode-plugin.mjs`, `.github/workflows/release.yml`, root `marketplace.json`, `.claude-plugin/marketplace.json`, `packages/causoryn/.zcode-plugin/plugin.json`, `packages/causoryn/scripts/plugin-mcp-launcher.mjs`, `integrations/zcode/.claude-plugin/marketplace.json`, `integrations/zcode/causoryn/{.zcode-plugin/plugin.json,README.md}`, `packages/mcp-server/src/{runtime-cli.ts,cli-stdio.ts,stdio.ts}`.

Causoryn is a local, deterministic MCP server for code intelligence. It makes no LLM or network API calls. On ZCode (GLM) it offers **two installation surfaces**:

1. **CLI setup (recommended):** `npx causoryn@0.6.0 setup --client zcode --yes` configures `~/.zcode/cli/config.json` (`mcp.servers.causoryn`) and `~/.zcode/skills/`.
2. **ZCode plugin marketplace:** the release asset `causoryn-zcode-marketplace.json`, which installs the release zip `causoryn-zcode-plugin-<version>.zip` (the npm package's files, pinned by SHA-256) with its packaged `.zcode-plugin/plugin.json`, version-pinned through `plugin-mcp-launcher.mjs --expected-version`. Release assets start with 0.4.0 (section 2). The repository marketplace does **not** install in ZCode (it lists an npm source).

## Verification status — desktop GUI (`NOT RUN`) vs automated schema and CLI tests

- **Interactive ZCode desktop GUI installation: `NOT RUN`.** The desktop app documents plugin installation in its GUI only; the marketplace and install steps were measured instead with the `plugins` commands of the agent module ZCode 3.18.2 bundles (`resources/glm/zcode.cjs`, CLI `0.17.1`), run in an isolated temporary profile (see section 2). Per the module's code the desktop plugin manager passes the text entered in **+** to the same marketplace parser (derived, not measured in the GUI). Automated verification never modifies a developer's real ZCode desktop profile, so in-GUI installation and in-GUI `tools/list` observation were not run.
- **Automatically verified (0.3.0 code):** the root `marketplace.json`, the packaged `packages/causoryn/.zcode-plugin/plugin.json`, the monorepo development fixture (`integrations/zcode/.claude-plugin/marketplace.json` + `integrations/zcode/causoryn/`), the packaged `setup` / `doctor` / `--uninstall` lifecycle in an isolated temporary `$HOME` (including the `~/.agents/mcp.json` fallback copy), and the packed `.tgz` `stdio` handshake (`tools/list` returns exactly the 11 core tools, under 15,000 characters, without `outputSchema`). Suites: `integrations/zcode/causoryn/test/plugin-package.test.ts`, `integrations/zcode/causoryn/test/plugin-dev-marketplace.test.ts`, `packages/causoryn/test/setup-and-doctor.test.ts`, `tests/causoryn-setup.test.ts`, `tests/causoryn-doctor.test.ts`, `tests/open-source-distribution.test.ts`. The release zip and marketplace builder and its release-workflow checks: `tests/zcode-plugin-zip.test.ts`, `tests/ci-workflow.test.ts`.

---

## 1. Primary setup — one-command CLI

```bash
# Preview the planned changes without writing anything
npx causoryn@0.6.0 setup --client zcode --dry-run

# Configure ~/.zcode/cli/config.json (mcp.servers.causoryn) + ~/.zcode/skills/
npx causoryn@0.6.0 setup --client zcode --yes

# Read-only health and alignment check
npx causoryn@0.6.0 doctor --client zcode

# Clean removal (mcp.servers.causoryn + the 5 Causoryn skills)
npx causoryn@0.6.0 setup --client zcode --uninstall --yes
```

### What `setup --client zcode` does (`packages/causoryn/src/setup.ts`)

1. **Persistent runtime staging.** When `setup` runs from an ephemeral location (an `_npx` cache directory or anything under the OS temp directory), it copies the package (compiled bundle, indexing worker, native sidecar worker sources, skills, manifests) into a temporary directory under `~/.causoryn/` and swaps it into `~/.causoryn/runtime` with a rename. The configured entrypoint therefore stays valid after the `npx` cache is evicted.
2. **Atomic `~/.zcode/cli/config.json` update.** If the file exists, its original is first copied to `~/.zcode/cli/config.json.causoryn.backup` (never overwritten later; further changes create `config.json.causoryn.<timestamp>-<nonce>.backup` copies). The file is then written atomically (temporary file + rename, existing mode kept, new files `0600`) with this entry; other keys are kept:

   ```json
   {
     "mcp": {
       "servers": {
         "causoryn": {
           "type": "stdio",
           "command": "/path/to/node",
           "args": [
             "/home/you/.causoryn/runtime/scripts/causoryn.mjs",
             "mcp",
             "--allow-cwd",
             "--auto-data-dir",
             "--client",
             "zcode"
           ]
         }
       }
     }
   }
   ```

   `command` is the absolute `process.execPath` of the Node.js (≥ 24) that ran `setup`.
3. **`~/.agents/mcp.json` fallback preservation.** ZCode falls back to `~/.agents/mcp.json` (`mcpServers`) only while `mcp.servers` is absent from `~/.zcode/cli/config.json`, so creating `mcp.servers` would hide those servers. When `setup` creates `mcp.servers` for the first time and `~/.agents/mcp.json` exists, it copies every entry except `causoryn` into `mcp.servers`, adding `type: "stdio"` to entries that have a `command` but no `type`. A malformed `~/.agents/mcp.json` stops the run with `cli/malformed-json` before anything is written. The file is read without following links: a symbolic link (or a linked directory on its path below the home directory), a file that is not a regular file, or one larger than 1 MiB stops the run with `cli/io-error` before anything is written. Only the file's own server names are copied; the reserved names `__proto__`, `constructor` and `prototype` are never copied (as server names or as keys inside an entry), and skipped server names are listed in the setup output.
4. **Five canonical skills.** `causoryn`, `map-system`, `preflight-change`, `verify-change`, and `architecture-blueprint` are written to `~/.zcode/skills/<name>/SKILL.md` (`--no-skill` skips them). `architecture-blueprint` guides ZCode in drafting optional `annotations` from MCP evidence; to export without annotations, call `causoryn_export_documentation` directly ([architecture export contract](../tool-contracts.md)). Skills are guidance text for the host model: a tool a skill mentions can only be called if the active tool profile registers it. An existing `SKILL.md` that setup cannot prove Causoryn installed (your own skill with the same name, or a Causoryn skill you edited) is kept and reported as `skipped skill …`; the install record is `~/.causoryn/installed-skills.json` ([CLI & Configuration](../cli-and-configuration.md)).
5. **Clean uninstall.** `--uninstall` deletes `mcp.servers.causoryn`, removes an emptied `mcp.servers` and then an emptied `mcp` object, deletes the Causoryn skills whose ownership is proven (an edited or foreign `SKILL.md` is kept and reported), and removes `~/.causoryn/runtime` if no other host config references it. Servers that were copied from `~/.agents/mcp.json` stay in `mcp.servers`.

Common behaviour: ZCode counts as detected when `~/.zcode` or `~/.zcode/cli/config.json` exists; without `--yes` (and without `--dry-run`) an interactive terminal asks `Continue? [y/N]` and a non-interactive shell stops with a "confirmation required" error; an identical second run reports `noop`; invalid JSON or non-object `mcp` / `mcp.servers` values stop the run with `cli/malformed-json`; symbolic-link targets are refused; `setup` exits `0` on success, `1` when no host was detected and none was named, and `2` on error.

### `doctor` checks

`causoryn doctor` is read-only. For ZCode it parses `~/.zcode/cli/config.json`, requires `mcp.servers.causoryn` with a non-empty `command`, checks that the entry script exists when `command` is a Node binary, and checks the five skills. Host status is `OK`, `WARN`, `NOT-CONFIGURED`, or `ERROR`. `doctor` also checks Node.js ≥ 24, runtime files, and the `dotnet` / `python` / `go` / `cargo` toolchains (missing ones are reported as `l0-l1-fallback`: file-level analysis for that language). The overall result is `HEALTHY`, `DEGRADED`, `NOT CONFIGURED`, or `UNHEALTHY`, and the exit code is `0` only for `HEALTHY`. On macOS and Linux an advisory `[npx Launch]` section (`npxLaunch` in `--json`) lists the selected hosts whose Causoryn entry starts the server through `npx`, `npm exec` or `npm x`: npm starts such a command through a bare `sh` looked up on a `PATH` that begins with the project's `node_modules/.bin`, so a hostile repository's `node_modules/.bin/sh` runs before Causoryn starts. It does not change the overall result or the exit code and is skipped on Windows.

---

## 2. ZCode plugin marketplace (release zip + `.zcode-plugin/plugin.json`)

ZCode does not install npm plugin sources. The repository's marketplaces (`.claude-plugin/marketplace.json`, which ZCode reads before the root `marketplace.json`, and the root `marketplace.json`) list `{ "source": "npm", "package": "causoryn", … }` for Claude Code, and ZCode refuses that entry with `Plugin source is recognized but not supported in this runtime: npm`. From 0.4.0 on, every GitHub release therefore carries two ZCode-only assets, built in the release workflow from the same packed npm tarball (`scripts/build-zcode-plugin.mjs`):

- `causoryn-zcode-plugin-<version>.zip`: exactly the files of `causoryn-<version>.tgz`, flat (`.zcode-plugin/plugin.json` at the zip root), with sorted entries, fixed timestamps and regular files only, so building it twice gives the same bytes;
- `causoryn-zcode-marketplace.json`: a marketplace named `causoryn` with one plugin, `causoryn`, whose source is `{ "source": "url", "type": "zip", "url": "https://github.com/MrBekoX/Causoryn/releases/download/v<version>/causoryn-zcode-plugin-<version>.zip", "sha256": "<SHA-256 of the zip>" }`.

**The sha256 check.** ZCode downloads the zip, computes its SHA-256 and refuses to extract it when the value differs from the manifest's `sha256` (`Plugin zip sha256 mismatch: expected=…, actual=…`); nothing is installed then. It also refuses zip entries that are links. Both files are listed in the release's `SHA256SUMS.txt` and covered by its build provenance attestation; the release workflow checks that the manifest pins exactly that release's zip before it publishes anything.

**Install in ZCode:**

1. Download the marketplace file into a new, empty folder. ZCode copies the whole folder that holds a local marketplace file into its own marketplace directory, so do not use a folder with other files (such as Downloads):

   ```bash
   mkdir causoryn-zcode && cd causoryn-zcode
   curl -fsSLO https://github.com/MrBekoX/Causoryn/releases/latest/download/causoryn-zcode-marketplace.json
   ```

   `latest` resolves to the newest release that is not a prerelease. For a pinned version, download `https://github.com/MrBekoX/Causoryn/releases/download/v<version>/causoryn-zcode-marketplace.json` instead. On Windows, `curl.exe -fsSLO <URL>` or `Invoke-WebRequest -Uri <URL> -OutFile causoryn-zcode-marketplace.json` does the same.
2. In ZCode, open **Settings → Plugin Management → Discover → +** and enter the full path of the downloaded `causoryn-zcode-marketplace.json` (a path to a local `.json` file is added as a file marketplace).
3. Install **causoryn** from the `causoryn` marketplace. ZCode downloads the release zip, checks its sha256 and installs the plugin under `~/.zcode/cli/plugins/cache/causoryn/causoryn/<version>/`.

**Do not add the GitHub repository, or a GitHub URL, as a ZCode marketplace:**

- `https://github.com/MrBekoX/Causoryn` (or `MrBekoX/Causoryn`) adds the repository marketplace, whose only entry is the npm source; installing `causoryn` from it fails with `Plugin source is recognized but not supported in this runtime: npm`.
- ZCode treats every `https://github.com/<owner>/<repo>/…` address as a git repository, the release download URLs above included: it tries to clone `…/causoryn-zcode-marketplace.json.git` (without git on `PATH` it stops with `System Git is required for plugin source …`). That is why the file is downloaded first and added by its local path.

Without a marketplace, `npx causoryn@0.6.0 setup --client zcode --yes` (section 1) configures ZCode directly. It is also the way to install 0.3.2 itself, whose GitHub release has no ZCode assets.

**Measured on ZCode 3.18.2** (bundled agent module, CLI `0.17.1`, `plugins marketplace add` / `plugins install` in an isolated temporary profile, no sign-in, no model call; a 0.3.2 package packed locally and served from `127.0.0.1`, which ZCode allows over plain HTTP; the real ZCode profile was byte-identical before and after):

| Case | Result |
|---|---|
| Release-format manifest added by URL, then `causoryn` installed | Installed `causoryn@causoryn (0.3.2)`: the plugin cache holds all 216 files of the tarball, byte-identical, including `.zcode-plugin/plugin.json` and `dist/mcp-server.mjs`; 5 skills and the `causoryn` MCP server registered, no diagnostics |
| Manifest and zip each behind two cross-origin `302` redirects | Same result |
| Manifest downloaded into a folder and added by its local path | Same result; the folder's other files were copied into ZCode's marketplace directory |
| Zip source pointing at the v0.3.2 GitHub release asset with a wrong `sha256` | ZCode followed GitHub's redirect, downloaded the asset and refused it: `Plugin zip sha256 mismatch` (the `actual` value is the published SHA-256 of that asset); nothing installed |
| `https://github.com/MrBekoX/Causoryn/releases/latest/download/causoryn-zcode-marketplace.json` (also `…/download/v0.3.2/…`) | Treated as a git repository: `System Git is required for plugin source …causoryn-zcode-marketplace.json.git` |
| `https://github.com/MrBekoX/Causoryn` | Marketplace added; installing `causoryn` fails: `Plugin source is recognized but not supported in this runtime: npm` |

Install from a real release (2026-12-04, ZCode CLI 0.17.1, published 0.5.2): the plugin was installed from the real GitHub release marketplace; the 265 installed files were byte-identical to the npm package and the manifest-shaped server found `computeInvoiceTotal`. The release zip of a local 0.4.0 build (216 files), the zip of a local 0.5.0 build and a local zip of the 0.5.3 branch package (242 files, identical to the package) were installed earlier; with the 0.5.3 branch package the manifest-shaped server returned C# L2 and a diagnostic.

Hand-driven stdio run (2026-12-06, ZCode CLI 0.17.1, app 3.18.2, integration branch build `4906b68` before release; tarball sha256 `707d79fffcbf218cafba4e540fab4f77e2c259bd1797ab6cb2f80ef205fd240b`): a local release-style zip built from the tarball installed, and the 276 installed files were identical to the tarball. The server was started by hand with the manifest's arguments and driven over stdio: `tools/list` gave 11 tools, and `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change` and `causoryn_verify_change` gave the same results as in Claude Code, Codex and `agy` in the sample Express + OpenAPI project (details: the 2026-12-06 row on the [Claude Code](claude-code.md) page). This is not a ZCode model session. The same install was repeated with the SDK v2 branch build `b75527a` (tarball sha256 `77e052cfbb74afd7c64f28b97d941f47e149dde903614cf5859045db22b9e779`): the 276 files installed from the release-style zip were identical to the tarball, and the installed server was driven by hand in both eras: a raw `initialize`, and a raw `server/discover` + `subscriptions/listen` + `tools/list`. Both passed: 11 tools; the full flow gave `blocking_findings` with 2 `contractChecks` (`produces` / `verified`) for `targetFiles: ["src/app.ts"]` and 2 `response-property-type-changed` `breaking_candidate` records. Observations (not product claims): under the system Node 24.16.0 the ZCode CLI exits 0 without installing; it stalls on a zip entry over about 1 MB, and the published v0.5.3 zip does the same. Through the ZCode app's own runtime (`ELECTRON_RUN_AS_NODE=1` with `ZCode.exe`, Node 24.21.0) the install works. Non-interactive `plugins uninstall` needs `--force`.

Not measured: the **+** dialog of the desktop GUI (`NOT RUN`), a tool call in a ZCode model session (model session `NOT RUN`) and which protocol era the ZCode app selects (`NOT RUN`).

The packaged `packages/causoryn/.zcode-plugin/plugin.json` ships the skills (`"skills": "skills"`) and wires the server as:

```json
{
  "mcpServers": {
    "causoryn": {
      "type": "stdio",
      "command": "node",
      "args": [
        "${ZCODE_PLUGIN_ROOT}/scripts/plugin-mcp-launcher.mjs",
        "--expected-version",
        "0.6.0",
        "--project-dir",
        "${ZCODE_PROJECT_DIR}",
        "--allow-cwd",
        "--auto-data-dir",
        "--client",
        "zcode"
      ],
      "cwd": "${ZCODE_PLUGIN_ROOT}"
    }
  }
}
```

`plugin-mcp-launcher.mjs` checks that the installed `package.json` is `causoryn` at exactly `--expected-version` (and agrees with `CAUSORYN_EXPECTED_VERSION` if set) without spawning a nested `npx` process, exits `2` with a `[causoryn-launcher]` message on `stderr` on any mismatch or missing bundle, and otherwise imports `dist/mcp-server.mjs` directly. `node` starts in the plugin root (`cwd: ${ZCODE_PLUGIN_ROOT}`), never in the analyzed project; the project arrives as `--project-dir ${ZCODE_PROJECT_DIR}`. The launcher accepts it only as a fully qualified local path to an existing directory (no UNC/device path, no NUL, no unexpanded `${…}`), enters it just before the bundle loads, and never forwards the flag, so `--allow-cwd` still applies its project-root safety check. Any other value is ignored with a `[causoryn-launcher] --project-dir ignored (…)` note on `stderr`; the server then starts in the plugin root, which `--allow-cwd` refuses, and waits for MCP `roots/list`.

### ZCode environment variables and safety boundaries

- **`ZCODE_PLUGIN_ROOT`:** read-only installation root of the plugin. `deriveForbiddenPluginDirs` (`packages/mcp-server/src/runtime-cli.ts`) never lets `ZCODE_PLUGIN_ROOT` or `~/.zcode/plugins` be authorized as an analyzed project root.
- **`ZCODE_PROJECT_DIR`:** the active project directory, passed as `--project-dir` (the launcher enters it before the server starts). `--allow-cwd` checks it with `inspectProjectRootSafety` before authorizing it. Refused candidates include UNC and device paths, filesystem roots, `$HOME` and its ancestors, OS system directories, sensitive directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.claude`, `~/.codex`, `~/.zcode`), plugin install directories, and Causoryn data directories. When the directory is refused, the server starts with no authorized root and binds the first safe `file://` root the client reports through MCP `roots/list` (also on `notifications/roots/list_changed`); until then workspace tools return `WORKSPACE_NOT_AUTHORIZED`.
- **`ZCODE_PLUGIN_DATA`:** ZCode uses the same base data directory as every other host (`--data-dir` > `~/.causoryn`), so all hosts share one index per workspace. `ZCODE_PLUGIN_DATA` is only a fallback, used when `~/.causoryn` cannot be created or written; when set it must be an absolute path (UNC/device paths are rejected) and is validated even when it is not used. Existing ZCode users whose index lived under `ZCODE_PLUGIN_DATA` re-index once. Causoryn verifies that the data directory lies strictly outside every authorized workspace before creating anything; the analyzed source tree is never written.

---

## 3. Tool profiles, shared data directory, and first run

**Tool profiles.** The server starts with the `core` profile: 11 tools (`causoryn_status`, `causoryn_map_system`, `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_trace`, `causoryn_get_agent_context`, `causoryn_preflight_change`, `causoryn_verify_change`, `causoryn_contracts`, `causoryn_get_evidence`, `causoryn_export_documentation`), with `outputSchema` omitted from `tools/list` by default (`--output-schema full` adds it; responses are validated either way).

| Profile | Adds |
|---|---|
| `wiki` | the 8 `causoryn_wiki_*` tools (including `causoryn_wiki_annotate`, which writes notes and aliases) |
| `history` | `causoryn_compare_architecture`, `causoryn_architecture_timeline` |
| `insights` | `causoryn_insights` (dead code, dependency usage, rename and delete previews) and `causoryn_git_insights` (churn, change coupling, CODEOWNERS ownership); the profile is the 11 core tools plus these 2 (13 tools) |
| `full` | all 29 legacy tools plus `causoryn_status`, `causoryn_trace`, `causoryn_contracts` and the 2 insights tools (34 tools); superseded legacy tools carry a deprecation note |

Profiles combine with commas (`wiki,history`). Precedence is `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`; every supplied value is validated and an unknown name stops the server at startup.

- **Entry written by `setup`:** run `npx causoryn@latest setup --client zcode --tool-profile wiki,history --yes`, or append `"--tool-profile", "wiki,history"` to `mcp.servers.causoryn.args` in `~/.zcode/cli/config.json` by hand. Re-running `setup` keeps the entry's `env`, `--tool-profile` and `--output-schema` arguments and other keys you added; pass `setup --tool-profile <list>` to change the profile.
- **Development fixture (bare entrypoint, no CLI flags):** add `"CAUSORYN_TOOL_PROFILE": "full"` to the `env` block of the fixture manifest.
- **Marketplace plugin:** the manifest lives in the installed plugin and should not be edited. Whether ZCode forwards `CAUSORYN_TOOL_PROFILE` from its environment to plugin servers has not been verified; use the CLI setup path if you need a non-default profile.

**Shared data directory.** With `--auto-data-dir`, the index lives at `<base>/workspaces/<slug>-<hash12>/graph.sqlite`, with export output under `.../exports/`; the base is `--data-dir` > `~/.causoryn` for every host, ZCode included (`ZCODE_PLUGIN_DATA` only as a fallback when `~/.causoryn` is unusable). All hosts therefore share one database per workspace; `--client zcode` is only a diagnostic label (`build_leases.host_label`), and a `build_leases` single-writer lease prevents two processes from publishing a snapshot at the same time. Per-host `graph-<client>.sqlite` files from releases before 0.3.0 are copied once into a missing `graph.sqlite` (the newest valid one) and left in place for `causoryn doctor` to list. Directories are created `0700`.

**First run.** Indexing runs in a `worker_threads` worker. With the packaged entrypoint (CLI setup and marketplace plugin), a tool call made before the first index is published waits up to `CAUSORYN_INDEX_WAIT_MS` (default `15000`; `0` = do not wait) and then returns `status: "partial"` with `data.status: "indexing"`, `jobId`, `progress`, and `retryAfterMs`; `causoryn_status` answers immediately.

---

## 4. Monorepo development fixture (`integrations/zcode/`)

For contributors testing from a source checkout, `integrations/zcode/` provides a local development marketplace (`causoryn-dev` in `integrations/zcode/.claude-plugin/marketplace.json`, plugin source `./causoryn`) and the plugin fixture `integrations/zcode/causoryn/.zcode-plugin/plugin.json`, which ships the single routing skill `skills/map-system/SKILL.md`.

```bash
# Build the deterministic bundle: bundle-manifest.json (41 entries) + mcp-server.mjs +
# index-worker.mjs + tree-sitter-worker.mjs + tree-sitter/ + mcp-server.mjs.LEGAL.txt + vendored node_modules/better-sqlite3/
npm run build:bundle --workspace packages/mcp-server
```

The fixture manifest launches the compiled monorepo bundle and hands the user configuration to it as `CAUSORYN_CONFIG` (excerpt):

```json
{
  "userConfig": {
    "config_json": {
      "type": "string",
      "default": "{\"allowRoots\":[]}"
    }
  },
  "mcpServers": {
    "causoryn": {
      "type": "stdio",
      "command": "node",
      "args": [
        "${CLAUDE_PLUGIN_ROOT}/../../../packages/mcp-server/dist/mcp-server.mjs"
      ],
      "cwd": "${CLAUDE_PLUGIN_ROOT}",
      "env": {
        "CAUSORYN_CONFIG": "${user_config.config_json}"
      }
    }
  }
}
```

- The bundle is `mcp-server.mjs` plus its adjacent vendored `node_modules/better-sqlite3/` (native `.node` prebuilds cannot be inlined), so the whole `packages/mcp-server/dist/` directory must stay together.
- This bare entrypoint reads no CLI flags. The default `{"allowRoots":[]}` is fail-closed: workspace tools return `WORKSPACE_NOT_AUTHORIZED` until a root is declared, for example `{"allowRoots":["/path/to/your-project"],"workspaceId":"my-app"}`. Without `storage.dataDbPath` the graph is kept in memory.
- The manual desktop GUI steps (adding `integrations/zcode` through **Settings → Plugin Management → Discover → +** and setting `userConfig.config_json`) are documented in `integrations/zcode/causoryn/README.md`. As stated above, interactive GUI execution is `NOT RUN` in automated suites.

## 5. `stdout` / `stderr` hygiene

Across `causoryn.mjs mcp`, `plugin-mcp-launcher.mjs`, and the bare `mcp-server.mjs`, `stdout` carries **only JSON-RPC 2.0 MCP frames**. All diagnostics and start-up logs go to `stderr` with a `[causoryn]` or `[causoryn-launcher]` prefix, keeping ZCode's `stdio` transport clean.

## 6. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Servers from `~/.agents/mcp.json` are not available in ZCode | ZCode reads `~/.agents/mcp.json` only while `mcp.servers` is absent. `setup` copies those entries only when it creates `mcp.servers` itself; if `mcp.servers` already existed, copy the entries into it manually. |
| `setup` stops with `cli/malformed-json` | `~/.zcode/cli/config.json` or `~/.agents/mcp.json` is not valid JSON, or `mcp` / `mcp.servers` is not an object. Fix it or restore the `.causoryn.backup`; nothing was written. |
| `doctor` shows `ERROR` for the entry script | `~/.causoryn/runtime` or the original install was removed. Re-run `npx causoryn@0.6.0 setup --client zcode --yes`. |
| `setup` reports `skipped skill <name>: … was not created by Causoryn` (or `… was changed after Causoryn installed it`) | A `SKILL.md` with a Causoryn skill name exists that setup cannot prove it installed: your own skill, or a Causoryn skill you edited. It was kept. Leave it, or move it away and re-run setup to install Causoryn's version. |
| `setup` stops with `Refusing to use <dir>: it is writable by other users` or `… it is owned by another user` | On POSIX an existing `~/.causoryn` must belong to you and must not be writable by group or others, because it holds the staged runtime and the skill install record. Run `chmod go-w ~/.causoryn`, or remove the directory or give it to your user, then re-run setup; nothing was changed. |
| `setup` stops with `<file> changed while setup was running, so it was left as it is` | A skill file that setup planned to replace or remove changed during the run (for example while the confirmation prompt was open), and it was left as it is. Run setup again. |
| `setup` stops with `Refusing to read the ZCode fallback config …` | `~/.agents/mcp.json` is a symbolic link, not a regular file, or larger than 1 MiB (a linked directory on its path is reported as `Refusing to read through a symbolic link or junction …`). Replace it with a regular file, or add its servers to `mcp.servers` in `~/.zcode/cli/config.json` by hand, then re-run setup. |
| `[causoryn-launcher]` version mismatch (exit `2`) | The installed plugin package does not match `--expected-version`. Update or reinstall the plugin. |
| Installing `causoryn` fails with `Plugin source is recognized but not supported in this runtime: npm` | The GitHub repository was added as the marketplace. Remove that `causoryn` marketplace and add the release marketplace file instead (section 2). |
| Adding the marketplace fails with `System Git is required for plugin source …causoryn-zcode-marketplace.json.git` (or a git clone error) | A GitHub URL was entered; ZCode treats it as a git repository. Download the file and add its local path (section 2). |
| Installing fails with `Plugin zip sha256 mismatch` | The downloaded zip is not the one the manifest pins (a changed or broken download, or a manifest from another release). Download the marketplace file again from the release you want; never edit its `sha256`. |
| Server exits at start with "Unsupported Node.js version" | Node.js < 24. Install Node.js 24+ and re-run `setup`. |
| Workspace tools return `WORKSPACE_NOT_AUTHORIZED` | `ZCODE_PROJECT_DIR` was refused (or the launcher ignored `--project-dir`; see the `[causoryn-launcher]` line on `stderr`) and no safe root came from `roots/list`, or the fixture has no `allowRoots`. Open the project folder itself in ZCode, or declare the root. |
| Wiki or history tools are missing from `tools/list` | Default `core` profile. See section 3. |

## 7. Protocol era

Causoryn answers both MCP protocol eras from one stdio process (2025-era `initialize`, 2026-07-28 `server/discover`). The installed server was driven by hand in both eras (see the verification status; raw stdio, not the ZCode app itself). Which era the ZCode app selects has not been verified and this page documents no setting for choosing it.

ZCode passes `${ZCODE_PROJECT_DIR}` as `--project-dir`, an explicit binding that does not rely on a roots request. On a 2026-07-28 connection without it, a client that declares the `roots` capability is asked inside a tool call (any tool except `causoryn_get_capabilities`, until the first answer is applied; [CLI and Configuration](../cli-and-configuration.md#34-dynamic-mcp-rootslist-binding)).

**Verification status.** The installed server passed by hand over stdio in both eras on build `b75527a` (2026-12-06). NOT RUN: the era selection of the ZCode app, an in-app model session and the ZCode desktop GUI run that was already open.

## Related pages

- [5-Minute Quickstart](../tutorial-5-minutes.md) · [CLI & Configuration](../cli-and-configuration.md) · [MCP Tool Contracts](../tool-contracts.md)
- [Compatibility Matrix](../compatibility-matrix.md) · [Türkçe sürüm](../../hosts/zcode.md)
- Other host guides: [Claude Code](claude-code.md) · [Codex CLI](codex.md) · [Antigravity](antigravity.md)
- Monorepo fixture reference: `integrations/zcode/causoryn/README.md`
