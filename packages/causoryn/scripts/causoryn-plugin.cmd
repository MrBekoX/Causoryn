@echo off
rem Causoryn plugin launcher for Windows hosts that run a command relative to the
rem plugin root (Codex resolves "./scripts/causoryn-plugin" with "cwd": "." to this
rem file through PATHEXT and runs it with cmd.exe /d /c).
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
setlocal
cd /d "%~dp0.." || exit /b 2
node "scripts\plugin-mcp-launcher.mjs" %*
exit /b %errorlevel%
