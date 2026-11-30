@echo off
rem Causoryn plugin launcher for Windows hosts that run a command relative to the
rem plugin root (Codex resolves "./scripts/causoryn-plugin" with "cwd": "." to this
rem file through PATHEXT and runs it with cmd.exe /d /c; Antigravity runs
rem "scripts/causoryn-plugin" joined to the plugin root, which Windows starts as
rem cmd.exe /c "<path>" <args>).
rem
rem It enters the plugin root (the parent of this file's directory) before node is
rem looked up: cmd.exe searches the current directory and then PATH, where an
rem empty, "." or other relative entry resolves against the current directory, so
rem node is never taken from the analyzed repository or from the directory the host
rem was started in. The script is then named relative to the plugin root as well.
rem
rem Hosts pass only the constant manifest arguments, which are forwarded as they
rem are. cmd.exe parses them once more, so a manifest must never pass a value the
rem host substitutes (a path) through this file. Nothing is written to stdout,
rem which carries the MCP protocol.
rem
rem Delayed expansion is turned off first: Antigravity starts this file through
rem CreateProcess (cmd.exe /c without /v:OFF), so the user's registry can turn it
rem on, and a "!" in the install path would then be expanded inside %~dp0.
setlocal EnableExtensions DisableDelayedExpansion
rem A drive-relative PATH entry (C:bin, C:.) is resolved against the current
rem directory of that drive, which a host passes on from the shell it was started
rem in (the hidden =C: variables), and cd /d changes it only for the plugin root's
rem drive. Every drive whose current directory is not its root is reset to the
rem root first (%%~fD is computed from the name; only such a drive is touched).
for %%D in (A:. B:. C:. D:. E:. F:. G:. H:. I:. J:. K:. L:. M:. N:. O:. P:. Q:. R:. S:. T:. U:. V:. W:. X:. Y:. Z:.) do if /i not "%%~fD"=="%%~dD\" cd %%~dD\ 2>nul
cd /d "%~dp0.." || exit /b 2
node "scripts\plugin-mcp-launcher.mjs" %*
exit /b %errorlevel%
