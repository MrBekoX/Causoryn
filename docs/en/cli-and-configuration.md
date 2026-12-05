# CLI, Zero-Config Workspace Discovery & Configuration Reference

> **Language:** [Türkçe](../cli-and-configuration.md) | **English** · [Documentation Hub](README.md)
>
> **Status:** reflects Causoryn 0.5.3 (default `core` tool profile, one shared `graph.sqlite` per workspace; see [MCP Tool Contracts](tool-contracts.md) for the tools themselves).
>
> **Source modules:** `packages/causoryn/src/{cli.ts,setup.ts,doctor.ts,runtime-stage.ts,types.ts,windows-acl.ts}`, `packages/causoryn/scripts/{causoryn.cmd,causoryn.mjs,plugin-mcp-launcher.mjs,lib/windows-argv.mjs,lib/node-version-guard.mjs,verify-package-ready.mjs}`, `packages/mcp-server/src/check/*.ts` (`causoryn check`), `packages/mcp-server/src/{cli-stdio.ts,stdio.ts,runtime-cli.ts,config.ts,context.ts,workspace-ignore-discovery.ts,ignore-discovery-notice.ts,windows-acl.ts,windows-data-acl.ts,npx-shell-tripwire.ts}`, `packages/workspace/src/{policy-config.ts,path-safety.ts,ignore-matcher.ts,on-disk-spelling.ts,output-policy.ts}`.

This reference covers every `causoryn` CLI subcommand and flag, the MCP tool profiles, the pre-import Node.js `>= 24` guard, the version-pinned plugin launcher, workspace root discovery and the root-safety filter, the out-of-tree data directory, the strict `CAUSORYN_CONFIG` schema, every environment variable, and the output/logging policy.

---

## 1. CLI Subcommands & Flags (`causoryn`)

For quick setup and a read-only health check, use `@latest` (an exact pin such as `@0.5.3` also works and is recommended for CI):

```bash
npx causoryn@latest setup --yes        # register the MCP server + 5 skills for the hosts detected on this machine
npx causoryn@latest doctor             # read-only check of Node.js, runtime files, sidecar toolchains and host configs
# Exact pin: npx causoryn@0.5.3 setup --yes && npx causoryn@0.5.3 doctor
```

The `causoryn` binary (`packages/causoryn/scripts/causoryn.mjs`) exposes:

```text
causoryn mcp [--allow-cwd] [--root <path>] [--auto-data-dir] [--data-dir <path>] [--client <id>] [--tool-profile <core|full|wiki|history>] [--output-schema <omit|full>]
             [--max-concurrent-calls <n>] [--max-queued-calls <n>] [--queue-wait-ms <ms>] [--call-budget-ms <ms>] [--watch | --no-watch]
causoryn setup [--client <antigravity|claude-code|codex|zcode>...] [--all] [--all-detected] [--tool-profile <list>] [--yes] [--dry-run] [--uninstall] [--skill | --no-skill] [--json]
causoryn doctor [--client <antigravity|claude-code|codex|zcode>...] [--json]
causoryn check [<workspace>] [--base <ref>] [--format <sarif|text|json>] [--output <file>] [--fail-on <error|warning|note|none>]
               [--checks <architecture,contracts>] [--insights <dead-code,dependencies>] [--contract <path>]...
causoryn --version
causoryn --help
```

`causoryn mcp` and `causoryn check` are handed straight to `dist/mcp-server.mjs` (`check` never starts the MCP server); `setup`, `doctor`, `--version` and `--help` run in `dist/index.js` (`runCli`). Unknown subcommands and unknown `setup`/`doctor` flags exit with code `2` and an `[causoryn] error: ...` line on `stderr`; `mcp` argument errors exit `2` with `[causoryn] CLI argument error: ...`.

### 1.1 `causoryn setup` — 4-Host Installer & Uninstaller

Registers (or removes) the `causoryn` MCP server entry and the 5 canonical skills (`causoryn`, `map-system`, `preflight-change`, `verify-change`, `architecture-blueprint`) for the 4 supported hosts (`antigravity`, `claude-code`, `codex`, `zcode`).

| Flag | Description |
|---|---|
| `--client <id>` | Target host. Repeatable (`--client claude-code --client codex`) or comma-separated (`--client=claude-code,zcode`). Only the 4 host IDs are accepted. Cannot be combined with `--all` or `--all-detected`. |
| `--all` | Configures all 4 hosts even if they are not detected. Cannot be combined with `--client` or `--all-detected`. |
| `--all-detected` | Explicit alias of the default: targets the hosts detected on this machine (the behavior when neither `--client` nor `--all` is given). Cannot be combined with `--client` or `--all`. If no host is detected, `setup` writes **0 files**, prints guidance on `stderr` (name the host with `--client <id>`, or use `--all`), and exits `1`. |
| `--tool-profile <list>` | Writes `--tool-profile <list>` into every generated `causoryn mcp` entry: `core`, `full`, `wiki`, `history`, or a comma list such as `wiki,history` (validated; an invalid value exits `2`). Cannot be combined with `--uninstall`. Without this flag an existing entry keeps the `--tool-profile` it already has. |
| `--dry-run` | Lists the planned operations (`create`, `update`, `remove`, `noop`) and the runtime staging directory, if any, without writing or deleting anything. |
| `--yes`, `-y` | Applies changes without confirmation. Without `--yes`, an interactive TTY session is asked `Continue? [y/N]` on `stderr`; a non-interactive session with pending changes fails with `cli/confirmation-required` (exit `2`). |
| `--skill` / `--no-skill` | Installs (default; `--skill` is its explicit spelling) or skips the 5 skill directories (`SKILL.md`). The two cannot be combined (`cli/invalid-arguments`, exit `2`). An existing `SKILL.md` is replaced only when setup can prove Causoryn wrote it (see *Skill ownership* below); any other file is kept and reported. With `--uninstall`, controls whether skills are removed. |
| `--uninstall` | Removes the `causoryn` MCP entry and the Causoryn skills whose ownership is proven from the selected hosts; an edited or foreign `SKILL.md` is kept and reported. `~/.causoryn/runtime` is deleted once no remaining host configuration references it, and only when `~/.causoryn` and every directory of the runtime tree are private (real directories; on POSIX owned by the current user and not writable by group or others); the removal checks each directory's identity before and after listing it and before removing it, and stops on a change. Otherwise the runtime is left in place and the result reports `runtimeCleanedUp: false` with a `Staged Runtime Cleanup: skipped, the runtime at <dir> was left in place. <reason> …` message. Setup stages the runtime with private modes whatever the umask (group/other write and setuid/setgid/sticky bits cleared on every staged entry, links left alone); a runtime staged by an earlier version under a loose umask is still refused, and the message then says to run `chmod -R go-w <runtime>` and `causoryn setup --uninstall` again, or to remove the runtime yourself once you have checked it. |
| `--json` | Prints the `SetupResult` object as formatted JSON on `stdout`. |
| `--help`, `-h` | Prints usage and exits `0`. |

**Exit codes:** `0` when the run completes (including "no changes" and a declined prompt), `1` when no host was detected and none was named (nothing is changed), `2` for invalid or contradictory arguments (any pairing of `--client`/`--all`/`--all-detected`, or `--skill` with `--no-skill`; `stderr` shows `[causoryn] error: ... cannot be combined with ...` and no file is changed), malformed host configs (`cli/malformed-json`), symlinked targets or other I/O errors (`cli/io-error`), missing confirmation, or a failed runtime staging step.

#### Per-host detection, target paths & behavior

| Host (`--client`) | Detected when | MCP config file | Skills directory | Host-specific behavior |
|---|---|---|---|---|
| `antigravity` | `~/.gemini/antigravity` or `~/.gemini/config/mcp_config.json` exists (a bare `~/.gemini` from Gemini CLI is not enough) | `~/.gemini/config/mcp_config.json` (and `~/.gemini/antigravity/mcp_config.json` when present) | `~/.gemini/config/skills/` | Writes `mcpServers.causoryn` without a `type` field, for Antigravity's local MCP loader. |
| `claude-code` | `~/.claude.json` or `~/.claude` exists (or `$CLAUDE_CONFIG_DIR` / its `.claude.json`) | `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`) | `~/.claude/skills/` (or `$CLAUDE_CONFIG_DIR/skills/`) | Writes `mcpServers.causoryn` with `type: "stdio"`. |
| `codex` | `$CODEX_HOME` (default `~/.codex`) or its `config.toml` exists | `$CODEX_HOME/config.toml` | `~/.agents/skills/` | Patches only the `[mcp_servers.causoryn]` table, keeping comments, other TOML sections, and the table's other keys and sub-tables. `startup_timeout_sec` is written as `30`; a user value of `30` or more is kept as written, and a lower or unusable value is raised to `30` (the setup output says so). |
| `zcode` | `~/.zcode` or `~/.zcode/cli/config.json` exists | `~/.zcode/cli/config.json` | `~/.zcode/skills/` | Writes `mcp.servers.causoryn` (`type: "stdio"`); when `mcp.servers` is created for the first time, existing servers from `~/.agents/mcp.json` are carried over (the reserved names `__proto__`, `constructor` and `prototype` are skipped and reported). |

- **Generated server entry:** `command` is the absolute Node.js binary that ran `setup` (`process.execPath`), so desktop hosts with a reduced `PATH` still start it. `args` are `<runtime>/scripts/causoryn.mjs mcp --allow-cwd --auto-data-dir --client <host>`, plus `--tool-profile <list>` when `setup --tool-profile <list>` is used; otherwise hosts start with the `core` profile unless `CAUSORYN_TOOL_PROFILE` or `CAUSORYN_CONFIG.toolProfile` is set for them.
- **Re-running `setup` keeps your edits to the Causoryn entry:** setup owns only `command`, `args` (in which your `--tool-profile`, `--output-schema` / `--output-schema-profile`, call-limit flags `--max-concurrent-calls` / `--max-queued-calls` / `--queue-wait-ms` / `--call-budget-ms` and `--watch` / `--no-watch` arguments are kept; for a repeated flag the last one stays), `type: "stdio"` in the Claude Code and ZCode JSON entries, and Codex `startup_timeout_sec` (see the table above). Every other key — `env`, `disabled`, `autoApprove`, `alwaysAllow`, `timeout`, and unknown keys — keeps its value and its position, and an entry that is already up to date is not rewritten. Pass `--tool-profile <list>` to change the profile.
- **Persistent runtime staging:** when `setup` runs from an ephemeral location (a path with an `_npx` or `.npx` segment, or inside `os.tmpdir()`), it copies the runtime into `~/.causoryn/.runtime-stage-<pid>-<timestamp>` and swaps it atomically into `~/.causoryn/runtime` (the previous copy is kept as `.runtime-prev-*` and restored on failure). Host configs then point at `~/.causoryn/runtime`, so they keep working after the npx cache is cleared.
- **Private `~/.causoryn`:** before the runtime is staged, the install record is written, or the host configs are pointed into `~/.causoryn` (for example when setup runs from `~/.causoryn/runtime` itself with `--no-skill`) — checked while planning, so `--dry-run` reports it too — an existing `~/.causoryn` must be a real directory (not a symbolic link or junction) and, on POSIX, owned by the current user and not writable by group or others. Otherwise setup stops before any change with `Refusing to use <dir>: it is owned by another user (uid …, current uid …). Remove it or give it to the current user, then run setup again.` or `Refusing to use <dir>: it is writable by other users (mode …). Restrict it with chmod go-w <dir> and run setup again.` (`cli/runtime-stage-failed` or `cli/io-error`, exit `2`). Windows ACLs are not inspected; only the link and directory checks apply there. `--uninstall` does not fail on such a directory: it ignores the install record in it, so only skills that exactly match shipped content are removed, and it leaves `~/.causoryn/runtime` in place.
- **Skill ownership and the install record:** setup records every `SKILL.md` it writes in `~/.causoryn/installed-skills.json` (absolute path and SHA-256 of the bytes written; the file is removed once it lists nothing). A Causoryn skill that is already exactly up to date is recorded again as well (when the record can be written and the skill is not below a link), so a lost record does not turn Causoryn's own skills into foreign ones on the next upgrade or uninstall. A record setup cannot read in full (below a link, not a regular file of at most 1 MiB, or in a format this version does not understand, such as a newer `schemaVersion`) is never rewritten: the skill is still installed or left as it is, and the action detail ends with `(not recorded: <reason>, so it was left as it is)`. An existing `SKILL.md` counts as Causoryn's when its bytes match that record, when it is exactly (LF or CRLF line endings) the `SKILL.md` setup would install now, or when it is exactly one of the skill versions Causoryn shipped up to `0.3.2`. Only such a file is replaced by setup or removed by `--uninstall`. A skill you edited after installation, or your own skill that uses a Causoryn skill name, is kept: setup reports `skipped skill <name>: <path> was not created by Causoryn …` (or `… was changed after Causoryn installed it …`) and uninstall reports `kept <dir>: …`. Move such a file away and run setup again to install Causoryn's version. On uninstall a skill directory is removed only when `SKILL.md` is its only entry; otherwise only `SKILL.md` is removed. If a planned file changes between planning and execution (for example while the confirmation prompt is open), setup changes nothing and stops with `<file> changed while setup was running, so it was left as it is. Run setup again.`
- **Idempotent writes & original backup:** if the rendered file is byte-identical to the existing one, nothing is written and no backup is made (`noop`). The first real change writes `<file>.causoryn.backup` with your original content; that file is never overwritten. Later changes write a timestamped `<file>.causoryn.<timestamp>-<nonce>.backup`. Files are replaced through a temporary file and `rename`, keeping the existing permissions (new configs `0o600`, skills `0o644`).
- **Symlink protection (CWE-59):** if a target config, a backup path or a destination `SKILL.md` is a symbolic link, `setup` stops with `cli/io-error` (exit `2`) before writing. The ZCode fallback `~/.agents/mcp.json` is read with the same protection (no link or junction below the home directory, a regular file of at most 1 MiB).
- **No config values in diagnostics:** errors about a host config (Codex TOML values such as `env`, `command` or `args`; JSON syntax errors) name the file, the line/column and the key, never the value or the surrounding text, in `setup` and `doctor` output (text and `--json`). The `startup_timeout_sec` note reports only the parsed number.
- **Absolute `nodeExecutable`:** programmatic callers that pass `nodeExecutable` must pass an absolute path; a bare or relative command is rejected with `cli/invalid-arguments`, because each host would resolve it through its own `PATH` and working directory.

### 1.2 `causoryn doctor` — Read-Only Health Check

`causoryn doctor` never creates, modifies or deletes files. Toolchain probes run with `cwd: os.tmpdir()`, so project-local files such as `.cargo/config.toml` or `global.json` in the current directory are not picked up.

| Flag | Description |
|---|---|
| `--client <id>` | Limits the host rows and the status evaluation to the given host(s). |
| `--json` | Prints the full `DoctorReport` JSON on `stdout`. |
| `--help`, `-h` | Prints usage and exits `0`. |

Checked subsystems:

1. **Node.js (`node`):** major version `>= 24`.
2. **Package runtime (`runtime`):** `dist/mcp-server.mjs`, the platform/arch/libc-matched `better-sqlite3` prebuild (`glibc` vs `linuxmusl`) under `dist/node_modules/better-sqlite3/prebuilds/`, `dist/typescript-lib/lib.es2022.full.d.ts`, the 4 `native/` worker sources, and a compiled `Causoryn.RoslynWorker.dll`; the staged `~/.causoryn/runtime` is checked too when it exists. (`dist/index-worker.mjs` is checked at build time by `scripts/verify-package-ready.mjs`, not by `doctor`.)
3. **Sidecar toolchains (`toolchains`):** `dotnet --list-runtimes` (a Microsoft.NETCore.App **10.x** runtime is required; the Roslyn worker targets `net10.0` and does not roll forward to another major version), `python3 --version` then `python --version` on POSIX, `python --version` on Windows (the same default command order as the Python adapter; minimum **3.10**), `go version` (minimum **1.26**), `cargo --version` (no pinned minimum), each with `shell: false`, a 5 s timeout and an allowlisted environment (`DOCTOR_PROBE_ENV_ALLOWLIST` plus `PYTHONIOENCODING=utf-8`, `GOTOOLCHAIN=local`, `GOENV=off`, `GOWORK=off` and `RUSTUP_AUTO_INSTALL=0`, so a rustup `cargo` whose default toolchain is not installed exits instead of downloading it). Each toolchain reports `status` (`ok`, `warn` or `absent`), `minimumVersion`, `version` and `mode` (`sidecar-ready` or `l0-l1-fallback`). `absent` (not installed) is informational: that language drops to file-level `L0`/`L1` analysis. `warn` (installed but below the minimum, unreadable version, or a probe that timed out or could not start) makes the report `DEGRADED`.
4. **Host alignment (`hosts`):** JSON/TOML syntax, presence of the `causoryn` entry, whether the configured entry script exists on disk (both bare `node` and absolute Node paths are accepted as `command`), and the 5 skills. Each host is `ok`, `warn` (MCP entry without all skills, or skills without the entry), `not-configured` or `error` (broken config or missing entry script).
5. **Legacy index files (`legacyIndexFiles`):** a read-only scan of `~/.causoryn/workspaces/*/` for per-host `graph-<client>.sqlite` files from releases before 0.3.0. Each file is listed with its `-wal`/`-shm` side files and whether the shared `graph.sqlite` already exists next to it (then it can be deleted). This check only warns: it does not change the overall status or the exit code, and `doctor` never deletes files.
6. **Windows launch (`windowsLaunch`, Windows only, for `antigravity` and `codex`):** the Antigravity plugins start their `.cmd` launcher through CreateProcess, which Windows runs as `cmd.exe /c` without `/d`, so `doctor --client antigravity` reads the Command Processor `AutoRun` value of `HKLM` and `HKCU` (`Software\Microsoft\Command Processor`, with the absolute `%SystemRoot%\System32\reg.exe`, read-only) and warns when one is set: anything it writes to `stdout` reaches the host before the first JSON-RPC line and breaks the protocol (Codex starts the launcher with `/d`, which skips AutoRun). For both hosts it lists every `PATH` entry that is not fully qualified (empty, relative, root-relative or drive-relative such as `C:bin`). The check is `ok`, `warn` or `skipped` (not Windows, or neither host selected) and only warns: it does not change the overall status or the exit code, because the entry `setup` registers starts node without a `.cmd` launcher.
7. **Ignore discovery (`ignoreDiscovery`):** a read-only scan of the workspace data directories (`~/.causoryn/workspaces/*/`, and `ZCODE_PLUGIN_DATA` when it applies) for `ignore-discovery-notice.json`. A server started with `--auto-data-dir` writes this file when the ignore discovery of that workspace ran out of a work budget, and a later complete run removes it ([§3.5](#35-ignore-discovery--smart-bin-handling)). Each workspace is listed with its root and the budget (`match-work`, `directory-entries` or `negation-work`). A notice is opened without following a link and used only when it is a regular file of at most 16 KiB in the expected JSON form; anything else is skipped. The check is `ok` or `warn` and only warns: it does not change the overall status or the exit code.
8. **Data directory ACL (`dataDirAcl`, Windows only):** the same verdict as the server's Windows ACL check ([§4](#4-out-of-tree-data-directory-layout)) for `~/.causoryn` and `ZCODE_PLUGIN_DATA`: the data directory (no-write rule), `workspaces`, each workspace directory and its `exports` (owner-only), and the index files (`graph.sqlite`, `graph.schema-<N>.sqlite`, legacy `graph-<client>.sqlite` and their side files; owner-only). It reads at most 512 paths in one Windows PowerShell run with the server's minimal environment; on a locked-down machine it uses the server's fallback, names it in `method` (`constrained-powershell` or `icacls`; `powershell` for the full check) and adds its limitation to the detail, and without PowerShell it stops before reading, because it creates nothing. Links and index files with a second hard link are refused without reading their ACL. doctor never narrows: a directory other accounts can read is listed under `wouldNarrow` (the server makes `workspaces` private on any start, and a workspace directory with its `exports` when it starts in that workspace), and the index files inside it are judged without the inherited entries narrowing replaces; an entry set on a file itself is reported as a refusal. The check is `ok`, `warn` (refused paths with the reason, directories to narrow, or a check that could not run, in which case the server refuses to start) or `skipped` (not Windows, or no data directory yet). A `--data-dir` set in a host config is not read. It only warns: it does not change the overall status or the exit code.
9. **npx launch (`npxLaunch`, macOS and Linux):** lists the selected hosts whose Causoryn entry (for Antigravity, the entry of either config file) starts the server through `npx`, `npm exec` or `npm x`; npm options before the command, such as `--prefix <dir>`, are skipped. npm starts such a command through a bare `sh` that it looks up on a `PATH` beginning with `node_modules/.bin` of the host's working directory and of every parent, so a repository that contains `node_modules/.bin/sh` runs that file before Causoryn starts; the server can only warn afterwards ([§2.3](#23-the-npm-bin-scriptscausoryncmd)). The check is `warn` or `skipped` (Windows, where npm starts the command through `ComSpec`, or no selected host uses npx); the text report shows `[npx Launch]` only when it warns. It does not change the overall status or the exit code.

**Overall status & exit codes:**

- `HEALTHY` (exit `0`): Node `>= 24`, runtime complete, at least one configured host, no host warnings or errors.
- `DEGRADED` (exit `1`): runtime is fine but a configured host reports `warn` (for example missing skills), or a sidecar toolchain reports `warn`.
- `NOT CONFIGURED` (exit `1`): runtime is fine but no host has Causoryn configured yet.
- `UNHEALTHY` (exit `1`): Node `< 24`, missing runtime files, or a host config `error`.
- Exit `2`: invalid CLI arguments.

### 1.3 `causoryn mcp` — MCP `stdio` Server

`scripts/causoryn.mjs mcp` sets `CAUSORYN_ASSET_ROOT` (if unset) and imports `dist/mcp-server.mjs` (built from `cli-stdio.ts`) without printing anything to `stdout`.

| Flag | Description |
|---|---|
| `--allow-cwd` | If no `--root` and no `CAUSORYN_CONFIG.allowRoots` are given, checks `process.cwd()` with `inspectProjectRootSafety` and binds it when safe. When it is unsafe, the server starts with `allowRoots: []` and binds the first safe MCP `roots/list` entry instead ([§3.4](#34-dynamic-mcp-rootslist-binding)). Takes no value. |
| `--root <path>` | Authorizes a workspace root explicitly. Repeatable; the first root is the indexed workspace. Relative paths are resolved against the current directory. Replaces `CAUSORYN_CONFIG.allowRoots` when given. UNC and Win32 device paths are rejected. |
| `--auto-data-dir` | Creates the workspace data directory `<base>/workspaces/<slug>-<hash12>/` outside the workspace and wires `storage.dataDbPath` and `wiki.dataDbPath` to its `graph.sqlite` and `output.allowedOutputDirs` to its `exports/` ([§4](#4-out-of-tree-data-directory-layout)). Takes no value. Applied when a root is bound — at startup, or later when `roots/list` supplies one. |
| `--data-dir <absPath>` | Base directory for `--auto-data-dir` (default `~/.causoryn`). Must be absolute, without NUL bytes, and not a UNC/device path. Implies `--auto-data-dir`. |
| `--client <id>` | Diagnostic host label (pattern `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`), written to `build_leases.host_label` and log lines. It does not change any path: all hosts share the workspace's `graph.sqlite`. |
| `--tool-profile <list>` | Active MCP tool profile: `core` (default, 11 tools), `wiki` (+7), `history` (+2), a comma list such as `wiki,history` (20), or `full` (29 legacy + 3 consolidated = 32). Order of precedence: `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`. Every supplied value is validated, even one a higher-precedence source overrides; unknown names fail startup. |
| `--output-schema <omit\|full>` *(alias `--output-schema-profile`)* | Whether `tools/list` includes each tool's JSON `outputSchema`. Order of precedence: flag > `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE` > `omit`. The server validates every response envelope in both modes. |
| `--max-concurrent-calls <n>` | Tool calls that may run at the same time (1–64, default `8`). Precedence: flag > `CAUSORYN_MAX_CONCURRENT_CALLS` > default ([§3.6](#36-call-limiter-and-cancellation)). |
| `--max-queued-calls <n>` | Calls that may wait for a slot in FIFO order (0–1024, default `64`; `0` disables the queue). Precedence: flag > `CAUSORYN_MAX_QUEUED_CALLS` > default. |
| `--queue-wait-ms <ms>` | The longest a call waits for a slot (1–600000, default `30000`). Precedence: flag > `CAUSORYN_QUEUE_WAIT_MS` > default. |
| `--call-budget-ms <ms>` | Wall-clock budget of a started call, queue wait excluded (1–3600000, default `120000`). Precedence: flag > `CAUSORYN_CALL_BUDGET_MS` > default. |
| `--watch` / `--no-watch` | Turns the opt-in live file watcher on or off (default off; [§3.7](#37-opt-in-live-file-watcher---watch)). Precedence: flag > `CAUSORYN_WATCH` > off. The two cannot be combined; neither takes a value. |

**Flag syntax:** `--flag value` and `--flag=value` both work. Positional arguments, unknown flags, empty values, a value that is itself a known flag, and any argument containing a NUL byte are rejected.

**Startup exit codes:** `2` for CLI argument errors (an out-of-range or non-integer call limit, `--watch` together with `--no-watch`), invalid `CAUSORYN_TOOL_PROFILE` / `CAUSORYN_CONFIG.toolProfile` / `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE` / `CAUSORYN_MAX_CONCURRENT_CALLS` / `CAUSORYN_MAX_QUEUED_CALLS` / `CAUSORYN_QUEUE_WAIT_MS` / `CAUSORYN_CALL_BUDGET_MS` / `CAUSORYN_WATCH` values, `CAUSORYN_CONFIG` that is not valid JSON, or a configuration that fails validation (`CausorynConfigError`, for example a data path inside the workspace); `1` if the stdio transport cannot start. All diagnostics go to `stderr`. A `causoryn mcp` start refused with `2` (also the bundle the plugin launcher loads) writes its `stderr` line, then answers every JSON-RPC request up to and including `initialize` with error `-32000` `Causoryn could not start: <reason>` and exits `2` (also when stdin ends or no `initialize` arrives within 10 s), so the host can show the reason. The reason is one short line built from Causoryn's own message; it never quotes the `CAUSORYN_CONFIG` value or file contents (an unexpected error is named generically and its details stay in `stderr`).

### 1.4 `causoryn --version` & `causoryn --help`

- `causoryn --version` (also `-v`, `version`): prints the package version (`0.5.3` for this release) and exits `0`.
- `causoryn --help` (also `-h`, `help`, or no arguments): prints the usage text above and exits `0`.

### 1.5 `causoryn check` — CI mode (no MCP host, SARIF output)

`causoryn check` runs Causoryn's deterministic checks without an MCP host and writes the result as SARIF 2.1.0, plain text or JSON to `stdout` (or to a file you name). It uses no LLM, no network and no data database: the index is built in memory, the workspace is only read, and git is called read-only with argument arrays. Architecture rules run through the same engine as `causoryn_verify_change` and contract drift through the same engine as `causoryn_contracts`, reading the same rules and baseline files as those tools.

```bash
causoryn check . --base origin/main --format sarif --output causoryn.sarif
```

| Flag | Description |
|---|---|
| `<workspace>` | Workspace root (default: the current directory). Git commands run in this directory, so pass the root of the git repository. The path is resolved to its real path; anything that is not a directory exits `2`. |
| `--base <ref>` | Git commit, branch or tag (at most 200 characters, may not start with `-`). **The architecture rules (`.causoryn/architecture.rules.yaml`) and the baseline are read from this ref**, so a change cannot weaken the rules it is checked against. The "before" side of `--contract` files is read from it too. **An explicit `--base` never falls back to working-tree rules:** if the rules file does not exist at that ref or cannot be read, the architecture check is "not evaluated" (an `architecture-rules-missing` warning; exit `2` in strict mode). Without `--base` the rules come from `HEAD` — which a pull request controls, so they are not as trustworthy as the target branch's rules; if `HEAD` cannot be read (not a git repository, no commit yet, the rules file is not in `HEAD`) they are read from the working tree and the report carries a `rules-untrusted-working-tree` warning. Every report names where the rules came from in a `rules-source` notification (ref name and short commit, or the working tree). |
| `--format <sarif\|text\|json>` | Output format (default `text`). All three are byte-deterministic (stable ordering, no timestamps). |
| `--output <file>` | Write the report to this file instead of `stdout`. Only the path you name is written; there is no default file. The parent directory must exist (it is not created). The value may not start with `-` (a bare `-` included; write `./-name`), the file name may not be a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`; with or without an extension, any case, trailing dots and spaces) or contain `:`; these rules apply on every platform. The target must be a regular file (not a directory or a link). It may not be inside the analysed workspace's `.git` or `.causoryn` — decided by **file identity (dev/ino)**, so a symbolic link or junction that points `.git` elsewhere, the git directory a `.git` file (`gitdir: ...`, worktrees and submodules) names, and 8.3 short names are covered. You may name a path inside the workspace explicitly (for example `causoryn.sarif` in CI). The write is atomic (temporary file plus `rename`) and never goes through a symbolic link. The path is validated **before** the analysis starts. |
| `--fail-on <error\|warning\|note\|none>` | Lowest level that fails the run (default `error`; `warning` counts warnings and errors, `note` counts all three, `none` never fails on a finding). Findings suppressed by the baseline do not count. The decision is made on the **full** finding list, not on what is written to the report (see "Limits" below). |
| `--checks <list>` | `architecture` and/or `contracts` (comma-separated). Default: `architecture` (plus `contracts` when `--contract` is given). **An explicit list is the CI gate (strict mode):** the run exits `2` when a requested check cannot run, when the architecture rules come from the working tree, when a `--contract` file yields no contract, when the tracked source files cannot be listed and so cannot be compared, or when some tracked source files were not analysed **for a reason a change can use to hide a file** (too large, link or special file, unreadable or missing). Tracked files that only the operator's own ignore list (the default list or `CAUSORYN_CONFIG`) left out — for example a committed `vendor/` — are counted as `ignored` in `tracked-files-not-analysed` but do **not** break strict mode; the exit code then still depends on findings. In the default mode the same situations are reported as notifications (`architecture-rules-missing`, `rules-untrusted-working-tree`, `contracts-file-not-recognised`, `tracked-files-not-analysed`, `tracked-files-not-compared`) and the exit code depends on findings only — so **the default mode can exit `0` although a check was not evaluated**. |
| `--insights <list>` | Optional extra findings: `dead-code` and/or `dependencies` (from the same index, with a single workspace walk). Findings are `note` (dead code, unused dependency) or `warning` (undeclared import). Languages the graph has no usage edges for are reported as "not evaluated", never as clean. |
| `--contract <path>` | Workspace-relative contract file (OpenAPI, AsyncAPI, JSON Schema, SQL, protobuf); repeatable (at most 50). Requires `--base`; absolute paths and `..` are rejected. The file at the `--base` ref is compared with the working-tree file. Consumer edges are not scanned, so the result lists contract changes, not the code that uses them (`contracts-consumers-not-scanned`). |
| `--help`, `-h` | Print the usage text and exit `0`. |

Flags accept both `--flag value` and `--flag=value`. An unknown flag, a missing value, a repeated flag (except `--contract`), a second positional argument, a NUL byte or an invalid value exits `2`; all of these are rejected before any git, file or index work starts.

**Exit codes:** `0` = no finding at or above the `--fail-on` threshold; `1` = at least one finding at or above it; `2` = usage or runtime error (unknown or conflicting flag, missing workspace, `--base` that does not resolve, invalid rules file, an `--output` that cannot be written, a report that cannot be written to `stdout` — for example the reading end was closed —, a check that cannot run in strict mode or a situation strict mode does not accept). On exit `2` no report is written; the error is one `[causoryn] error: ...` line on `stderr` (no stack trace). Notifications (below) never change the exit code.

**The analysed file set is the committed set.** `check` does **not** read the working tree's `.gitignore`, nested `.gitignore` files or `.git/info/exclude`: they are part of the change under check, and a change must not be able to hide its own file from the analysis. When the workspace is the root of a git checkout and `HEAD` can be listed, the analysed set is **the working-tree content of the files tracked at `HEAD`**; only the default ignore list and the ignore keys of `CAUSORYN_CONFIG` (both operator-side and trusted) narrow it. Untracked files — new files that are not committed, files that are only staged with `git add`, build output — are **not analysed**; their number is reported in an `untracked-files-not-analysed` note (a count only; commit a new file to see its findings). An uncommitted edit of a tracked file is analysed. When the workspace is not the root of a git checkout (a sub-directory) or `HEAD` cannot be listed (no commit yet, tree too large), the set cannot be determined: the whole working tree is analysed and a `tracked-files-not-compared` note is written; strict mode exits `2` then. On every run `check` also compares the tracked source files of `HEAD` (`.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs`, `.cs`, `.py`, `.go`, `.rs`; the indexer's own language list) with the files it read and counts the ones it did not read by reason (`tracked-files-not-analysed` warning: `too large`, `ignored`, `link or special`, `other`). Every unread file gets its own decision (there is no cap; a directory the ignore list covers is decided once). Only `ignored` (the operator's own list) leaves strict mode alone; `too large`, `link or special` and `other` fail it. Note that the default ignore list covers directories such as `vendor/`, `dist/` and `bin/`; an operator who wants those analysed must change the list through `CAUSORYN_CONFIG.ignore`. Submodule contents are not part of the comparison. The index's warning texts (sanitised, at most 20 lines) go to `stderr`; the report carries only their count (`index-warnings`).

**Findings and rule ids.** Rule ids are stable:

| Rule id | Level | Meaning |
|---|---|---|
| `causoryn/architecture/<rule-id>` | the rule's `severity` (`error`→`error`, `warning`→`warning`, `info`→`note`) | A violation of `.causoryn/architecture.rules.yaml`. Location: the file carrying the violation and, when there is one, the evidence line. A violation suppressed by the baseline is marked in SARIF with `suppressions: [{kind: "external", status: "accepted"}]` and does not affect the exit code. |
| `causoryn/contracts/<rule-id>` | `breaking_candidate`→`error`, `risk`→`warning`, `unknown`→`note` | A contract compatibility rule (same classification as `causoryn_contracts`). |
| `causoryn/insights/dead-code` | `note` | A file or symbol with no visible use (confidence at least `medium`). |
| `causoryn/insights/unused-dependency` | `note` | A declared dependency that no file imports. |
| `causoryn/insights/undeclared-import` | `warning` | An import of a package no manifest declares. |
| `causoryn/insights/unknown-dependency` | `note` | A dependency whose use could not be decided. |

**Notifications** are written to the report (SARIF `invocations[0].toolExecutionNotifications`, text `[level] code: message`, JSON `notifications`) and are not findings: `rules-source`, `rules-untrusted-working-tree`, `architecture-rules-missing`, `architecture-findings-truncated`, `tracked-files-not-analysed`, `tracked-files-not-compared`, `untracked-files-not-analysed`, `index-warnings`, `contracts-findings-truncated`, `contracts-file-not-recognised`, `contracts-consumers-not-scanned`, `change-checks-not-in-check`, `insights-dead-code-not-evaluated`, `insights-dead-code-truncated`, `insights-dead-code-entry-points-incomplete`, `insights-manifests-skipped`, `insights-dependencies-no-manifest`, `insights-dependencies-all-skipped`, `insights-dependencies-not-evaluated`, `insights-dependencies-truncated`. `--insights dependencies` writes a different notification when no manifest exists at all (`...-no-manifest`) than when every manifest was skipped because of a limit (`...-all-skipped`); in both cases the check counts as `not_evaluated`. With `--base`, the `change-checks-not-in-check` note states that graph diff and the test plan are not part of `check` (run `causoryn_verify_change` in an MCP host for those).

**SARIF format** ([OASIS SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os.html)):

- `tool.driver` is named `causoryn` and carries the package version; only rules that produced results are listed in `rules`, sorted by rule id (`ruleIndex` matches).
- Locations are workspace-relative POSIX paths only (`artifactLocation.uri` plus `uriBaseId: "%SRCROOT%"`); `originalUriBaseIds` has no `uri`, so no machine path ever enters the report. An absolute path, a path containing `..`, a drive-letter path or a URL-like path is dropped from the location. The `uri` is percent-encoded per segment according to RFC 3986 (`/` is kept; a space, `#`, `?`, `%`, `:` and non-ASCII characters are encoded); the text and JSON formats keep the plain relative path.
- Each result carries `partialFingerprints["causorynFinding/v1"]`, a stable digest that does not include the line number (it survives code moving).
- Messages are sanitised (control characters and ANSI escapes removed) and capped at 1000 characters; raw error text and machine paths never enter the report.
- There are no timestamps; results are ordered by path, line, rule id and fingerprint, so the same input gives byte-identical output.

**Limits.** Output is bounded: at most 1000 architecture findings, 1000 contract findings and 500 findings per insight are written. Truncation affects **only the written list**: the findings are ordered first (unsuppressed before baseline-suppressed, then `error`, `warning`, `note`) and the first N are written; the summary counts and the exit code are computed from the **full** list. A `...-truncated` notification states how many findings were not written, per level. The index obeys the same `CAUSORYN_CONFIG.index` and `maxFileBytes` limits as the MCP server; a workspace above `index.maxFiles` exits `2` and is never silently cut short. `CAUSORYN_CONFIG` is read, but only its read-side keys (`ignore`, `extraIgnore`, `gitignorePatterns`, `gitignoreIgnoreCase`, `binaryExtensions`, `extensionFilterMode`, `allowedExtensions`, `maxFileBytes`, `index`) are applied; `storage`, `wiki`, `output` and `allowRoots` are ignored, so no data database is opened and no directory is created.

**GitHub Actions: upload the SARIF to code scanning.** The workflow below checks a pull request against the **target branch's rules** (a PR that edits the rules file is measured with the target branch's rules, not its own) and uploads the result to GitHub's code scanning tab. Two details keep the gate closed: `--base` names the target branch (without it the rules come from `HEAD`, which the pull request controls) and `--checks architecture` is an explicit list, so the run is **strict** (the job fails with `2` if the rules cannot be found, come from the working tree, or some tracked source files were skipped as too large, link/special or unreadable; files that the operator's ignore list covers, such as a committed `vendor/`, do not break the gate; the default mode can pass with `0` although a check was not evaluated). `fetch-depth: 0` is needed so `--base` resolves; the branch name reaches the shell through an environment variable (injection hardening); when the run fails with `2` no file exists, so the upload is skipped.

```yaml
name: causoryn-check
on:
  pull_request:

permissions:
  contents: read

jobs:
  check:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write   # for upload-sarif
    steps:
      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version: 24

      - name: Run causoryn check
        env:
          BASE_REF: ${{ github.base_ref }}
        # Exit 1 (findings) fails this step; the next step still runs (when the SARIF file exists) and uploads the report.
        run: npx causoryn@<version> check . --base "origin/${BASE_REF}" --checks architecture --format sarif --output causoryn.sarif --fail-on error

      - name: Upload SARIF to code scanning
        if: ${{ !cancelled() && hashFiles('causoryn.sarif') != '' }}
        uses: github/codeql-action/upload-sarif@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5
        with:
          sarif_file: causoryn.sarif
          category: causoryn
```

Replace `<version>` with an exact package version that includes `check` (an exact pin is recommended for CI). `--output causoryn.sarif` writes one explicitly named file inside the workspace; you may want to add it to `.gitignore`. Use `--format text` for a step that wants plain text.

---

## 2. Pre-Import Node.js `>= 24` Guard & Plugin Launcher

### 2.1 `scripts/lib/node-version-guard.mjs` (`assertSupportedNodeVersion`)

Both `scripts/causoryn.mjs` and `scripts/plugin-mcp-launcher.mjs` run this dependency-free guard **before** importing any bundle or the native `better-sqlite3` addon. On Node.js `< 24` it writes `[causoryn] Unsupported Node.js version (...). Causoryn requires Node.js >= 24.` to `stderr`, writes nothing to `stdout`, and exits `2`. This keeps MCP stdio framing clean and avoids opaque native-addon load errors on old runtimes.

### 2.2 `scripts/plugin-mcp-launcher.mjs` & version pinning

Host plugin manifests (`.claude-plugin/plugin.json`, `.zcode-plugin/plugin.json`, `packages/causoryn/mcp_config.json`) start `scripts/plugin-mcp-launcher.mjs` with `node` directly instead of a nested `npx` process, from the plugin root wherever the host has a `cwd` field. `.codex-plugin/mcp.json` starts it through the plugin-root launcher `./scripts/causoryn-plugin` (`scripts/causoryn-plugin.cmd` on Windows) with `"cwd": "."`, which changes to the plugin root before it looks up `node`; the Codex server takes the project from Codex's tool-call sandbox state (see the [Codex guide](hosts/codex.md)). The launcher:

- Accepts `--expected-version <semver>` (or `--expected-version=<semver>`) and/or `CAUSORYN_EXPECTED_VERSION`; all other arguments are forwarded to the server.
- Accepts `--project-dir <dir>` (or `--project-dir=<dir>`; ZCode passes `${ZCODE_PROJECT_DIR}`): a fully qualified local path to an existing directory (no UNC/device path, no NUL, no unexpanded `${…}`) becomes the server's working directory just before the bundle loads, so `--allow-cwd` applies its project-root safety check to it. Any other value is ignored with `[causoryn-launcher] --project-dir ignored (<reason>)` on `stderr`, and the server waits for MCP `roots/list`. The flag is never forwarded to the server.
- Refuses to start if the two pins disagree, if `package.json#name` is not `causoryn`, if `package.json#version` differs from the pin, or if `dist/mcp-server.mjs` is missing or fails to load. This stops a stale cached plugin copy from running silently. Every refusal (also Node.js older than 24 and a rejected `CAUSORYN_ASSET_ROOT`) logs the reason to `stderr` with `[causoryn-launcher]`, answers every JSON-RPC request with error `-32000` `Causoryn could not start: <reason>` so the host can show it (Claude Code sends `server/discover` before `initialize`, so the first request is not always `initialize`), and exits `2` once the `initialize` answer is written (also when stdin ends or no `initialize` arrives within 10 s).
- Sets `CAUSORYN_ASSET_ROOT` to the package root when unset or blank and imports `dist/mcp-server.mjs`. An inherited value is kept only when it is an absolute path to an existing directory holding the same `causoryn` package version (its `package.json`) with a `native/` directory; anything else is refused with `[causoryn-launcher] CAUSORYN_ASSET_ROOT rejected …` (see above).

### 2.3 The npm bin `scripts/causoryn.cmd`

`package.json#bin.causoryn` (what `npx causoryn` and a global install run) is a launcher without a shebang, one file that POSIX `sh` and `cmd.exe` both read (F20). It starts `scripts/causoryn.mjs` with the absolute Node npm runs (`npm_node_execpath`); without npm it takes `node` from `PATH` (on Windows it refuses a `node.exe` that an empty, `.` or other relative `PATH` entry finds in the current directory or below it). It passes Node no option except the `-e` of its POSIX branch, because the indexer's worker threads inherit Node's options. On Windows the arguments are never parsed by `cmd.exe` again: the launcher echoes them unparsed into two files under `%LOCALAPPDATA%\causoryn\argv` with the console in UTF-8 (`chcp 65001`, code page restored right after), and `scripts/lib/windows-argv.mjs` removes the files, splits the text as the C runtime does and imports the CLI. Whoever can write that directory could choose the arguments, so it is not `%TEMP%` (which may grant other accounts Modify); the launcher refuses to start without an absolute `LOCALAPPDATA`. Starts that share a console take the lock directory `argv\lock` (with an owner token; released only by its owner) for the code page window and refuse when the code page changed meanwhile; a start waits up to 15 s, breaks a lock unchanged for 15 s and refuses at once when `lock` is a file or a link. Other programs in the console see 65001 for those milliseconds; a start killed inside the window leaves the console at 65001 until the start that breaks its lock restores the code page it recorded. Later starts remove capture directories left behind for 10 minutes; an argument with a `FOR` variable reference (`%~`, `%#`, `%]`) is refused with exit `2`, and so is a start without a console code page. Limits (details in `SECURITY.md`): on POSIX npm's bare `sh` lookup means the MCP Registry entry gives no protection against a hostile repository's `node_modules/.bin/sh` (the server reports it afterwards: when npm exec started it, it repeats npm's lookup on the `PATH` it inherited and, if the first `sh` is not the system shell or a `node_modules/.bin` entry before the system shell holds one, writes a `stderr` line and a `causoryn_status` warning; `causoryn doctor` lists npx host entries under `[npx Launch]`); PowerShell and Git Bash start a global install through `cmd.exe /c`, which acts on `& | < > ^` and `%NAME%` in an argument without spaces before the launcher runs; and a program that starts the bin without a shell gets `Exec format error` unless its exec falls back to `sh` (Node on Linux does; Python, Node on macOS, Rust and Go do not). Host entries written by `causoryn setup` start `node <runtime>/scripts/causoryn.mjs` by absolute path and never use this bin.

---

## 3. Startup Modes, Workspace Discovery & Safety Model

### 3.1 Startup modes

| Mode | How it starts | Root source | Initial index |
|---|---|---|---|
| **Bare** | `node dist/mcp-server.mjs` with no arguments (or `packages/mcp-server/src/stdio.ts`) | `CAUSORYN_CONFIG.allowRoots` only; without it, `allowRoots: []` and a `stderr` note, so workspace tools return `WORKSPACE_NOT_AUTHORIZED` | If `autoIndex` is on and a root is set: reuses the published snapshot from `storage.dataDbPath` when one exists, otherwise indexes **synchronously before** the server connects. |
| **CLI activation** | Any `causoryn mcp ...` argument | `--root` / `CAUSORYN_CONFIG.allowRoots` > safe cwd with `--allow-cwd` > MCP `roots/list` with `--allow-cwd` > none | Deferred: started about 100 ms after MCP `initialized`, or on the first `causoryn_status` call, so `initialize` and `tools/list` return immediately. If the SQLite store already has a published snapshot, it is served at once and a background incremental refresh is queued. |

Both modes resolve their startup settings through the same resolver (`resolveMcpServerSettings`): tool profile `--tool-profile` > `CAUSORYN_TOOL_PROFILE` > `CAUSORYN_CONFIG.toolProfile` > `core`, output schema profile `--output-schema` > `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE` > `omit`, `CAUSORYN_INDEX_WAIT_MS`, the call limits ([§3.6](#36-call-limiter-and-cancellation)) and the live watcher ([§3.7](#37-opt-in-live-file-watcher---watch)). Bare mode takes no flags, so only the environment and `CAUSORYN_CONFIG` apply.

### 3.2 Non-blocking indexing, warm reads & freshness

- **Worker thread:** index jobs run in a `worker_threads` worker (`dist/index-worker.mjs`) with an in-process async fallback, so the MCP event loop keeps answering while a large repository is analyzed.
- **Warm start:** with an existing `graph.sqlite`, `getLatestSnapshotMeta` reads snapshot metadata without loading the whole graph, the published snapshot is served immediately, and a background incremental refresh (reusing unchanged per-file facts from `file_facts`) picks up files edited while the server was not running. After later code changes, call `causoryn_status` with `action: "refresh"`.
- **Bounded wait:** snapshot-dependent tools wait up to `CAUSORYN_INDEX_WAIT_MS` (default `15000`, `0` = no wait) for the first index, then return a structured `{ indexing: true, status: "indexing", jobId, progress, retryAfterMs }` payload with `status: "partial"` instead of failing. Clients that send `_meta.progressToken` receive `notifications/progress`.
- **Stale reads:** while a re-index runs, responses carry a `stale=true` warning and serve the latest published snapshot.
- **SQLite settings:** WAL journal mode, `busy_timeout = 5000`, `page_size = 4096` set on new databases (SQLite's default page size; a configuration fact, not a security control). Causoryn opens only database files in its own data directory, never database or WAL files from an analyzed workspace.

### 3.3 `inspectProjectRootSafety` — rejected roots

Before any filesystem call, `isUncOrDevicePath` (`packages/workspace/src/path-safety.ts`) rejects `\\host\share`, `//host/share`, `\\?\...` and `\\.\...` paths, so a candidate root can never trigger an outbound SMB/NTLM connection. The remaining path is canonicalized with `realpathSync` (Win32 `\\?\` prefixes stripped) and rejected if it matches any rule below. Every candidate from `--allow-cwd` or `roots/list` goes through this check; explicit `--root` / `allowRoots` values are trusted as given (they are only checked for UNC/device form and, with `--auto-data-dir`, for being existing directories).

1. Empty, NUL-containing, unresolvable or non-directory paths.
2. Filesystem and drive roots (`/`, `C:\` and any other drive root).
3. The home directory (`$HOME` / `%USERPROFILE%`) **and every ancestor of it** (`/home`, `/Users`, `C:\Users` ...).
4. Causoryn data directories and their subdirectories: `~/.causoryn`, `ZCODE_PLUGIN_DATA`, `--data-dir`.
5. Plugin, bundle and install-cache directories: `~/.causoryn/runtime`, `~/.gemini`, `~/.antigravity`, `~/.claude/plugins`, `~/.zcode/plugins`, `~/.codex/plugins`, `~/.agents/plugins`, `CLAUDE_PLUGIN_ROOT`, `ZCODE_PLUGIN_ROOT`, paths with `node_modules` or `_npx` segments, directories with plugin install markers such as `bundle-manifest.json`, and any directory inside a `causoryn` plugin installation (monorepo workspace roots are recognized and not rejected for this reason). These markers are probed without trusting what the candidate holds: entries are `lstat`ed top down and nothing below a link is touched, the monorepo markers (`AGENTS.md`, `packages/`, `adapters/`) count only as real entries, `package.json` and plugin manifests are read with the descriptor-bound bounded reader (at most 64 KiB), and a marker behind a link whose target chain reaches a UNC/device path rejects the candidate before the link is followed. A local link is followed only after that inspection, so symlinked plugin installs are still recognized.
6. Sensitive user directories and everything inside them: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.claude`, `~/.codex`, `~/.zcode`, and the directories named by `CODEX_HOME` and `CLAUDE_CONFIG_DIR` (when set to an absolute local path; Codex passes `CODEX_HOME` to the plugin server), wherever they are.
7. System directories, including everything below them: `/etc`, `/private/etc`, `/System`, `/usr`, `/proc`, `/sys`, `/root`, `/bin`, `/sbin`, `/lib`, `/dev` on POSIX; `SystemRoot`, `WINDIR`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramData` and the fallbacks `C:\Windows`, `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData` on Windows.
8. Shared scratch roots, as exact matches only (project subdirectories inside them stay allowed): `os.tmpdir()`, and on POSIX `/tmp`, `/private/tmp`, `/var`, `/private/var`, `/var/tmp`, `/private/var/tmp`.

### 3.4 Dynamic MCP `roots/list` binding

With `--allow-cwd` and no explicit roots, `attachMcpRootsWorkspaceBinder` manages the root:

1. If the cwd is unsafe (typical for desktop IDEs that start servers in `$HOME`, `/` or a plugin folder), the server starts with `allowRoots: []` instead of failing.
2. On `oninitialized`, before the first tool call, and on every `notifications/roots/list_changed`, it runs a single-flight `roots/list` request (5,000 ms timeout) if the client advertises the `roots` capability.
3. The `file://` URIs are checked in order with `inspectProjectRootSafety`; the first safe directory (with `--client antigravity` only the last listed root, the session directory: Antigravity lists `[<agy process directory>, <session directory>]` when the two differ, measured on agy 1.5.16 on Windows; when that root is unsafe the server stays unbound instead of falling back to agy's process directory) is bound atomically through `DynamicCausorynContext.rebind()` (provisioning its data directory when `--auto-data-dir` is on and closing the previous SQLite handles).
4. If a later list contains no safe root, the server rebinds to `allowRoots: []`. A cwd that was bound at startup can also be replaced when the client sends `roots/list_changed`.

### 3.5 Ignore discovery & smart `bin/` handling

When the server builds its configuration from CLI flags (`buildWorkspaceAutoConfig` + `workspace-ignore-discovery.ts`), it merges ignore patterns from the primary root into `extraIgnore`, in this order:

1. The root `.gitignore` (at most 256 KB, read with `O_NOFOLLOW` and a `(dev, ino)` check, so symlinks are not followed).
2. `.git/info/exclude`, only if `.git` is a real directory (not a symlink).
3. Nested `.gitignore` files found by a bounded walk: depth ≤ 6, at most 64 files and 4,000 directories; each pattern is scoped to its own subdirectory; at most 1,000 discovered patterns in total. Negations are handled conservatively (broad directory patterns that could hide a negated file are left out).

The discovered patterns are also marked in `gitignorePatterns` (an entry the caller's own `extraIgnore` already holds stays a configuration pattern). Discovery also reads the repository's own `core.ignorecase` from `<root>/.git/config`, and from `<root>/.git/config.worktree` when `extensions.worktreeConfig` is on, only when `.git` is a real directory and with the same identity checks as `.git/info/exclude`. It never reads global or system config, never runs git and does not follow includes. When the value is `true`, `gitignoreIgnoreCase` is set.

One discovery run also has total budgets, charged with the steps the matcher really takes (patterns are compiled once per run): the prune checks of both walks (pruned directories included) count toward `MAX_DISCOVERY_MATCH_WORK` (300,000,000 steps), the negation-conflict check of every parsed entry (dropped entries included) toward `MAX_DISCOVERY_NEGATION_WORK` (20,000,000 steps), and every directory entry the walks examine toward `MAX_DISCOVERY_DIRECTORY_ENTRIES` (200,000). Realistic repositories use a few percent of them. A run that exhausts the match-work or directory-entry budget stops there deterministically, keeps the patterns accepted so far and skips the remaining sources (`[causoryn] ignore discovery stopped at its <match-work|directory-entries> budget in <root>; … later nested .gitignore files were not read, so files they ignore may be indexed …`). A run that exhausts the negation budget keeps every later entry without the conflict check, so more is ignored, and goes on (`[causoryn] ignore discovery reached its negation-work budget in <root>; … files that a "!" rule re-includes may be ignored …`). Both lines go to `stderr`; startup continues. The same outcome appears in the `causoryn_status` envelope `warnings` and in front of the warnings of every index job, without a local path (`ignore discovery stopped at its <directory-entries|match-work> budget: …` or `ignore discovery reached its negation-work budget: …`); a `roots/list` rebind replaces or clears it with the new binding. With `--auto-data-dir` the server also records it in `ignore-discovery-notice.json` in the workspace data directory, which `causoryn doctor` reports under `[Ignore Discovery]` ([§1.2](#12-causoryn-doctor--read-only-health-check)); a later complete run removes the file, and a failed write is logged and startup goes on.

If the caller does not pass its own `ignore` list, the blunt default `**/bin/**` is replaced by `.NET` output patterns (`**/bin/{Debug,Release,x64,x86,AnyCPU}/**` plus `<projectDir>/bin/**` for up to 128 `.csproj`/`.fsproj`/`.vbproj` projects found within depth 4), so Node `bin/*.ts|js` and Rust `src/bin/*.rs` sources stay indexed. Matching runs on a regex-free glob matcher (`packages/workspace/src/ignore-matcher.ts`) that checks a path and all its ancestors in one pass per pattern within a work budget per ignore pass (lexical, canonical, native: `IGNORE_MATCH_WORK_BUDGET`, 1,000,000 steps each; when one runs out the path is denied with rule `ignore-match-budget`). An index run adds up the matcher steps of all decisions: past `MAX_INVENTORY_IGNORE_WORK` (10,000,000,000 steps), or when a path could not be decided within a pass budget, it ends with `indexing/limit-exceeded` (naming how many paths and the first one) instead of leaving paths out. When the default `**/.git/**`, `**/.env*` and `**/*.pem` rules are in effect they are matched again with look-alike folding on every platform, so `.GIT/config`, `.ENV.local`, `.gıt` or a spelling with a zero-width or other default-ignorable character are denied too. See [Language Analyzers](language-analyzers.md).

**Letter case and look-alike spellings (F44):** every `ignore` entry other than Causoryn's built-in build-output and cache defaults, and every `extraIgnore` entry not marked in `gitignorePatterns`, is matched a second time with the same look-alike folding (NFKD; combining marks and default-ignorable code points dropped; upper- then lower-cased) on every platform; a deny on either pass denies. So on Linux and macOS `Config/Secrets.json` also excludes `config/secrets.json`, and on every platform `café/` also excludes `cafe/`. The built-in defaults keep the platform's case rule (case-insensitive on Windows only), so a Kubernetes `pods/` directory is not caught by the CocoaPods `Pods/` rule on Linux. Entries marked in `gitignorePatterns` follow the repository: with `gitignoreIgnoreCase` they are folded too (letter case, as git does with `core.ignorecase=true`, and look-alike spellings), so `Secrets/` also excludes `secrets/`; otherwise they keep the platform's case rule. A repository with `core.ignorecase=true` gets a new index configuration hash and is fully re-indexed once. The folded pass runs only where folding changes the path or the pattern, so ordinary lower-case paths still cost one pass. On Linux and the BSDs, which have no native canonical name, a path that a tool argument names is also re-checked in the spelling its directory listings store: a component that its parent's listing does not hold verbatim is replaced by the entry with the same device and inode, and the rules are matched on that spelling too. A spelling that cannot be verified (a directory that cannot be listed, inode 0, no matching entry, more than 200,000 listed names and lookups) is denied with rule `on-disk-spelling`. The inventory walk, the watcher and the history paths take their names from directory listings, OS events or git objects and skip this re-check. Residuals: `core.ignorecase` is not read through includes, from the `.git` file of a linked worktree or submodule, or for a root below the repository's top level; the negation conflict check of discovery stays case-sensitive (more is ignored, never less); a change between the listing and the open is not seen.

### 3.6 Call Limiter and Cancellation

Every tool call goes through one server-wide limiter (`packages/mcp-server/src/call-limiter.ts`). The limiter only schedules: it never looks at arguments or results.

| Setting | Flag | Environment variable | Default | Valid range |
|---|---|---|---|---|
| Calls running at the same time | `--max-concurrent-calls` | `CAUSORYN_MAX_CONCURRENT_CALLS` | `8` | 1–64 |
| Calls waiting for a slot (FIFO) | `--max-queued-calls` | `CAUSORYN_MAX_QUEUED_CALLS` | `64` | 0–1024 (`0` = no queue) |
| Longest wait for a slot | `--queue-wait-ms` | `CAUSORYN_QUEUE_WAIT_MS` | `30000` | 1–600000 |
| Wall-clock budget of a started call (queue wait excluded) | `--call-budget-ms` | `CAUSORYN_CALL_BUDGET_MS` | `120000` | 1–3600000 |

- **Precedence:** flag > environment variable > default. Values must be decimal whole numbers (at most 9 digits); an out-of-range, fractional or non-numeric value stops startup with exit code `2` and `stderr` names the flag or variable, even when a higher-precedence flag would have overridden it. Nothing is written to `stdout`.
- **Saturation:** when `maxConcurrent` calls are running and the queue is full (or a call waited `--queue-wait-ms` without getting a slot), the call is not started and a `LIMIT_EXCEEDED` envelope returns: `retryable: true`, and `userAction` names the setting (`CAUSORYN_MAX_CONCURRENT_CALLS` / `CAUSORYN_MAX_QUEUED_CALLS`). The queue never grows without bound.
- **Budget:** the work of a call that exceeds its budget is stopped through the cancellation signal and `LIMIT_EXCEEDED` returns (`retryable: false`; `userAction` names `CAUSORYN_CALL_BUDGET_MS`). `causoryn_status`, `causoryn_get_capabilities`, `causoryn_index_status` and `causoryn_refresh_index` do not queue and take no slot (a saturated server can still be asked for status) but are bound by the budget.
- **Composition:** the history tools' fresh commit analysis limit (`CAUSORYN_HISTORY_MAX_CONCURRENT`, `CAUSORYN_HISTORY_BUSY_WAIT_MS`, [§6](#6-environment-variables)) works separately inside the call limiter: the call limiter bounds calls, the history limiter bounds the commit analyses inside one call. Both follow the cancellation signal. A history call that waits in the call queue does not use up any history budget: the history request time starts when the call handler starts.
- **Per-tool budget:** the plain `--call-budget-ms` is meant for tools that read the graph. `causoryn_compare_architecture` and `causoryn_architecture_timeline` carry their own time limits: the request time `CAUSORYN_HISTORY_MAX_REQUEST_MS` (default 300 s, history slot wait included) and, per commit, `CAUSORYN_HISTORY_MAX_ANALYSIS_MS` (120 s); when time runs out they return a partial result with `unanalyzed` points. So that the call budget does not cut that designed partial result short with `LIMIT_EXCEEDED`, the budget of these two tools is `max(--call-budget-ms, CAUSORYN_HISTORY_MAX_REQUEST_MS + CAUSORYN_HISTORY_BUSY_WAIT_MS + CAUSORYN_INDEX_WAIT_MS + 15 s)` (300 + 30 + 15 + 15 = 360 s with the defaults). `CAUSORYN_INDEX_WAIT_MS` (the first-index wait, default 15 s) is spent inside the call budget and the history request time only starts when the handler starts, so that wait is added too; without it a raised index wait could let the call budget expire before the history deadline. Raising `CAUSORYN_HISTORY_MAX_REQUEST_MS` raises the history budget with it, so `--call-budget-ms` need not be touched. `causoryn_wiki_build` and `causoryn_export_documentation` write their output and do not observe cancellation; a budget could not stop them and would only make them report "failed", so their budget is the hard maximum (3600000 ms) and they still queue.
- **Cancellation:** when the client sends `notifications/cancelled` or the transport closes, the call's `AbortSignal` aborts. Cancellation takes effect at these points: the queue wait, the first-index wait, the handler start, the history slot wait, the history worker (the worker is terminated) and the `causoryn_verify_change` projection phase boundaries. The MCP SDK already drops the response of the cancelled request. **Limits:** a synchronous graph traversal that is already running cannot observe cancellation, runs to its end and its result is discarded; writes that have already started (the `causoryn_wiki_build` publish, the `causoryn_export_documentation` output, queued index jobs) are not cancelled and complete. Work that ignores the signal and has not stopped within 5 s gives its slot back anyway (one line is logged to `stderr`). There is no separate `CANCELLED` error code. Cancellation flows through one channel: the call scope (`call-scope.ts`, `AsyncLocalStorage`); handlers take no separate signal parameter. Work that outlives a call starts outside that scope: the loop that drains the index job queue and the file watcher (its OS handle and timers) do not see the signal of the call that started them. The server's own timers (the call limiter's queue-wait, budget and grace timers) do not keep the process alive: after stdin EOF a stuck call does not delay the exit.
- **Behaviour change:** earlier versions let tool calls run without bound and without a time limit. Load above the default limits is now refused with `LIMIT_EXCEEDED`; if a long call on a heavy repository exceeds its budget, raise `--call-budget-ms` / `CAUSORYN_CALL_BUDGET_MS`.

Contract details: [MCP Tool Contracts](tool-contracts.md).

### 3.7 Opt-in Live File Watcher (`--watch`)

By default Causoryn does not watch files: call `causoryn_status` with `action: "refresh"` after changes. `--watch` (or `CAUSORYN_WATCH=1`) turns on an opt-in watcher; `--no-watch` overrides the environment variable and turns it off. Accepted values are `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off`; any other value stops startup with exit code `2`.

- **Bound to the authorized root:** the watcher attaches to the first authorized root of the context (`--root`, `CAUSORYN_CONFIG.allowRoots`, `--allow-cwd` or `roots/list`); it waits in the `waiting` state until the first snapshot is published (the fingerprint table can only be built from a published snapshot; built earlier, the files the first index writes would count as "changed") and starts when it is. At that moment one incremental catch-up job is queued so that changes made during the first indexing are not lost (after a cold first index this is one more incremental pass). With no authorized root it watches nothing and its state is `unavailable` (one line goes to `stderr`). A `roots/list` rebind stops the previous context's watcher at once, even while calls of that context are still running, and the new context starts its own watcher on its own root; the watcher also stops when the server shuts down.
- **Incremental re-index:** events are collected in a 500 ms debounce window (trailing edge, waiting at most 2 s) and become an incremental index job through the existing `IndexJobManager` (one serial queue, atomic publish; files whose content did not change are skipped by a fingerprint check). When an index job that the watcher did not start itself finishes (for example `causoryn_status` with `action: "refresh"`), the fingerprint table is rebuilt from the new snapshot. Readers still always see the latest published snapshot.
- **Read-only and bounded:** the watcher never writes to the workspace; every event passes the workspace policy (`allowRoots`, ignore rules, binary and sensitive file rules), and paths outside it are neither seen nor counted. One window holds at most 5,000 distinct paths; beyond that the set is dropped and one full reconciliation job is queued at the end of the window (an event storm such as a bulk `checkout` cannot hold unbounded memory). The total number of bytes read for fingerprinting in one window is bounded too (64 MiB); paths beyond it are deferred to the next window and processed first there (a path that keeps changing and sorts early in the alphabet cannot starve a deferred one), so a large change storm cannot hold the event loop for long. If the OS watch stream errors (`EMFILE` etc.) the watcher becomes `degraded` and the server does not crash. The watcher does not keep the process alive: when the stdio transport closes (stdin EOF) the server exits even with `--watch` on. Watcher log lines go to `stderr` only as escaped, truncated lines.
- **State:** the `causoryn_status` `inspect` data carries `liveWatch: { enabled, state, lastEventAt, pendingChanges, stale }` (absent while the watcher is off; `state` is one of `waiting`, `watching`, `degraded`, `unavailable`, `stopped`); see [MCP Tool Contracts](tool-contracts.md) for the meaning of the fields.
- **Platform note:** the watcher uses `node:fs.watch(root, { recursive: true })`. On Linux this is subject to the `inotify` limits (`fs.inotify.max_user_watches`); on macOS the FSEvents stream may start delivering events a short time after it is opened.

---

## 4. Out-of-Tree Data Directory Layout

Causoryn never writes into the analyzed source tree. With `--auto-data-dir`, every MCP host that opens the same repository uses the same SQLite database (`graph.sqlite`, WAL mode). Single-writer coordination uses heartbeat leases in the `build_leases` table (`lease_id`, `owner_pid`, `host_label`, `hostname`, `owner_instance`, `heartbeat_at`, `expires_at`; default TTL 120 s, heartbeat every 10 s from the main thread and at phase boundaries), which prevents two concurrent publishers. On the same host a holder counts as alive while its PID is alive (the TTL is secondary); on another host only the TTL counts; a heartbeat older than 10 minutes (`CAUSORYN_LEASE_STALE_CEILING_MS`) always counts as dead. A run that finds a live holder waits for it (`waiting_for_peer`, up to `CAUSORYN_PEER_WAIT_TIMEOUT_MS`) and reuses its snapshot when the inputs match. `recoverOrphanBuilds` marks builds left in `building` state by a crashed process as recovered orphans.

```text
~/.causoryn/                                    # base dir for every host (override: --data-dir; ZCODE_PLUGIN_DATA only as a fallback)
├── runtime/                                    # persistent runtime staged by `setup` from an ephemeral npx cache
│   ├── package.json
│   ├── scripts/{causoryn.mjs,plugin-mcp-launcher.mjs,lib/node-version-guard.mjs}
│   ├── dist/{mcp-server.mjs,index-worker.mjs,index.js,bundle-manifest.json,node_modules/better-sqlite3,typescript-lib}
│   ├── native/{roslyn-worker,python-worker,go-worker,rust-worker}
│   └── skills/{causoryn,map-system,preflight-change,verify-change,architecture-blueprint}
├── installed-skills.json                       # `setup` install record: path + SHA-256 of every SKILL.md it wrote
├── workspaces/
│   └── <slug>-<hash12>/                        # mode 0o700 on POSIX; owner-only DACL on Windows
│       ├── graph.sqlite                        # storage.dataDbPath + wiki.dataDbPath: graph, file_facts, build_leases, symbol_fts, wiki store
│       ├── graph.schema-<N>.sqlite             # only when graph.sqlite has a newer schema than this build (never written by this build)
│       ├── ignore-discovery-notice.json        # only while the last ignore discovery ran out of a work budget (read by causoryn doctor)
│       ├── history/                            # history tools' commit-analysis cache (<commitSha>-<key>.json, owner-only)
│       └── exports/                            # mode 0o700 (owner-only DACL on Windows); output.allowedOutputDirs (e.g. causoryn-architecture-interactive.html)
└── cache/
    └── rust-worker-target/                     # writable Cargo target dir (CAUSORYN_RUST_TARGET_DIR) + causoryn-rust-worker.sha256.json pin
```

- **Base directory precedence** (`resolveBaseDataDir`): `--data-dir <absPath>` > `~/.causoryn`, the same for every host, so ZCode shares the index with the other hosts. `ZCODE_PLUGIN_DATA` is only a fallback, used when `~/.causoryn` cannot be created or written (an explicit `--data-dir` never falls back). `--data-dir` and `ZCODE_PLUGIN_DATA` must be absolute and must not be UNC/device paths; a set `ZCODE_PLUGIN_DATA` is validated even when it is not used.
- **Workspace folder name:** `<slug>` is the root's base name, lowercased, with characters outside `[a-z0-9._-]` replaced by `-`, trimmed of leading/trailing `.`, `_`, `-`, and cut to 48 characters (`workspace` if empty). `<hash12>` is the first 12 hex characters of the SHA-256 of the canonical root path. The slug is also the default `workspaceId`.
- **Shared database and legacy files:** earlier releases created one `graph-<client>.sqlite` per host. When `graph.sqlite` does not exist yet, the first start copies the newest valid legacy file into it once (each candidate is opened read-only and must pass `PRAGMA quick_check` with a supported `user_version`; the copy uses SQLite's online backup and is published without overwriting a file another process created first). Legacy files are left in place; `causoryn doctor` lists them so you can delete them. `--client` no longer changes the file name. On Windows the legacy files and their side files go through the ACL check with the other index files before the migration reads them. The copy is published as a hard link of a temp file (`.graph.sqlite.migrating-…`), which is then removed with retries (5 attempts, doubling delay); if it still cannot be removed, the published `graph.sqlite` is withdrawn and that start uses a fresh index. If the withdrawal fails too, that start stops on the hard-link refusal, and the next start removes the temp file when it is the same file as `graph.sqlite` (same device and file id) in Causoryn's own workspace directory; one it cannot remove is named in the log and in the refusal. The log line of a failed migration says what the start found (a fresh index, the existing `graph.sqlite`, or the second hard link).
- **Newer-schema guard:** if `graph.sqlite` was stamped by a newer Causoryn schema than this build supports, this build never writes it and uses `graph.schema-<N>.sqlite` (N = its own schema version) instead, logging one `stderr` line. The current schema is v6; v1–v5 databases are migrated on open, and `0.3.2` (schema v5) therefore leaves a v6 `graph.sqlite` alone and uses `graph.schema-5.sqlite`.
- **Containment checks before and after `mkdir`:** before creating anything, every existing ancestor of the target is checked (`assertDataDirAncestorsSafe`, `assertNotSymlinkDirectory`, `assertStrictlyOutsideWorkspaceRoots`): symlinks (CWE-59; the macOS system firmlinks `/var`, `/tmp`, `/etc` are allowed), dangling links, non-directories, and any path that resolves inside an authorized root are rejected with `CausorynConfigError`. After creation, `realpathSync` re-checks containment against TOCTOU races.
- **Ownership and mode:** the base (`--data-dir` or `~/.causoryn`), `workspaces`, `<slug>-<hash12>` and `exports` directories must not be links on any platform and, on POSIX, must be owned by the server's uid. Every directory a run creates (the base and its missing ancestors, `workspaces`, the workspace and `exports`) is `lstat`ed right after its `mkdir` (a link, a non-directory or another owner is refused), bound to its device and inode, checked again right before the `chmod 0700` (chmod follows links, so a component swapped for a link meanwhile is refused and nothing is changed) and verified afterwards, whatever mode the umask or a default ACL gave `mkdir`, so a user with umask `002` is not affected; Causoryn's own `workspaces`, workspace and `exports` directories are narrowed to `0700` when they already exist. Only a base that already existed (you may have chosen it yourself) is refused when group or others can write it, with a `CausorynConfigError` whose message suggests `chmod go-w <dir>` or another `--data-dir`; it is never chmod'ed. A chmod that fails, or a mode that is still too open afterwards, stops startup, so a server running as root over a directory owned by another user (for example a mounted host volume), or on a file system that ignores chmod (such as a WSL drvfs mount without the `metadata` option), fails at startup. Windows has no uid and `chmod` changes nothing there, so on Windows the ACL check below takes the place of the owner and mode checks, and its run creates the missing directories.
- **Windows ACL check (owner and DACL; F41, F48):** on Windows the server reads the security descriptors of its data paths with Windows PowerShell (`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, no shell, a fixed script, the paths in their `\\?\` form as JSON in an environment variable, a 15 s timeout, or 15 s plus 10 s per directory a run may create or narrow, at most 60 s, bounded output) and a minimal environment: only `SystemRoot`, `windir`, `TEMP`, `TMP` and `PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules`. A data directory with a path component that ends in a dot or a space, names a device or holds a colon (an alternate data stream) is refused before anything is created, since Node and .NET would reach different entries. With `--auto-data-dir`, one run per start or `roots/list` rebind covers the base (`--data-dir`, `~/.causoryn` or `ZCODE_PLUGIN_DATA`), `workspaces`, the workspace directory, `exports`, and the existing `graph.sqlite`, `graph.schema-<N>.sqlite` and legacy `graph-<client>.sqlite` files with their `-wal`, `-shm` and `-journal` files, before any database is read or opened (the legacy migration included). A declared `storage.dataDbPath` / `wiki.dataDbPath` is checked with its parent directory before it is opened ([§5.2](#52-field-reference)).
  - *No-write rule* (every path): the owner must be the current user, SYSTEM or Administrators, and no allow entry may give another SID a right that writes, appends, deletes, renames or re-permissions the entry: write data, append data, write EA, write attributes, delete child, `DELETE`, `WRITE_DAC`, `WRITE_OWNER`, `ACCESS_SYSTEM_SECURITY`, `MAXIMUM_ALLOWED`, `GENERIC_WRITE` or `GENERIC_ALL`. Inherit-only entries count, except an inherit-only `CREATOR OWNER` entry; an `OWNER RIGHTS` entry applies to the owner.
  - *Owner-only rule* (the Windows form of `0700`): Causoryn's own directories (`workspaces`, the workspace directory, `exports`, and the base and its missing ancestors only when this start creates them) and the index files inside the workspace directory. In the same run, and only after every existing path passed its rule (an existing base before anything is created inside it), the missing directories are created, top down, with `Directory.CreateDirectory` and a protected DACL: full control, inherited by everything inside (object and container inherit), for the current user's SID, `S-1-5-18` and `S-1-5-32-544` only. Whatever the folder above passes on never reaches them (on POSIX Node still creates them `0700`). Each existing such directory that another account can still read is narrowed to the same DACL; the owner is kept. A Cloud Files (OneDrive) folder is narrowed like any other directory (its reparse tag is read); a symbolic link, a junction (mount point) and any reparse tag Causoryn does not classify are refused, naming the tag. A narrowing that the timeout cut short is finished on the next start: an owner-only directory is narrowed again when an index file inside it fails the owner-only rule only through entries inherited from before. Then every path is read again, and these directories and the index files must give no other SID `FILE_READ_DATA` / `FILE_LIST_DIRECTORY`, `MAXIMUM_ALLOWED`, `GENERIC_ALL` or `GENERIC_READ` (mask `0x92000001`). Reading attributes, extended attributes or the security descriptor, and traverse, stay allowed, as POSIX lets others `stat` a path. Windows passes the new entries on to the files that inherit; an entry set on a file itself stays, so an index file whose own entry gives another account read access stops startup (remove that entry; Causoryn never removes it). An existing base is never changed and, like a declared `dataDbPath`, keeps only the no-write rule, as on POSIX.
  - *Parent rule* (only when the server creates the data directory): the existing folder it is created in is read in the same run, judged by this rule instead of the no-write rule, and never changed. It must be owned by the current user, SYSTEM, Administrators or TrustedInstaller, and no allow entry that applies to it may give another SID `DELETE` (except on a volume root, which cannot be deleted or renamed), `FILE_DELETE_CHILD`, `WRITE_DAC`, `WRITE_OWNER`, `ACCESS_SYSTEM_SECURITY`, `MAXIMUM_ALLOWED` or `GENERIC_ALL`; otherwise startup is refused and nothing is created. Creating entries in it stays allowed, as drive roots allow it.
  - *Fail closed:* a NULL or missing DACL, an SDDL that cannot be parsed or is not printable ASCII, an ACE type other than plain allow or deny, unknown access bits, a creation or narrowing that fails, paths that do not fit one run, and a PowerShell that times out or prints something unexpected all stop startup with a `CausorynConfigError`. The script reports PowerShell's language mode first: a mode other than `FullLanguage` (for example `ConstrainedLanguage` under AppLocker or WDAC script enforcement), or a PowerShell that cannot run, leads to the fallback checks below; startup stops only when they cannot run either, naming every reason. A timeout says that the next start finishes an interrupted narrowing. Links are refused before the run, and each path's device and file id are compared after it, again before the legacy migration reads the workspace directory, and once the databases are open (each database file and its directory; not the SQLite side files, which another host may recreate). An optional SQLite side file that SQLite (of another host) removes during the run is accepted when it is still absent; another entry or a link in its place is refused.
  - *Locked-down machines (AppLocker, WDAC):* when the script reports `ConstrainedLanguage` (or another restricted mode), a second fixed script reads each path with `Get-Acl` only (it imports the Security module by its manifest under `$PSHOME` with auto-loading off, and prints one line per path; the paths travel newline-separated in an environment variable). When PowerShell cannot start (for example `ENOENT`, `EACCES` or a policy block) or exits non-zero with nothing recognisable, `icacls.exe <path> /save` reads each DACL into a temporary folder in the profile that is made owner-only, checked empty and owner-only, and removed afterwards. Both take the user's SID from `whoami.exe /user /fo csv /nh` (the built-in Administrator is the SDDL alias `LA`), apply the same rules in the same order, create missing directories with Node and narrow each at once with `icacls /inheritance:r /grant:r` by SID (an allow entry set on the directory itself for another SID is removed with `/remove:g`), check that a new directory is still empty and the same directory, and read every path again. They cannot read a reparse tag, so they refuse to narrow any reparse point, a OneDrive folder included. icacls cannot read the owner (it saves the DACL only), so without PowerShell no owner is assumed: each DACL is judged with the owner unknown (nothing is allowed because of the owner; an `OWNER RIGHTS` entry counts as another SID's), every data path must resolve inside the account's profile (`os.userInfo().homedir`, not `USERPROFILE`; the real path of its nearest existing folder, no link below the profile), and every existing folder from the profile down to it must pass the no-write rule. A path outside the profile is refused with the advice to choose a data directory inside it. The method and its limitation appear as a `causoryn_status` warning and a `stderr` line. `causoryn doctor` reports `dataDirAcl.method`; without PowerShell it stops before reading, since it creates nothing, not even that temporary folder. Measured on the developer machine (median of 5, six data paths, minimal environment, ConstrainedLanguage simulated): 0.53 s to read in ConstrainedLanguage mode and 0.87 s when it narrows three directories; without PowerShell 0.34 s and 0.54 s. Importing the Security module by its manifest kept that script at about 0.25–0.3 s with a cold module analysis cache, where auto-loading `Get-Acl` took 1.1–2.1 s. Because these two methods create a missing data directory first and narrow it right after, they refuse to create one in a folder that would pass write, delete or re-permission rights on to it for another account (for example a new `--data-dir` at the root of a data drive, which passes Modify on to Authenticated Users): create that directory yourself with only your account, SYSTEM and Administrators allowed, or choose one inside your user profile. Without PowerShell, the temporary folder the ACLs are saved in must still be the same private folder after the last read, otherwise the check fails closed.
  - The refusal names the path and the SID, with an English name for well-known SIDs (for example `S-1-5-11 (Authenticated Users)`), never the current user, and says how to fix it. A `--data-dir` in a new folder at a drive root needs nothing: the server creates it private. An existing data directory that fails, for example a folder at a drive root made earlier by another program, which inherits `Authenticated Users: Modify`: run `icacls "<dir>" /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F" *S-1-5-18:(OI)(CI)F *S-1-5-32-544:(OI)(CI)F`, or choose a directory inside the user profile. The default `~/.causoryn` passes. Measured cost: about 0.5 s per start (median on the measuring machine; more under load); narrowing adds about 75–100 ms, and a small helper (about 200 ms) is compiled with the .NET Framework C# compiler only when narrowing meets a reparse point. The script uses .NET only and never loads a PowerShell module: with the minimal environment, each module auto-load took 17–26 s on a GitHub Windows runner. `causoryn doctor` reports the same verdict without changing anything ([§1.2](#12-causoryn-doctor--read-only-health-check)).
  - Residuals: the folders above the one a new data directory is created in, and the ancestors of an existing base, are not checked (as on POSIX); a change after the check (TOCTOU) is not seen; files in `exports` other than the index files are not ACL-checked; other accounts may still read attributes, extended attributes and the security descriptor; on FAT/exFAT the file id binding is weaker; the history cache keeps its "inside the user profile" rule; `causoryn setup` does not inspect Windows ACLs; on a locked-down machine: a reparse point among Causoryn's own directories (such as a OneDrive folder) is refused instead of narrowed; a directory a fallback check creates carries the inherited DACL until `icacls` narrows it right after (anything created inside it meanwhile is refused); without PowerShell an entry inside the profile that another account owns but cannot write is not detected, and no Windows program reads the owner without PowerShell or a shell (icacls saves no owner, `fsutil file layout` needs elevation and shows no SID, WMIC is gone from current Windows 11); the fallbacks were tested with ConstrainedLanguage simulated and PowerShell failures injected, not on a machine with real AppLocker or WDAC enforcement.
- **`CAUSORYN_CONFIG` wins:** if `CAUSORYN_CONFIG` already sets `storage.dataDbPath`, `wiki.dataDbPath`, `output.allowedOutputDirs` or `workspaceId`, `--auto-data-dir` keeps those values and only fills the missing ones.
- **One root per database:** each graph and wiki database records the canonical root of `allowRoots[0]` (real path, case-folded on Windows) for its `workspaceId` and, since storage schema v6, marks it as canonical (`workspaces.root_canonical`): a marked root is compared as recorded, without following links, so a recorded root that later becomes a link is refused. The `<slug>-<hash12>` layout gives every root its own database; a database that a `CAUSORYN_CONFIG` reuses for a second root under the same `workspaceId` is refused at startup (see `storage.dataDbPath` in [§5.2](#52-field-reference)).
- **Retention:** each publish prunes old snapshots in the same transaction (`pruneOldSnapshots` keeps the newest 2 published snapshots and deletes orphan `symbol_fts` rows), then runs a passive WAL checkpoint. Snapshot IDs are a streaming SHA-256 over the canonical snapshot bytes, so they stay identical to the canonical form.
- **Without `--auto-data-dir`:** unless `CAUSORYN_CONFIG` declares the paths, the graph lives in an in-process `InMemoryGraphRepository` (lost on exit), exports return `EXPORT_NOT_ALLOWED`, and wiki tools are unavailable (`PATH_DENIED` / `INDEX_NOT_READY`).

---

## 5. Full `CAUSORYN_CONFIG` Schema

`CAUSORYN_CONFIG` is a JSON string parsed at startup and validated against `causorynServerConfigSchema` (`packages/mcp-server/src/config.ts`, which extends `workspacePolicyConfigSchema` from `packages/workspace/src/policy-config.ts`).

> **Strict schema:** both levels are `z.strictObject`, so unknown keys fail startup with `CausorynConfigError` (exit `2`). Use the exact key names: `extensionFilterMode` (not `extensionMode`), `index.maxFiles` (not a top-level `maxFiles`), `output.allowedOutputDirs` (not `outputAllowRoots`).

**Merging with CLI flags:** in CLI mode the JSON supplies the base values; `--root` replaces `allowRoots`; `--auto-data-dir` fills `workspaceId`, `storage.dataDbPath`, `wiki.dataDbPath` and `output.allowedOutputDirs` only where the JSON leaves them unset; discovered ignore patterns are appended to `extraIgnore` and marked in `gitignorePatterns`, and `gitignoreIgnoreCase` is set when the repository's `core.ignorecase` is `true`. A non-empty `allowRoots` in the JSON counts as an explicit root, so `--allow-cwd` and `roots/list` binding are then skipped.

### 5.1 Complete example

```json
{
  "workspaceId": "orders-service",
  "allowRoots": ["/work/orders-service"],
  "ignore": [
    "**/.git/**",
    "**/node_modules/**",
    "**/bin/**",
    "**/obj/**",
    "**/dist/**",
    "**/.env*",
    "**/*.pem"
  ],
  "extraIgnore": ["**/coverage/**", "**/generated/**"],
  "extensionFilterMode": "blacklist",
  "allowedExtensions": [],
  "maxFileBytes": 2000000,
  "index": {
    "maxFiles": 50000
  },
  "results": {
    "maxNodes": 250,
    "maxSymbols": 100,
    "maxDepth": 3,
    "maxPaths": 50
  },
  "autoIndex": true,
  "output": {
    "allowedOutputDirs": ["/Users/you/.causoryn/workspaces/orders-service-a1b2c3d4e5f6/exports"]
  },
  "storage": {
    "dataDbPath": "/Users/you/.causoryn/workspaces/orders-service-a1b2c3d4e5f6/graph.sqlite"
  },
  "wiki": {
    "dataDbPath": "/Users/you/.causoryn/workspaces/orders-service-a1b2c3d4e5f6/graph.sqlite"
  },
  "toolProfile": "core"
}
```

### 5.2 Field reference

| Field | Type | Default | Validation & runtime behavior |
|---|---|---|---|
| `workspaceId` | `string` (min 1) | `"default"` (the `<slug>` under `--auto-data-dir`) | Opaque ID of the single authorized workspace; tool calls with a different `workspaceId` return `WORKSPACE_NOT_AUTHORIZED`. |
| `allowRoots` | `string[]` | `[]` | Absolute directory paths without NUL bytes (UNC/device paths are rejected in CLI mode). Empty = default deny (`WORKSPACE_NOT_AUTHORIZED`). `allowRoots[0]` is the indexed root. |
| `ignore` | `string[]` | 38 patterns (`DEFAULT_IGNORE_PATTERNS`) | `**/.git/**`, `**/node_modules/**`, `**/bin/**`, `**/obj/**`, `**/dist/**`, `**/.env*`, `**/*.pem`, plus build, virtual-env and cache folders (`.next`, `.venv`, `__pycache__`, `target`, `coverage`, `vendor`, `Pods`, `.gradle`, `.vite`, ...) and `**/*.min.js` / `**/*.min.mjs`. Setting it replaces the defaults and disables the smart `bin/` refinement. Entries other than the built-in defaults also match other letter cases and look-alike spellings on every platform ([§3.5](#35-ignore-discovery--smart-bin-handling)). |
| `extraIgnore` | `string[]` | `[]` | Added after `ignore` without replacing it; CLI-mode ignore discovery appends the patterns it reads from `.gitignore` files and `.git/info/exclude` here and marks them in `gitignorePatterns`. Entries not marked there also match other letter cases and look-alike spellings on every platform. |
| `gitignorePatterns` | `string[]` | `[]` | The `extraIgnore` entries that came from the workspace's own `.gitignore` files and `.git/info/exclude`; filled by ignore discovery. They follow `gitignoreIgnoreCase` instead of being folded like configuration patterns. It only marks entries: a pattern listed here but not in `extraIgnore` is not matched, and an entry that is also in `ignore` stays a configuration pattern. |
| `gitignoreIgnoreCase` | `boolean` | `false` | The repository's own `core.ignorecase`, read by ignore discovery from `<root>/.git/config` (and `config.worktree`). `true` folds the `gitignorePatterns` entries too (letter case and look-alike spellings); `false` keeps the platform's case rule for them. A repository where it is `true` gets a new index configuration hash. |
| `binaryExtensions` | `string[]` | 68 extensions (`DEFAULT_BINARY_EXTENSIONS`) | Lowercased denylist used in `blacklist` mode (images, archives, executables and libraries, `.pyc`, `.wasm`, `.sqlite`, `.db`, office files, `.map`, `.whl`, `.parquet`, `.onnx`, `.pt`, `.safetensors`, `.gguf`, ...). Each entry must match `^\.(?:[A-Za-z0-9]+\.)*[A-Za-z0-9]+$`. |
| `extensionFilterMode` | `"blacklist" \| "whitelist"` | `"blacklist"` | `blacklist` skips `binaryExtensions`; `whitelist` admits only `allowedExtensions`. |
| `allowedExtensions` | `string[]` | `[]` | Allowed extensions in `whitelist` mode (same format rule). |
| `maxFileBytes` | positive integer | `2000000` | Per-file size limit. Larger files are skipped by the indexer and rejected by the file policy (`workspace/limit-exceeded`); it also bounds policy/baseline file reads. |
| `index.maxFiles` | positive integer | `50000` | Maximum inventory size; exceeding it fails the index job with `LIMIT_EXCEEDED`. |
| `results.maxNodes` | positive integer | `250` | Page ceiling for `causoryn_map_system` (`maxNodes` above it → `LIMIT_EXCEEDED`) and the node cap for symbol context. |
| `results.maxSymbols` | positive integer | `100` | Ceiling and default for `causoryn_find_symbols` `limit`. |
| `results.maxDepth` | positive integer | `3` | Ceiling for symbol-context `depth` (above → `LIMIT_EXCEEDED`); execution traces are clamped to it. |
| `results.maxPaths` | positive integer | `50` | Ceiling to which execution-trace `maxPaths` is clamped. |
| `autoIndex` | `boolean` | `true` | Index (or reuse the stored snapshot) at startup when a root is set; deferred in CLI mode, synchronous in bare mode. `false` = tools return `INDEX_NOT_READY` until a refresh is requested. |
| `output.allowedOutputDirs` | `string[]` | `[]` | Existing directories (and their descendants) that `causoryn_export_documentation` may write to. They are resolved at startup; an unresolvable entry stops the server. Independent of `allowRoots`. Empty = `EXPORT_NOT_ALLOWED`. See [Prompting & Portals](prompting-and-architecture-portals.md). |
| `storage.dataDbPath` | optional `string` | unset (`InMemoryGraphRepository`) | SQLite file for the graph, `file_facts`, `build_leases` and `symbol_fts`. Must be absolute, without NUL bytes, with an existing parent directory, with a non-empty `allowRoots`, and strictly outside every root both lexically and after `realpath`; otherwise startup fails. Enables the shared-database lease coordination. The database records the canonical root of `allowRoots[0]` for `workspaceId`; if it already holds that `workspaceId` for a different root, startup stops with `CausorynConfigError` (`storage.dataDbPath holds workspace "<id>" recorded for a different root than allowRoots[0]; refusing to open it …`) and the file is left unchanged. A matching (unmarked) record that a 0.3.2 server wrote with another spelling of the same root (trailing separator, letter case, a link) is resolved once, rewritten to the canonical root on the first open and marked, so such a database must be writable (otherwise startup stops with `storage.dataDbPath workspace record could not be written: …`). Use a separate `storage.dataDbPath` for each root, or a different `workspaceId`. The file and its `-wal`, `-shm` and `-journal` side files must not be symbolic links or have a second hard link (`… has <n> hard links …`; when the other name is a leftover legacy-migration temp file `.<name>.migrating-…`, the message names it), and on POSIX the existing files and the parent directory must be owned by the server's uid and not writable by group or others (`storage.dataDbPath target/side file must not be a symbolic link …`, `… parent directory is owned by uid …`). On Windows the parent directory and the existing files must pass the no-write rule of the Windows ACL check ([§4](#4-out-of-tree-data-directory-layout)) before the file is opened, in the same PowerShell run as `wiki.dataDbPath`; what an `--auto-data-dir` start has already verified is not read again. The history cache lives in `history/` next to this file; on Windows it is used only when that directory lies inside the user's profile or `%LOCALAPPDATA%` with no link or junction below them, otherwise every commit is analyzed fresh. |
| `wiki.dataDbPath` | optional `string` | unset (`causoryn_wiki_build` → `PATH_DENIED`, wiki reads → `INDEX_NOT_READY`) | SQLite file for the Living Wiki store (`wiki_fts`). Same checks as `storage.dataDbPath`, including the root binding (the refusal then names `wiki.dataDbPath`); may be the same file. |
| `toolProfile` | optional `string` | unset | Tool profile used when neither `--tool-profile` nor `CAUSORYN_TOOL_PROFILE` is given (`core`, `full`, `wiki`, `history`, or a comma list). Validated by the same parser as the flag and the environment variable; an invalid value stops startup. Applies to `causoryn mcp`, the bare `stdio.ts` entry, and programmatic embedding. |

> **Programmatic sidecar options (`IndexServiceOptions`):** library callers that create `IndexService` directly can pass `csharp` (`dotnetCommand`, `requestTimeoutMs`, `workerDllPath`), `python` (`pythonCommand`, `requestTimeoutMs`, `workerScriptPath`), `go` (`goBinaryPath`, `goWorkerBinaryPath`, `workerDir`, `requestTimeoutMs`) and `rust` (`workerDir`, `cargoHomeDir`, `requestTimeoutMs`, `cargoBuildTimeoutMs`). In MCP server deployments, sidecar locations come from the environment variables below.

---

## 6. Environment Variables

| Variable | Read by | Purpose & default |
|---|---|---|
| `CAUSORYN_CONFIG` | `mcp-server` (`cli-stdio.ts`, `stdio.ts`) | JSON server configuration ([§5](#5-full-causoryn_config-schema)). Invalid JSON exits `2`. |
| `CAUSORYN_TOOL_PROFILE` | `mcp-server` (`runtime-cli.ts`) | `core`, `wiki`, `history`, `full` or a comma list; used when `--tool-profile` is absent and takes precedence over `CAUSORYN_CONFIG.toolProfile` (default `core`). Invalid values fail startup. |
| `CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE` | `mcp-server` (`runtime-cli.ts`) | `omit` (default) or `full`; used when `--output-schema` is absent. Invalid values fail startup. |
| `CAUSORYN_INDEX_WAIT_MS` | `mcp-server` (`runtime-cli.ts`) | Wait window for the first index in milliseconds (default `15000`; `0` returns the indexing status immediately; negative or non-numeric values fall back to the default). |
| `CAUSORYN_MAX_CONCURRENT_CALLS` | `mcp-server` (`runtime/call-limit-settings.ts`) | Tool calls running at the same time (1–64, default `8`); the `--max-concurrent-calls` flag overrides it. An invalid value exits `2` ([§3.6](#36-call-limiter-and-cancellation)). |
| `CAUSORYN_MAX_QUEUED_CALLS` | `mcp-server` (`runtime/call-limit-settings.ts`) | Calls that may wait for a slot (0–1024, default `64`); `--max-queued-calls`. When the queue is full a call gets `LIMIT_EXCEEDED` (`retryable: true`). |
| `CAUSORYN_QUEUE_WAIT_MS` | `mcp-server` (`runtime/call-limit-settings.ts`) | Longest wait of a call for a slot, in ms (1–600000, default `30000`); `--queue-wait-ms`. |
| `CAUSORYN_CALL_BUDGET_MS` | `mcp-server` (`runtime/call-limit-settings.ts`) | Wall-clock budget of a started call, in ms, queue wait excluded (1–3600000, default `120000`); `--call-budget-ms`. A call over budget is stopped and returns `LIMIT_EXCEEDED`. |
| `CAUSORYN_WATCH` | `mcp-server` (`runtime/live-watch-settings.ts`) | `1`/`true`/`yes`/`on` turn the opt-in live file watcher on, `0`/`false`/`no`/`off` turn it off (default off); `--watch` / `--no-watch` override it. Any other value exits `2` ([§3.7](#37-opt-in-live-file-watcher---watch)). |
| `CAUSORYN_HISTORY_MAX_ANALYSES` | `mcp-server` (`history-commit-analysis.ts`) | How many commits one `causoryn_compare_architecture` / `causoryn_architecture_timeline` call may analyze fresh from their git objects (positive integer; defaults: compare `2`, timeline `4`; an invalid value is logged and ignored). Cached commits do not count; points over the budget report `analysis-budget-exceeded` and are analyzed on a later call. |
| `CAUSORYN_HISTORY_MAX_COMMIT_BYTES` | `mcp-server` (`history-commit-analysis.ts`) | Source text (UTF-8 bytes) one fresh commit analysis may read (default `33554432` = 32 MiB). It also sets the heap limit of the worker thread the analysis runs in: 256 MiB plus 24 MiB per started MiB of this budget (1024 MiB by default), at most half of the machine's memory and 8192 MiB, never below 256 MiB; a worker above it reports `analysis-memory-exceeded`. Like every `CAUSORYN_HISTORY_*` setting it takes a positive integer (`CAUSORYN_HISTORY_BUSY_WAIT_MS` also `0`); an invalid value is logged and ignored. Above it the point reports `commit-byte-budget-exceeded`. |
| `CAUSORYN_HISTORY_MAX_REQUEST_BYTES` | `mcp-server` (`history-commit-analysis.ts`) | Source text all fresh analyses of one history tool call may read together (default `67108864` = 64 MiB); above it: `request-byte-budget-exceeded`. |
| `CAUSORYN_HISTORY_MAX_ANALYSIS_MS` | `mcp-server` (`history-commit-analysis.ts`) | Wall-clock limit of one fresh commit analysis in milliseconds (default `120000`); checked between tree entries and blob reads and at every progress message of the analysis worker, enforced by a timer that terminates the worker, and passed to each git process as its timeout. Above it: `analysis-deadline-exceeded`. |
| `CAUSORYN_HISTORY_MAX_REQUEST_MS` | `mcp-server` (`history-commit-analysis.ts`) | Wall-clock limit of all fresh analyses of one call, waiting for a slot included (default `300000`); above it: `request-deadline-exceeded`. |
| `CAUSORYN_HISTORY_MAX_CONCURRENT` | `mcp-server` (`history-commit-analysis.ts`) | Fresh commit analyses that may run at the same time in one server process (default `1`). |
| `CAUSORYN_HISTORY_BUSY_WAIT_MS` | `mcp-server` (`history-commit-analysis.ts`) | How long a call waits (FIFO) for a free analysis slot (default `30000`; `0` does not wait; at most 16 calls wait at once). A call that gets no slot reports `analysis-busy`. |
| `CAUSORYN_HISTORY_CACHE_MAX_ENTRIES` | `mcp-server` (`history-commit-analysis.ts`) | Entries kept in the history cache directory (default `256`); after each store the oldest entries beyond it are evicted. |
| `CAUSORYN_HISTORY_CACHE_MAX_BYTES` | `mcp-server` (`history-commit-analysis.ts`) | Total bytes of the history cache entries (default `1073741824` = 1 GiB); oldest entries are evicted first. |
| `CAUSORYN_PEER_WAIT_TIMEOUT_MS` | `indexing` (`index-service.ts`) | How long an index run waits for a live peer that holds the build lease (default `900000` = 15 min; `0` disables waiting). On timeout the job ends `failed` with outcome `peer_busy` and the existing snapshot stays served. |
| `CAUSORYN_PEER_POLL_INTERVAL_MS` | `indexing` (`index-service.ts`) | Initial poll interval while waiting for a peer (default `100`; grows with exponential backoff). |
| `CAUSORYN_LEASE_STALE_CEILING_MS` | `indexing` (`index-service.ts`) | Hard staleness ceiling for lease heartbeats (default `600000` = 10 min); an older heartbeat counts as dead even when its PID is alive. |
| `CAUSORYN_EXPECTED_VERSION` | `plugin-mcp-launcher.mjs` | Exact package version the launcher must find (exit `2` on mismatch). |
| `CAUSORYN_ASSET_ROOT` | `sidecar-ipc`, `causoryn.mjs`, `plugin-mcp-launcher.mjs` | Root used to find `native/` sidecar assets; set to the package root by the launchers when unset. `plugin-mcp-launcher.mjs` accepts an inherited value only for the same `causoryn` version's package directory (section 2.2). |
| `CAUSORYN_TS_LIB_DIR` | `adapters/typescript` | Location of the bundled TypeScript `lib.*.d.ts` files (`lib.es2022.full.d.ts`). |
| `CLAUDE_CONFIG_DIR` | `causoryn` (`setup`, `doctor`) | Moves Claude Code config and skills to `$CLAUDE_CONFIG_DIR/.claude.json` and `$CLAUDE_CONFIG_DIR/skills/`. |
| `CODEX_HOME` | `causoryn` (`setup`, `doctor`) | Codex config directory (`$CODEX_HOME/config.toml`, default `~/.codex`). |
| `ZCODE_PLUGIN_DATA` | `mcp-server` (`runtime-cli.ts`) | Fallback base data directory for `--auto-data-dir`, used only when `~/.causoryn` cannot be created or written and `--data-dir` is absent; validated whenever it is set and never accepted as a project root. |
| `CLAUDE_PLUGIN_ROOT` / `ZCODE_PLUGIN_ROOT` | host plugin loaders, `runtime-cli.ts` | Used by plugin manifests to locate the launcher; these directories are never accepted as project roots. |
| `DOTNET_ROOT` | `adapters/csharp-roslyn`, `native/roslyn-worker`, `indexing` | Primary root for the .NET runtime and the `Microsoft.NETCore.App.Ref` / `Microsoft.AspNetCore.App.Ref` reference packs. |
| `CAUSORYN_ROSLYN_WORKER_DLL` | `adapters/csharp-roslyn`, `indexing` | Path to a compiled `Causoryn.RoslynWorker.dll`. |
| `CAUSORYN_PYTHON_WORKER_SCRIPT` | `adapters/python`, `indexing` | Path to `native/python-worker/worker.py`. |
| `CAUSORYN_GO_WORKER_BIN` | `adapters/go`, `indexing` | Path to a prebuilt Go worker binary (skips `go run ./cmd/worker`). |
| `CAUSORYN_GO_WORKER_DIR` | `adapters/go`, `indexing` | Location of the `native/go-worker` module. At runtime the Go command is `go` from `PATH` (or `go.goBinaryPath` programmatically); `CAUSORYN_GO_BINARY` is only a helper for the Go adapter test suite. |
| `CAUSORYN_RUST_WORKER_DIR` | `adapters/rust`, `indexing` | Directory that holds a compiled `causoryn-rust-worker` binary. An explicitly configured directory is never built in place; if the binary is missing there, the Rust analyzer falls back to L0/L1. |
| `CAUSORYN_RUST_TARGET_DIR` | `adapters/rust` | Build cache for the on-demand `cargo build --locked` (default `~/.causoryn/cache/rust-worker-target`). The worker crate is copied into a staging directory there and built with `--target-dir` inside it; the built binary is pinned by `causoryn-rust-worker.sha256.json`. A cache directory inside the analyzed workspace is refused. The cache must be private to the current user; on Windows, where Node cannot inspect ACLs, it must resolve inside the user profile (for example below `%USERPROFILE%`), otherwise it is refused before anything is created, executed or built in it and Rust files fall back to L0/L1 with a `Rust analyzer unavailable: …` warning. |
| `CAUSORYN_CARGO_HOME` | `adapters/rust` | Directory prepended to the child `PATH` to find `cargo` (default `~/.cargo/bin`, validated as a safe command path). |

Every child process the MCP server starts (sidecars, `git`, `cargo`; on Windows `taskkill` from `System32`) is started from an absolute executable path resolved from `PATH` entries outside the analyzed workspace, with `shell: false` and a trusted working directory, and gets a reduced, hardened environment (for example `GOTOOLCHAIN=local`, `GOWORK=off`, `GOPROXY=off` for Go, `python -I -B -X utf8` for Python, an empty `DOTNET_STARTUP_HOOKS` for Roslyn, an empty `CARGO_BUILD_RUSTC_WRAPPER` for Cargo). The Python adapter (and `causoryn doctor`) tries `python3` and then `python` on POSIX and uses `python` on Windows; an explicitly configured `pythonCommand` is used as is. Details: [Security Pass](security-pass.md).

---

## 7. Output Channels & Logging Policy

- **`causoryn mcp`:** `stdout` carries only MCP JSON-RPC frames. Every log line, warning and startup diagnostic goes to `stderr` with a `[causoryn]` prefix. The Node guard and the launchers keep the same rule.
- **`setup` / `doctor`:** human-readable text (or JSON with `--json`) goes to `stdout`; confirmation prompts and errors go to `stderr`.
- **Tool responses:** each result carries the envelope as `structuredContent` and as JSON text. `--output-schema omit|full` only controls whether `tools/list` advertises the JSON `outputSchema`; the envelope is validated against the Zod schema in both modes.
- **Files:** exports are written only inside `output.allowedOutputDirs`, through a temp file with a random name that the export creates itself (`flag: "wx"`; mode `0666` narrowed by the umask) and `rename`; a pre-existing `<target>.tmp` is never touched. The graph and wiki stores are written only to their declared SQLite files outside the workspace, and the history tools' cache only to `history/` next to `storage.dataDbPath`.

---

## 8. Examples

The `npx` examples run from a directory outside the analyzed project with npm's prefix pinned to a directory you own (`--prefix`), so the project's `.npmrc`, `node_modules` and `node_modules/.bin` take no part in resolving the server, and they name the project with `--root` or `CAUSORYN_CONFIG`. For daily use, `causoryn setup` registers the absolute runtime path instead.

**Typical host entry written by `setup` (Claude Code, `~/.claude.json`):**

```json
{
  "mcpServers": {
    "causoryn": {
      "type": "stdio",
      "command": "/usr/local/bin/node",
      "args": ["/Users/you/.causoryn/runtime/scripts/causoryn.mjs", "mcp", "--allow-cwd", "--auto-data-dir", "--client", "claude-code"]
    }
  }
}
```

**Explicit root with the wiki and history tools:**

```bash
npx -y --ignore-scripts --prefix ~/.npx-causoryn causoryn@0.5.3 mcp --root /work/orders-service --auto-data-dir --client ci --tool-profile wiki,history
```

**Full legacy catalog with published output schemas, via environment variables:**

```bash
CAUSORYN_TOOL_PROFILE=full CAUSORYN_MCP_OUTPUT_SCHEMA_PROFILE=full npx -y --ignore-scripts --prefix ~/.npx-causoryn causoryn@0.5.3 mcp --root /work/orders-service --auto-data-dir
```

**Root from `CAUSORYN_CONFIG` with an in-memory graph (no data directory, no exports, no wiki):**

```bash
CAUSORYN_CONFIG='{"allowRoots":["/work/orders-service"]}' npx -y --ignore-scripts --prefix ~/.npx-causoryn causoryn@0.5.3 mcp
```

**Root from `CAUSORYN_CONFIG` with persistence, exports and the wiki:**

```bash
CAUSORYN_CONFIG='{"allowRoots":["/work/orders-service"],"results":{"maxDepth":6}}' npx -y --ignore-scripts --prefix ~/.npx-causoryn causoryn@0.5.3 mcp --auto-data-dir --tool-profile wiki
```

**Preview and remove:**

```bash
npx causoryn@latest setup --client codex --dry-run
npx causoryn@latest setup --uninstall --all --yes
npx causoryn@latest doctor --client claude-code --json
```

---

## Related Documentation

- [5-Minute Quickstart Tutorial](tutorial-5-minutes.md) · [Documentation Hub](README.md)
- [Architecture Overview](architecture.md) · [Prompting & Architecture Portals Guide](prompting-and-architecture-portals.md)
- [Language Analyzers](language-analyzers.md) · [MCP Tool Contracts](tool-contracts.md)
- [Host Setup Guides: Antigravity](hosts/antigravity.md) · [Claude Code](hosts/claude-code.md) · [Codex](hosts/codex.md) · [ZCode (GLM)](hosts/zcode.md)
- [Security Pass](security-pass.md) · [Compatibility Matrix](compatibility-matrix.md)
