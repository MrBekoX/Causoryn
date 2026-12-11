# Antigravity Host Integration — `plugin.json` + `mcp_config.json`

> **Language:** [Türkçe](../../hosts/antigravity.md) | **English** · [Documentation Hub](../README.md) · [Compatibility Matrix](../compatibility-matrix.md)

> **Status:** reflects Causoryn 0.6.0 (default `core` tool profile with 11 tools; one shared per-workspace `graph.sqlite` for all hosts). `agy plugin validate --strict` was run with `agy` 1.5.16 and the host's server launch behaviour was measured with a stub plugin (2026-11-30, Windows); live Antigravity sessions that start Causoryn ran on Windows with `agy` 1.5.16, 1.5.20 and 1.5.24 (section 3); `agy` on macOS and a live install of the repository-root plugin are **`NOT RUN`**. No live host run exists for 0.6.0: the live four-host run is `NOT RUN`, and 0.6.0 is covered by the automated CI only.

> **Sources checked for this page:** `packages/causoryn/src/{setup.ts,doctor.ts}`, root `plugin.json` / `mcp_config.json` / `mcp.json` / `server.json`, `packages/causoryn/{plugin.json,mcp_config.json}`, `packages/causoryn/scripts/{causoryn-plugin,causoryn-plugin.cmd}`, `scripts/{causoryn-antigravity,causoryn-antigravity.cmd}`, `integrations/antigravity/causoryn/{plugin.json,mcp_config.json,README.md}`, `integrations/antigravity/causoryn/test/antigravity-plugin.test.ts`, `tests/{host-manifest-launch-safety,antigravity-root-launcher}.test.ts`, `packages/mcp-server/src/{stdio.ts,cli-stdio.ts,runtime-cli.ts,config.ts}`, `packages/mcp-server/scripts/build-bundle.mjs`. Loader behaviour is taken from the Antigravity built-in plugin documentation (`agy-customizations/docs/plugins.md`, `plugin/SKILL.md`) and from measurements on `agy` 1.5.16 (section 3).

Causoryn is a local, deterministic MCP server for code intelligence. It makes no LLM or network API calls. Antigravity uses the model the user selects; Causoryn never selects or overrides models.

## 1. End-user quick setup (`npx causoryn@0.6.0 setup`)

```bash
# Preview the planned changes without writing anything
npx causoryn@0.6.0 setup --client antigravity --dry-run

# Register the server in ~/.gemini/config/mcp_config.json and install the 5 skills into ~/.gemini/config/skills/
npx causoryn@0.6.0 setup --client antigravity --yes

# Read-only health and alignment check
npx causoryn@0.6.0 doctor --client antigravity

# Clean removal (mcpServers.causoryn + the 5 Causoryn skills)
npx causoryn@0.6.0 setup --client antigravity --uninstall --yes
```

### What `setup --client antigravity` writes

`setup` adds the `causoryn` key (or updates only `command` and `args` of an existing entry, keeping its other keys) in `mcpServers` of the primary `~/.gemini/config/mcp_config.json`, and of the secondary `~/.gemini/antigravity/mcp_config.json` **only if that file already exists**. Other keys are kept. The entry has no `type` field:

```json
{
  "mcpServers": {
    "causoryn": {
      "command": "/path/to/node",
      "args": [
        "/home/you/.causoryn/runtime/scripts/causoryn.mjs",
        "mcp",
        "--allow-cwd",
        "--auto-data-dir",
        "--client",
        "antigravity"
      ]
    }
  }
}
```

- **Detection:** Antigravity counts as detected only when `~/.gemini/antigravity` or `~/.gemini/config/mcp_config.json` exists. A bare `~/.gemini` directory (for example from Gemini CLI) is not treated as Antigravity (`detectInstalledClients`, covered by `tests/causoryn-setup.test.ts`).
- **Absolute Node binary:** `command` is the `process.execPath` of the Node.js that ran `setup` (Node.js ≥ 24 is required).
- **Persistent runtime:** when `setup` runs from an `_npx` cache or the OS temp directory, it first copies the package to `~/.causoryn/runtime` and points `args[0]` there, so the registration survives `npx` cache eviction.
- **Skills:** `causoryn`, `map-system`, `preflight-change`, `verify-change`, and `architecture-blueprint` are written to `~/.gemini/config/skills/<name>/SKILL.md` (`--no-skill` skips them). `architecture-blueprint` guides the selected Antigravity model in drafting optional `annotations` from MCP evidence; the server renders repeatable output from the same snapshot and export inputs. To export without annotations, call `causoryn_export_documentation` directly ([architecture export contract](../tool-contracts.md)). Skills are guidance text for the host model: a tool a skill mentions can only be called if the active tool profile registers it. An existing `SKILL.md` that setup cannot prove Causoryn installed (your own skill with the same name, or a Causoryn skill you edited) is kept and reported as `skipped skill …`; the install record is `~/.causoryn/installed-skills.json` ([CLI & Configuration](../cli-and-configuration.md)).

### How `setup` and `doctor` behave

- **Confirmation:** without `--yes` (and without `--dry-run`), an interactive terminal shows the plan and asks `Continue? [y/N]`; a non-interactive shell stops with a "confirmation required" error and writes nothing.
- **Backups:** before an existing config is modified for the first time, the original is copied to `mcp_config.json.causoryn.backup` next to it. That file is never overwritten; later modifications create additional `mcp_config.json.causoryn.<timestamp>-<nonce>.backup` copies.
- **Atomic, idempotent, fail-closed:** temporary file + rename with the existing file mode kept (new files `0600`); an identical second run reports `noop`; invalid JSON or a non-object `mcpServers` stops the run with `cli/malformed-json`; symbolic-link targets are refused. `setup` exits `0` on success, `1` when no host was detected and none was named, and `2` on error.
- **Uninstall:** removes `mcpServers.causoryn` from both files (an empty `mcpServers` object remains), the Causoryn skills whose ownership is proven (an edited or foreign `SKILL.md` is kept and reported), and `~/.causoryn/runtime` when no other host config still references it.
- **`doctor`** (read-only) reports the Antigravity host as `OK`, `WARN`, `NOT-CONFIGURED`, or `ERROR`. The MCP entry is looked up in the primary file; the secondary file, when present, is only checked for being valid JSON with a usable `causoryn.command`. It also checks Node.js ≥ 24, runtime files, and the `dotnet` / `python` / `go` / `cargo` toolchains (missing ones are reported as `l0-l1-fallback`, meaning file-level analysis for that language). The overall result is `HEALTHY`, `DEGRADED`, `NOT CONFIGURED`, or `UNHEALTHY`; the exit code is `0` only for `HEALTHY`. On macOS and Linux an advisory `[npx Launch]` section (`npxLaunch` in `--json`) lists the selected hosts whose Causoryn entry (for Antigravity, the entry of either config file) starts the server through `npx`, `npm exec` or `npm x`: npm starts such a command through a bare `sh` looked up on a `PATH` that begins with the project's `node_modules/.bin`, so a hostile repository's `node_modules/.bin/sh` runs before Causoryn starts. It does not change the overall result or the exit code and is skipped on Windows.

## 2. Installing from the repository root or the npm package directory

End users can also point Antigravity's plugin loader at the repository root (`https://github.com/MrBekoX/Causoryn`) or at an installed `causoryn` npm package directory. Both `mcp_config.json` files start the server through a launcher named relative to the plugin root; their shapes are pinned by `tests/host-manifest-launch-safety.test.ts` and `tests/open-source-distribution.test.ts`. Starting these plugins in an Antigravity session has **not** been executed yet (section 3).

| Location | `plugin.json` | `mcp_config.json` server launch |
|---|---|---|
| Repository root | `name`, `displayName`, `version` `0.6.0`, `description`, `author`, `homepage`, `repository`, `suggestedPrompts` | `"command": "scripts/causoryn-antigravity"`, `"cwd": "${PLUGIN_ROOT}"`, constant arguments `causoryn@0.6.0 mcp --allow-cwd --auto-data-dir --client antigravity`; the launcher runs `npx -y --ignore-scripts --prefix <PLUGIN_DATA> causoryn@0.6.0 mcp --allow-cwd --auto-data-dir --client antigravity` |
| `packages/causoryn` (published npm package) | Same fields | `"command": "scripts/causoryn-plugin"`, `"cwd": "${PLUGIN_ROOT}"`, constant arguments `--expected-version 0.6.0 --allow-cwd --auto-data-dir --client antigravity`; the launcher runs `node scripts/plugin-mcp-launcher.mjs` |

**Why a launcher (measured on agy 1.5.16, section 3):** Antigravity looks a `command` without a separator (`node`, `npx`) up through `PATH` from its own process directory. When a `node.exe`/`node.cmd` sits there, or a relative `PATH` entry (`bin`, `.`) reaches one, Go's `os/exec` lookup is refused (`ErrDot`) and the server does not start at all: the planted file did not run, but a repository could make the plugin unusable. A relative `command` that contains a separator is joined to the plugin root instead and started with the real `node` in the plugin root in every scenario; on Windows the extensionless `bin/launch` resolved to the sibling `.cmd` through `PATHEXT`. Antigravity does not expand `${PLUGIN_ROOT}` in `command` (only in `args`, `env` and `cwd`) and puts `PLUGIN_ROOT` and `PLUGIN_DATA` (forward slashes, `C:/path/…`) into the server's environment. Both manifests therefore name a launcher relative to the plugin root: on Windows `PATHEXT` selects the sibling `.cmd`, which Windows starts the way it starts every batch file given to CreateProcess: `%SystemRoot%\system32\cmd.exe /c "<path>" <args>` (a `.cmd` started that way recorded exactly this `%cmdcmdline%`), without `/d`, so the user's `cmd.exe` AutoRun runs first, and without `/v:OFF`, so delayed expansion follows the registry; on POSIX the `sh` script runs directly (git mode `100755`; `agy plugin install` kept mode `755` with agy 1.5.20 on WSL).

- **`scripts/causoryn-plugin` (npm package):** the launcher the Codex plugin uses as well. It changes to the plugin root before it looks `node` up, so an empty, `.` or other relative `PATH` entry resolves inside the installed plugin, and then starts `scripts/plugin-mcp-launcher.mjs`. That launcher checks that the installed `package.json` is `causoryn` at exactly `--expected-version` (and agrees with `CAUSORYN_EXPECTED_VERSION` if set) and imports `dist/mcp-server.mjs` directly without a nested `npx` process. The `.cmd` turns delayed expansion off before it reads its own path, so a `!` in the install path is kept when the registry turns delayed expansion on (from 0.4.0; the 0.3.2 file fails closed there). `packages/causoryn/test/plugin-root-launcher.test.ts` starts it the way CreateProcess does, `cmd.exe /c "<path>" <args>` without `/d`, with delayed expansion off and on (only the Codex block keeps Codex's `/e:ON /v:OFF /d`).
- **`scripts/causoryn-antigravity` (repository root):** changes to the plugin root first and then looks `npx` up. npm's prefix is the `PLUGIN_DATA` Antigravity exports, so the analyzed project's `.npmrc`, `node_modules` and `node_modules/.bin` take no part in resolving the server (`--ignore-scripts`: the published `causoryn` package has no dependencies and no install scripts; the SQLite native addon ships prebuilt inside `dist/`). The launcher removes its own helper variables before `npx` starts. When `PLUGIN_DATA` is unset, empty, relative or a network path (`//host`), the launcher writes `[causoryn-antigravity] refusing to start: …` to `stderr` and exits `2`. The Windows `.cmd` reads the value with delayed expansion (substituted after the line is parsed) and refuses a value that does not start with a drive letter, `:` and a separator (relative, drive-relative, root-relative, UNC or device paths) or that holds a double quote, a line feed (LF), a carriage return (CR) or a trailing backslash; the value is only put on the command line inside quotes, never through `%*`. Two edges of that check: cmd.exe compares the drive letter without regard to case, so it also accepts U+212A KELVIN SIGN as a letter, which Node then reads as a relative path inside the plugin root (harmless: the prefix then lies inside the plugin); and a value of about 8,000 characters or more exceeds cmd.exe's line length, so the launcher stops before `npx` (exit `255` with `The input line is too long.`, or the refusal with exit `2`; measured: fail closed). `tests/antigravity-root-launcher.test.ts` runs both launchers with a stub `npx` on an absolute `PATH` entry instead of the network: `npx`/`node` planted in a repository and its `bin/`, `.`, `bin` and empty `PATH` entries, started in the plugin root and in the repository, delayed expansion off and on, special-character and hostile `PLUGIN_DATA` values.
- **Constant arguments only:** the Windows launchers are `.cmd` files and `cmd.exe` parses `%*` again, so no manifest passes a host-substituted value (a path) through them. The bytes of every launcher are pinned by sha256 in `tests/host-manifest-launch-safety.test.ts`.
- **Drive-relative `PATH` entries:** an entry such as `C:bin` or `C:.` is resolved against the current directory of that drive, which Antigravity passes on from the shell it was started in (the hidden `=C:` variables); `cd /d` changes it only for the plugin root's drive. Before they look `node`/`npx` up, both `.cmd` launchers therefore reset the current directory of every drive that is not at its root (tested with the plugin root and the repository on different drives and an inherited `=C:` naming the repository). The 0.3.2 launchers lack this: there a repository on another drive than the plugin root could supply `node`/`npx` when the user's `PATH` holds a drive-relative entry for the repository's drive and Antigravity was started from a shell whose current directory on that drive was the repository. Residual: such an entry now resolves against that drive's root directory, which a repository cannot supply; `causoryn doctor` lists every `PATH` entry that is not fully qualified (empty entries included).
- **What the `cmd.exe /c` start leaves open (residuals):** (a) cmd.exe runs the user's Command Processor `AutoRun` (`HKLM`/`HKCU\Software\Microsoft\Command Processor`) before the launcher; an AutoRun that writes to `stdout` (for example `chcp 65001` without `>nul`) prints before the first JSON-RPC line and breaks the MCP protocol for every MCP server started from a `.cmd` file, Causoryn's included. `causoryn doctor --client antigravity` warns on Windows when an AutoRun is set. (b) cmd.exe parses the quoted install path on its own `/c` line: an install path that holds `&`, `^` or a defined `%NAME%`, or, with delayed expansion turned on in the registry, a defined `!NAME!`, is not found and nothing starts (fail closed; measured: spaces, `( )`, an undefined `!x!` and `!` with delayed expansion off start normally).
- **Workspace:** the server's working directory is the plugin root; `--allow-cwd` refuses it as a plugin install directory and the workspace is bound through MCP `roots/list`. agy sends `[<agy process directory>, <session directory>]` when the two differ; with `--client antigravity` Causoryn considers only the last root (the session directory) and stays unbound when that root is unsafe (for example `$HOME`) instead of falling back to agy's own process directory; every other client binds the first safe root. The repository-root plugin runs `causoryn@0.6.0` from npm, which applies the same rules.
- **Visible startup refusals:** when `plugin-mcp-launcher.mjs` or the server refuses to start (Node.js version, version pin, package, server bundle, CLI arguments, `CAUSORYN_CONFIG`), the reason goes to `stderr` and every JSON-RPC request of the host up to and including `initialize` is answered with error `-32000` `Causoryn could not start: <reason>`, so the host gets the reason instead of only a closed connection (how Antigravity displays it was not measured; the server-side refusals apply from 0.4.0). The `[causoryn-antigravity]` refusal (missing or invalid `PLUGIN_DATA`) is only the `stderr` line and exit `2`; no Node runs at that point.

Two further root manifests serve other MCP clients: `mcp.json` (portable `mcpServers.causoryn` with `type: "stdio"`, `cwd: ${PLUGIN_ROOT}` and `npx -y --ignore-scripts --prefix ${PLUGIN_DATA} causoryn@0.6.0 mcp --allow-cwd --auto-data-dir`) and `server.json` (MCP Registry entry `io.github.mrbekox/causoryn`, npm package `causoryn`, `stdio` transport, runtime arguments `--ignore-scripts --prefix=~/`, package arguments `mcp --allow-cwd --auto-data-dir`, environment variable `NoDefaultCurrentDirectoryInExePath=1`). The registry format has no working-directory or plugin-root field, so a registry client may run `npx` in the project directory. `--prefix=~/` (expanded by npm itself) makes npm use the home directory as the project, so the project's `.npmrc` and a committed `node_modules/causoryn` no longer decide what npm runs; the server still starts in the client's working directory, so `--allow-cwd` keeps binding the workspace. `NoDefaultCurrentDirectoryInExePath=1` keeps `cmd.exe` on Windows from searching the project directory for `causoryn` or `node`. npm still puts `<cwd>/node_modules/.bin` on `PATH`, so the package's bin is a launcher without a shebang (`scripts/causoryn.cmd`, read by POSIX `sh` and by `cmd.exe`) that starts the CLI with the absolute Node npm runs (`npm_node_execpath`) instead of a `node` found on `PATH`, passing Node no option (worker threads inherit them). On Windows it never lets `cmd.exe` parse the arguments again: it echoes them unparsed in UTF-8 into two files under `%LOCALAPPDATA%\causoryn\argv` (by default writable only by the user, SYSTEM and administrators; whoever can write those files chooses the arguments) and Node takes them from there, so they reach the CLI exactly as before; only an argument with a `FOR` variable reference (`%~`, `%#`, `%]`) is refused (exit `2`). Documented residuals: on POSIX the registry entry gives no protection against a hostile repository, because npm starts the command through a bare `sh` found on that `PATH` and the repository's `node_modules/.bin/sh` runs first (Causoryn reports it afterwards: when npm exec started the server with a `PATH` whose first `sh` is not the system shell, or that lists a `node_modules/.bin/sh` before it, the server writes one `stderr` line and adds a `causoryn_status` warning, and `causoryn doctor` warns under `[npx Launch]`); the client resolves `npx` itself; a global install run from PowerShell or Git Bash goes through `cmd.exe /c`, which acts on `&`, `|`, `<`, `>`, `^` and `%NAME%` in an argument without spaces; and a client that starts the installed bin without a shell can get `Exec format error` (no shebang; for example on macOS). `causoryn setup` avoids all of them by registering the absolute Node binary and runtime path.

---

## 3. Verification status — `agy` 1.5.16 measurements and the steps still `NOT RUN`

**The `agy` CLI is installed on the verification host: `agy` 1.5.16 (Windows).** The launch measurements were made with a signed-in account, without a model call, using a stub plugin with several servers; each server recorded which `node` started it, in which directory and with which MCP roots. These measurements used a stub plugin; the live Antigravity sessions of the Causoryn plugin itself are recorded in the table below and in item 4 of the verification limits.

| Measurement (agy 1.5.16, Windows) | Result |
|---|---|
| Bare `"command": "node"` (with or without `cwd`), with a `node.exe`/`node.cmd` in agy's process directory or reached through a relative `PATH` entry (`bin`, `.`) (6 scenarios) | The server **did not start at all** (Go `os/exec` `ErrDot`); the planted file did not run |
| Relative `command` with a separator: `bin/launch.cmd`, `bin\launch.cmd` and the extensionless `bin/launch` | Joined to the plugin root; started with the real `node` and `cwd` = plugin root in all 6 scenarios and in clean runs (the extensionless form resolved to the `.cmd` through `PATHEXT`) |
| `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` | Expanded in `args`, `env` and `cwd`, not in `command`; the server's environment holds `PLUGIN_ROOT` and `PLUGIN_DATA` (forward slashes, `C:/path/…`) |
| MCP roots sent to plugin servers | `[<agy process directory>, <session directory>]` when the two differ, for example `["file:///…/hostcwd","file:///…/repo"]`; a single root when they are the same |
| A repository's own `.agents/mcp_config.json` and `.agents/plugins/<x>` | Not started |
| `agy plugin install <dir>` (Linux, WSL, agy 1.5.20) | Mode `755` kept (`444` → `644`); a POSIX launcher stays executable |

`agy plugin validate --strict` (no sign-in; isolated `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA` and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, so agy does not read the token from Windows Credential Manager):

| Directory | Result |
|---|---|
| `packages/causoryn` (the package staged by `build-package`) | `✔ Validation passed` — `skills 5 · agents 0 · rules 0 · hooks 0 · mcpServers 1 · sidecars 0` |
| `integrations/antigravity/causoryn` (after removing `mcp.json`) | `✔ Validation passed` — `skills 0 · agents 0 · rules 0 · hooks 0 · mcpServers 1 · sidecars 0` |
| Repository root | Fails (exit `1`): `⚠ mcp.json: never loaded: mcp.json is read only for Agent Plugins plugins (plugin.json "$schema": …). Move the servers to mcp_config.json` → `Error: validation failed in strict mode: 1 warning`. The root `mcp.json` stays because it serves other MCP clients; Antigravity starts the server from `mcp_config.json` |

All three also show the informational note `plugin.json: no logo` (it does not fail strict validation).

Live Antigravity sessions (Windows, the user's account, with model calls; the configuration was restored after every run):

| Date | `agy` | Package | What ran | Result |
|---|---|---|---|---|
| `2026-11-30` | `1.5.16` | local build of the next release (package directory) | `agy plugin install`; `agy -p` in a sample project (one-run `--settings` permission) | Server `causoryn_causoryn` started through `scripts/causoryn-plugin` and the session root was bound; `causoryn_status`, `causoryn_find_symbols` and `causoryn_get_symbol_context` were called. Then `agy plugin uninstall`; the user configuration was unchanged by hash |
| `2026-12-01` | `1.5.20` | local build of 0.5.0 | `agy -p` in a sample project | `causoryn_find_symbols`, `causoryn_get_symbol_context` and `causoryn_map_system` answered correctly; the permission needed is `mcp(causoryn_causoryn/*)` |
| `2026-12-04` | `1.5.20` | published `causoryn@0.5.2` | `agy -p` in a sample project | The same three tools were called and the answer was right. The first `agy plugin install` failed with "Access is denied", the second attempt succeeded. `mcp_config.json` was restored byte-identical to its backup |
| `2026-12-04` | not recorded in the log | 0.5.3 branch package (before release), project with a C# sample | `agy -p` with `get_agent_context` and `get_evidence` added to the permission list | `TaxCalculator.Apply` and its Roslyn-verified caller were found and the `Generated.cs` diagnostic was reported; `mcp_config.json` was restored byte-identical to its backup |
| `2026-12-06` | `1.5.24` | integration branch build `4906b68` (before release; tarball sha256 `707d79fffcbf218cafba4e540fab4f77e2c259bd1797ab6cb2f80ef205fd240b`, bundle pin `2ba34308…`) | plugin installed from a local marketplace (the first `agy plugin install` failed once with "rename … Access is denied", the retry worked); `agy -p` in a sample Express + OpenAPI project calling `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change`, then an edit (`Order.total` from `number` to `string`) and `causoryn_verify_change` with `checks: ["contracts"]` and the `preflightId` | The server listed 11 tools. `preflight_change` with `targetFiles: ["src/app.ts"]` gave 2 `contractChecks` (both `produces` / `verified`); with the symbol `getOrder` it gave 0 (the documented `app` receiver limit: the anchor attaches to the file). Verify gave `blocking_findings`: the contracts check was `evaluated` with 2 `response-property-type-changed` `breaking_candidate` drift records |
| `2026-12-06` | `1.5.25` | SDK v2 branch build `b75527a` (before release; tarball sha256 `77e052cfbb74afd7c64f28b97d941f47e149dde903614cf5859045db22b9e779`, bundle `aa371ac5…`) | plugin installed from a local marketplace; the same call sequence with `agy -p` in the Express + OpenAPI sample project (`causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change`, an edit and `causoryn_verify_change`) | `agy` 1.5.25 sends `server/discover` (2026-07-28). The first `tools/call` got `input_required` with `roots` in `inputRequests`; `agy` retried with `roots` in `inputResponses` and the workspace bound. The full run passed and gave the same results as the earlier `2026-12-06` row (11 tools; 2 `contractChecks`; `blocking_findings` with 2 `breaking_candidate` records). `agy` also sends the 2025-era `notifications/roots/list_changed` on the 2026-07-28 connection (about 6.6 s after `server/discover` in the measurement); see section 11 |

Rule applied: steps that were not executed are reported explicitly.

**Verification boundary:**

1. **Direct `stdio` protocol verification (automated, 0.3.0 code):** after `npm run build:bundle --workspace packages/mcp-server` stages `integrations/antigravity/causoryn/scripts/mcp-server.mjs` (plus `index-worker.mjs` and the vendored `better-sqlite3`), `integrations/antigravity/causoryn/test/antigravity-plugin.test.ts` spawns a real child process in the plugin directory with the exact `command`, `args`, and `env` from `mcp_config.json` and checks: `initialize` → `serverInfo.name` `causoryn` and the current `SERVER_VERSION`; `tools/list` → exactly the 11 `core` tools; `causoryn_status` → `status: "ok"` with `data.authorized: false`; `causoryn_map_system` → `WORKSPACE_NOT_AUTHORIZED`; exactly four JSON-RPC 2.0 lines on `stdout`; the ready message on `stderr`; exit code `0`. The test is skipped when the bundle has not been staged.
2. **Packaged `setup` / `doctor` / `--uninstall`:** verified in an isolated temporary `$HOME` (`packages/causoryn/test/setup-and-doctor.test.ts`, `tests/causoryn-setup.test.ts`, `tests/causoryn-doctor.test.ts`). The real `~/.gemini` profile of the verification host was not modified.
3. **Manifest shapes and launchers (automated):** `tests/host-manifest-launch-safety.test.ts` pins both Antigravity manifests to their exact shape; its end-to-end tests resolve the command as Antigravity does (joined to the plugin root, `PATHEXT`), start the staged package and bind the session directory from the roots `[agy start directory, session directory]` (the repository-root test uses a stub `npx` instead of the network). `packages/causoryn/test/plugin-root-launcher.test.ts` and `tests/antigravity-root-launcher.test.ts` run the launchers against the planted `node`/`npx` matrix.
4. **Live Antigravity sessions:** recorded in the table above (Windows, `agy` 1.5.16, 1.5.20, 1.5.24 and 1.5.25; the `causoryn_preflight_change` and `causoryn_verify_change` calls are in the 2026-12-06 row). Still `NOT RUN`: `agy` on macOS, a live install of the repository-root plugin, and a record for `agy plugin list`.

## 4. Prerequisites for the monorepo fixture

1. **`agy` CLI** — `agy plugin validate --strict` runs without signing in (section 3); `install` / `list` and a live session need a signed-in account. The built-in Antigravity plugin loader reads `plugin.json` + `mcp_config.json` directly from the plugin directory.
2. **Node.js ≥ 24** (root `package.json` → `engines.node`).
3. **Compiled and staged bundle:** `npm run build:bundle --workspace packages/mcp-server`. The script is defined only in `packages/mcp-server/package.json`; running it at the root without `--workspace` fails with `Missing script`. It writes `bundle-manifest.json` (41 SHA-256 entries), `mcp-server.mjs`, `index-worker.mjs`, `tree-sitter-worker.mjs`, `tree-sitter/`, `mcp-server.mjs.LEGAL.txt`, and `node_modules/better-sqlite3/` (LICENSE, `package.json`, `lib/`, `prebuilds/`) under `packages/mcp-server/dist/`, then copies the same files into `integrations/antigravity/causoryn/scripts/` (gitignored). The artifact is **not a standalone file**: `better-sqlite3` is a native addon whose `.node` binaries esbuild cannot embed, so `mcp-server.mjs` must travel with its adjacent `node_modules/better-sqlite3/` directory.

## 5. Monorepo fixture layout (`integrations/antigravity/causoryn/`)

| Component | Status |
|---|---|
| `plugin.json` | Present (`$schema` omitted; only keys the built-in loader accepts) |
| `mcp_config.json` | Present (the only MCP definition, read by the built-in loader; `"${PLUGIN_ROOT}/scripts/mcp-server.mjs"`) |
| `mcp.json` | Absent: `agy plugin validate --strict` reports an `mcp.json` in a plugin without the Agent Plugins `$schema` as `mcp.json: never loaded` and strict validation fails |
| `README.md` | Present (setup, security model, and verification status) |
| `scripts/mcp-server.mjs` (+ `index-worker.mjs`, `node_modules/better-sqlite3/`, `bundle-manifest.json`) | Staged deterministically by `npm run build:bundle --workspace packages/mcp-server` (gitignored) |
| `skills/` | Not part of the fixture. The five canonical skills are published in the repository `skills/` directory and in the `packages/causoryn` package. |
| `agents/`, `rules/`, `hooks.json` | Not included (optional, not started) |

**Manifest and path resolution:**

- The built-in Antigravity plugin loader (`agy-customizations/docs/plugins.md`, `plugin/SKILL.md:200-266`) reads **`mcp_config.json`** at the plugin root and expands `${PLUGIN_ROOT}` to the plugin directory (`mcp-app-development/SKILL.md`), so the entry is `"${PLUGIN_ROOT}/scripts/mcp-server.mjs"`. A bare relative path (`scripts/mcp-server.mjs` without the token) would be resolved by `node` against the host's working directory, which can be an analyzed repository; the fixture test rejects that form.
- MCP server names share one namespace across Antigravity plugins (`plugin/SKILL.md:304-306`), so the manifest uses the plugin-specific key **`causoryn`** rather than a generic name.
- This development fixture starts the staged bundle with a bare `node`. When a planted `node` sits in agy's process directory or is reached through a relative `PATH` entry, Antigravity does not start this server (section 3; the file does not run). The shipped plugins use the plugin-root launchers for that reason (section 2).

### `plugin.json` (exact fixture contents)

```json
{
  "name": "causoryn",
  "displayName": "Causoryn",
  "version": "0.6.0",
  "description": "Local, evidence-backed codebase and change intelligence via MCP.",
  "suggestedPrompts": [
    "Map this workspace and show evidence for critical dependencies",
    "Run a change preflight for the selected endpoint",
    "Verify my working-tree changes against architecture contracts"
  ]
}
```

| Field | Value | Purpose |
|---|---|---|
| `name` | `causoryn` | Globally unique plugin key |
| `displayName` | `Causoryn` | Loader UI title |
| `version` | `0.6.0` | Kept in sync with `packages/mcp-server/src/version.ts` (`SERVER_VERSION`) |
| `description` | `Local, evidence-backed codebase and change intelligence via MCP.` | Loader card text |
| `suggestedPrompts` | Three starter prompts | Loader card / detail view |

**Why `$schema` is omitted:** the built-in loader (`plugin/SKILL.md:228-266`) accepts only `name`, `description`, `logo`, `suggestedPrompts`, `displayName`, `version`, `author`, `homepage`, `repository`, and `disabled` as top-level keys and silently discards unknown fields (including `$schema` and `mcpServers`). The fixture test enforces this allowlist and rejects `$schema` or `mcpServers` in `plugin.json`.

### `mcp_config.json` (primary — built-in loader)

```json
{
  "mcpServers": {
    "causoryn": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/scripts/mcp-server.mjs"
      ],
      "cwd": "${PLUGIN_ROOT}",
      "env": {
        "CAUSORYN_CONFIG": "{\"allowRoots\":[]}"
      }
    }
  }
}
```

| Field | Value | Rule |
|---|---|---|
| `mcpServers.causoryn` | Server key `causoryn` | Avoids collisions in the shared server namespace |
| `command` | `node` | Local `stdio` process; no LLM or external API calls |
| `args[0]` | `"${PLUGIN_ROOT}/scripts/mcp-server.mjs"` | Staged compiled esbuild output; raw `.ts` entrypoints, bare relative or absolute paths, and parent-directory escapes are rejected by the fixture test |
| `cwd` | `"${PLUGIN_ROOT}"` | The server starts in the plugin directory, never in an analyzed project; the fixture test rejects a project-directory `cwd` |
| `env.CAUSORYN_CONFIG` | `{"allowRoots":[]}` | **Default deny**, validated by `parseCausorynServerConfig` (strict object, absolute `allowRoots`); workspace tools return `WORKSPACE_NOT_AUTHORIZED` until a root is authorized |

### Bare `stdio.ts` vs packaged `cli-stdio.ts`

- **Bare monorepo entrypoint (`packages/mcp-server/src/stdio.ts`, used by this fixture):** does not read `process.argv`. Its configuration comes only from `CAUSORYN_CONFIG` and `CAUSORYN_TOOL_PROFILE`, which is why the fixture manifest passes no `--data-dir`; data paths are declared inside `CAUSORYN_CONFIG`. Without `storage.dataDbPath` the graph is kept in memory.
- **Packaged entrypoint (`packages/causoryn/dist/mcp-server.mjs`, built from `packages/mcp-server/src/cli-stdio.ts`):** supports `--allow-cwd`, `--root`, `--auto-data-dir`, `--data-dir`, `--client`, `--tool-profile`, and `--output-schema`, plus dynamic MCP `roots/list` workspace binding. `npx causoryn@0.6.0 setup --client antigravity --yes` registers this entrypoint.

**Cross-host rule:** never copy `mcp.json` verbatim across hosts. Claude Code ([claude-code.md](claude-code.md)), Codex ([codex.md](codex.md)), and ZCode ([zcode.md](zcode.md)) each use their own configuration format and variable tokens.

## 6. Installation steps — `validate`, installation, session and uninstall run live; `list` and the fixture installation `NOT RUN`

```bash
# 0) Build the bundle and stage it into the fixture's scripts/ (deterministic;
#    --workspace is required because the root package.json has no build:bundle script)
npm run build:bundle --workspace packages/mcp-server

# 1) Manifest validation — run with agy 1.5.16 without signing in (section 3): ✔ Validation passed
agy plugin validate --strict ./integrations/antigravity/causoryn

# 2) Installation — needs a signed-in account; run live for the package directory (section 3); no record for this fixture directory: NOT RUN
agy plugin install ./integrations/antigravity/causoryn

# 3) Listing — no record: NOT RUN
agy plugin list

# 4) Tool discovery — run live through `agy -p` (section 3). The direct stdio spawn test also
#    verified the 11 core tools (CORE_TOOL_NAMES in packages/mcp-server/src/version.ts).
```

Step 1 was run with the output in section 3. Steps 2 and 4 were run live for the package directory and are recorded in the table in section 3; there is no record that this page's fixture-directory example or step 3 (`agy plugin list`) was run (`NOT RUN`). The results are in the [Compatibility Matrix](../compatibility-matrix.md).

**Cleanup protocol:** a live smoke run must leave no permanent change in the user's real configuration: install in an isolated test scope and **remove the plugin at the end of the smoke run**. The `agy` uninstall subcommand is `agy plugin uninstall`, verified in the 2026-11-30 live run (section 3); it corresponds to `claude mcp remove` and `codex mcp remove` on the other hosts.

## 7. Configuration: `CAUSORYN_CONFIG` (bare entrypoint)

For the bare `stdio.ts` entrypoint, `CAUSORYN_CONFIG` (JSON validated by `parseCausorynServerConfig`) is the single configuration source:

```bash
# Authorize a workspace root (read-only analysis; leaves default deny)
CAUSORYN_CONFIG='{"allowRoots":["/path/to/your-project"]}'

# Persist the graph and the Living Wiki in a data root OUTSIDE the workspace
CAUSORYN_CONFIG='{"allowRoots":["/path/to/your-project"],"storage":{"dataDbPath":"/path/to/causoryn-data/graph.sqlite"},"wiki":{"dataDbPath":"/path/to/causoryn-data/graph.sqlite"}}'
```

- `${PLUGIN_ROOT}` is the read-only plugin installation root. It is never an analyzed workspace root; always declare explicit absolute project paths in `allowRoots`.
- Writes happen only inside declared data or output locations outside the workspace. Without a `wiki.dataDbPath`, `causoryn_wiki_build` fails closed with `PATH_DENIED`; without `output.allowedOutputDirs`, `causoryn_export_documentation` fails closed with `EXPORT_NOT_ALLOWED`. Declared paths must exist (parent directory for database files) and lie outside every authorized root.

## 8. Tool profiles, data directory, and first run

**Tool profiles.** The server starts with the `core` profile: 11 tools (`causoryn_status`, `causoryn_map_system`, `causoryn_find_symbols`, `causoryn_get_symbol_context`, `causoryn_trace`, `causoryn_get_agent_context`, `causoryn_preflight_change`, `causoryn_verify_change`, `causoryn_contracts`, `causoryn_get_evidence`, `causoryn_export_documentation`), with `outputSchema` omitted from `tools/list` by default (responses are still validated). `wiki` adds the 8 `causoryn_wiki_*` tools, `history` adds `causoryn_compare_architecture` and `causoryn_architecture_timeline`, `insights` adds `causoryn_insights` and `causoryn_git_insights` (13 tools with the core set), and `full` registers 34 tools (the 29 legacy tools plus `causoryn_status`, `causoryn_trace`, `causoryn_contracts` and the 2 insights tools, with deprecation notes on superseded legacy tools). Precedence is `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`; every supplied value is validated and an unknown name stops the server at startup.

- **Entry written by `setup`:** run `npx causoryn@latest setup --client antigravity --tool-profile wiki,history --yes`, or append `"--tool-profile", "wiki,history"` to `args` or add `"env": { "CAUSORYN_TOOL_PROFILE": "full" }` by hand. Re-running `setup` keeps the entry's `env`, `--tool-profile` and `--output-schema` arguments and other keys you added; pass `setup --tool-profile <list>` to change the profile.
- **Fixture (bare entrypoint):** it takes no CLI flags; add `"CAUSORYN_TOOL_PROFILE": "full"` next to `CAUSORYN_CONFIG` in `env`, or set `"toolProfile": "full"` inside the `CAUSORYN_CONFIG` JSON.

**Data directory.** The packaged entrypoint with `--auto-data-dir` stores the index at `<base>/workspaces/<slug>-<hash12>/graph.sqlite` (exports under `.../exports/`), with base `--data-dir` > `~/.causoryn` for every host (`ZCODE_PLUGIN_DATA` only as a fallback when `~/.causoryn` is unusable). All hosts share this one database per workspace; `--client antigravity` is only a diagnostic label (`build_leases.host_label`), and the `build_leases` single-writer lease prevents two processes from publishing a snapshot at the same time. Per-host `graph-<client>.sqlite` files from releases before 0.3.0 are copied once into a missing `graph.sqlite` (the newest valid one) and left in place; `causoryn doctor` lists them. Directories are created `0700` and must lie strictly outside every authorized root.

**First run.** Indexing runs in a `worker_threads` worker. With the packaged entrypoint, a tool call made before the first index is published waits up to `CAUSORYN_INDEX_WAIT_MS` (default `15000`) and then returns `status: "partial"` with `data.status: "indexing"` and `retryAfterMs`. `--allow-cwd` refuses unsafe start directories (`$HOME`, filesystem roots, system directories, `~/.gemini`, plugin install directories, the data directory) and then binds a workspace reported through MCP `roots/list`: with `--client antigravity` only the session directory Antigravity lists last, which leaves the server unbound when it is unsafe (from 0.4.0); other clients bind the first safe root.

### Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `setup` says no supported host was detected | Neither `~/.gemini/antigravity` nor `~/.gemini/config/mcp_config.json` exists (a bare `~/.gemini` does not count). Pass `--client antigravity` explicitly. |
| `setup` stops with `cli/malformed-json` | One of the `mcp_config.json` files is not valid JSON or `mcpServers` is not an object. Fix it or restore the `.causoryn.backup`; nothing was written. |
| `doctor` shows `ERROR` for the entry script | `~/.causoryn/runtime` or the original install was removed. Re-run `npx causoryn@0.6.0 setup --client antigravity --yes`. |
| `setup` reports `skipped skill <name>: … was not created by Causoryn` (or `… was changed after Causoryn installed it`) | A `SKILL.md` with a Causoryn skill name exists that setup cannot prove it installed: your own skill, or a Causoryn skill you edited. It was kept. Leave it, or move it away and re-run setup to install Causoryn's version. |
| `setup` stops with `Refusing to use <dir>: it is writable by other users` or `… it is owned by another user` | On POSIX an existing `~/.causoryn` must belong to you and must not be writable by group or others, because it holds the staged runtime and the skill install record. Run `chmod go-w ~/.causoryn`, or remove the directory or give it to your user, then re-run setup; nothing was changed. |
| `setup` stops with `<file> changed while setup was running, so it was left as it is` | A skill file that setup planned to replace or remove changed during the run (for example while the confirmation prompt was open), and it was left as it is. Run setup again. |
| `[causoryn-launcher]` version mismatch (exit `2`) | The package directory does not match `--expected-version`. Reinstall the matching package version. |
| The host's `initialize` is answered with `-32000` `Causoryn could not start: <reason>` | The launcher or the server refused to start (Node.js version, version pin, package, bundle, CLI arguments, `CAUSORYN_CONFIG`); the reason names the check that refused, details are on `stderr`. |
| `[causoryn-antigravity] refusing to start: PLUGIN_DATA …` (exit `2`) | The repository-root launcher found `PLUGIN_DATA` missing, relative, a network path or unquotable. Antigravity sets this variable; when you run the launcher by hand, give it an absolute local directory. |
| The plugin's server never starts (an older install with `"command": "node"` or `"npx"`) | Antigravity looks a bare command up from its own process directory and refuses it when a planted `node`/`npx` sits there or is reached through a relative `PATH` entry. Reinstall the plugin with this release's manifests (plugin-root launcher). |
| Workspace tools return `WORKSPACE_NOT_AUTHORIZED` | `--allow-cwd` refused the start directory and no safe root came from `roots/list`, or the fixture still has `allowRoots: []`. Open the project folder, or declare the root (section 7). |
| Wiki or history tools are missing from `tools/list` | Default `core` profile. See the tool profile notes above. |
| `agy -p` ends with "a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied" | Headless print mode cannot ask before an MCP tool call. Allow the plugin's server in `permissions.allow` of `settings.json`, or for one run only with `--settings '{"permissions":{"allow":["mcp(causoryn_causoryn/*)"]}}'` (the packaged plugin's server is named `<plugin>_<server>`, i.e. `causoryn_causoryn`). agy 1.5.20 checks each tool as `mcp(causoryn_causoryn/<tool>)`, so the rule needs the `/*` (`mcp(causoryn_causoryn)` alone was enough on agy 1.5.16), and `agy mcp list` no longer lists plugin servers. |

## 9. Compatibility row — Antigravity

| Integration | Model usage | MCP installation | Conformance tests | Status on the verification host |
|---|---|---|---|---|
| Antigravity | User-selected Antigravity model (Causoryn never selects or overrides models) | `npx causoryn@0.6.0 setup --client antigravity --yes`, or plugin: `plugin.json` + `mcp_config.json` (built-in loader; plugin-root launcher `scripts/causoryn-plugin` / `scripts/causoryn-antigravity`) | Direct `stdio` spawn (11 core tools), isolated `setup`/`doctor`, launcher matrices; `agy plugin validate --strict` (agy 1.5.16) run: the package and the fixture pass, the repository root fails because of the root `mcp.json` | **Partial** — live sessions ran (`agy` 1.5.16 and 1.5.20, Windows); `agy` on macOS and a live install of the repository-root plugin are **`NOT RUN`** (host launch behaviour was also measured with a stub plugin) |

Cross-host parity is defined at the MCP tool schema and contract level. Equivalent host UI or permission behaviour is not claimed, and Causoryn cannot force a host model to call a tool.

## 10. Open items (the live Antigravity leg stays open and is not marked Done)

1. **Live Antigravity session — package directory done on Windows (2026-11-30, agy 1.5.16, local build of the next release, the user's account):** `agy plugin install` of the package directory, server `causoryn_causoryn` started through `scripts/causoryn-plugin`, `agy -p` in a sample project called `causoryn_status`, `causoryn_find_symbols` and `causoryn_get_symbol_context` (one-run `--settings` permission) with the session root bound, then `agy plugin uninstall` with the user config unchanged by hash. Later live sessions (section 3, table): with `agy` 1.5.20, a local 0.5.0 build (2026-12-01) and published 0.5.2 (2026-12-04) called `causoryn_find_symbols`, `causoryn_get_symbol_context` and `causoryn_map_system`; the 0.5.3 branch package (2026-12-04) answered correctly in a project with a C# sample. With `agy` 1.5.24 the integration branch build `4906b68` ran on 2026-12-06 with `causoryn_status`, `causoryn_find_symbols`, `causoryn_preflight_change` and `causoryn_verify_change` calls (table). Still `NOT RUN`: the repository-root plugin live, and the planted `node`/`npx` scenarios repeated with Causoryn itself (measured with a stub plugin).
2. **macOS not measured:** Antigravity's command resolution, roots order and mode handling at install on macOS were not measured (Windows: agy 1.5.16; Linux mode handling: agy 1.5.20 on WSL).
3. **Strict validation of the repository root:** the root `mcp.json` stays for other MCP clients, so `agy plugin validate --strict` fails for the repository root. Antigravity starts the server from `mcp_config.json` (agy's own warning: `mcp.json` "never loaded").
4. **The development fixture uses a bare `node`** (section 5): a planted `node` can keep the fixture from starting; it is not run.
5. **Windows `cmd.exe /c` start (section 2):** a `cmd.exe` AutoRun that writes to `stdout` breaks the protocol (`causoryn doctor --client antigravity` warns), and an install path with `&`, `^`, a defined `%NAME%` or, with delayed expansion on, a defined `!NAME!` fails closed.
6. **The `[causoryn-antigravity]` refusal is not visible over JSON-RPC:** a missing or invalid `PLUGIN_DATA` gives only the `stderr` line and exit `2` (no `-32000` answer; no Node runs at that point); Antigravity sets `PLUGIN_DATA` for every plugin server (measured).
7. **Optional plugin customizations:** `agents/`, `rules/`, `hooks.json` — not started.

## 11. Protocol era

Causoryn answers both MCP protocol eras from one stdio process (2025-era `initialize`, 2026-07-28 `server/discover`). Measured with `agy` 1.5.25 (Windows x64, 2026-12-06): `agy` selects the 2026-07-28 era (it sends `server/discover`) and answers the in-call roots request: the first `tools/call` got `input_required` with `roots` in `inputRequests`, `agy` retried with `roots` in `inputResponses` and the workspace bound. This page documents no setting for choosing the era.

On a 2025-era connection the roots binding in section 2 is unchanged. On a 2026-07-28 connection the server cannot push a roots request and no `roots/list_changed` exists; if no workspace is bound and the client declares the `roots` capability, Causoryn asks inside a tool call (any tool except `causoryn_get_capabilities`, until the first answer is applied), and the answer goes through the same file-URI, root-safety and binding path ([CLI and Configuration](../cli-and-configuration.md#34-dynamic-mcp-rootslist-binding)).

`agy` also sends a 2025-era `notifications/roots/list_changed` on the 2026-07-28 connection (about 6.6 s after `server/discover` in the measurement). In the measured build (`b75527a`), if such a notification arrived before `subscriptions/listen`, the SDK treated the connection as 2025-era: `subscriptions/listen` returned `-32601 Method not found`, no roots request was sent and the workspace stayed unbound. `agy` sent the notification late, so the run passed; on a slow or busy machine the outcome depended on timing. Now a `notifications/roots/list_changed` that carries no per-request envelope and arrives before any `initialize` request is ignored and written once to stderr; a 2025-era connection (which sends `initialize` first) is not affected. The fix was verified with automated tests and a raw stdio client.

**Verification status.** Measured on Windows x64 with `agy` 1.5.25 (2026-12-06, build `b75527a`, before the fix). NOT RUN: a live `agy` session on the fixed build, the timing of `agy`'s notification on other machines, `agy` on macOS.

## Related files and guides

- `integrations/antigravity/causoryn/plugin.json` — fixture plugin manifest (`$schema`-free for the built-in loader)
- `integrations/antigravity/causoryn/mcp_config.json` — the fixture's only MCP config for the built-in loader
- `mcp_config.json`, `scripts/causoryn-antigravity`, `scripts/causoryn-antigravity.cmd` — repository-root Antigravity plugin and its launchers
- `packages/causoryn/mcp_config.json`, `packages/causoryn/scripts/causoryn-plugin`, `packages/causoryn/scripts/causoryn-plugin.cmd` — npm package Antigravity plugin and the plugin-root launcher
- `tests/host-manifest-launch-safety.test.ts`, `tests/antigravity-root-launcher.test.ts`, `packages/causoryn/test/plugin-root-launcher.test.ts` — launch forms, launcher bytes and the planted `node`/`npx` matrices
- `integrations/antigravity/causoryn/README.md` — user-facing setup and security documentation
- `integrations/antigravity/causoryn/test/antigravity-plugin.test.ts` — manifest schema, staged `stdio` spawn, negative, and honesty tests
- `packages/mcp-server/scripts/build-bundle.mjs` — `dist/` build and deterministic staging into `integrations/antigravity/causoryn/scripts/`
- [5-Minute Quickstart](../tutorial-5-minutes.md) · [CLI & Configuration](../cli-and-configuration.md) · [MCP Tool Contracts](../tool-contracts.md)
- Other host guides: [Claude Code](claude-code.md) · [Codex CLI](codex.md) · [ZCode](zcode.md)
- [Compatibility Matrix](../compatibility-matrix.md) · [Türkçe sürüm](../../hosts/antigravity.md)
