@echo off
rem Causoryn launcher for the repository-root Antigravity plugin on Windows
rem (mcp_config.json: "command": "scripts/causoryn-antigravity"; Antigravity joins it
rem to the plugin root, PATHEXT selects this file and Windows runs it with cmd.exe /c).
rem
rem It enters the plugin root (the parent of this file's directory) before npx is
rem looked up: cmd.exe searches the current directory and then PATH, where an empty,
rem "." or other relative entry resolves against the current directory, so npx (and
rem the node it starts) is never taken from the analyzed repository or from the
rem directory Antigravity was started in.
rem
rem npm's prefix is the plugin's data directory, which Antigravity exports as
rem PLUGIN_DATA, so npm reads no .npmrc, node_modules or node_modules\.bin of a
rem project. The value is read with delayed expansion, which substitutes it after
rem cmd.exe has parsed the line, and refused (exit 2) unless it is a fully qualified
rem local path: a drive letter, a colon and a separator (no relative, drive-relative,
rem UNC or device path), without a double quote (it would end the quoted argument),
rem a line feed (it would end the command line) or a trailing backslash (it would
rem escape the closing quote for node's argument parser). Only then is it put on the
rem npx command line, quoted; it never goes through %*. The manifest arguments (the
rem pinned package and the server's flags) are constant and forwarded as they are;
rem cmd.exe parses them once more. Nothing is written to stdout, which carries the
rem MCP protocol.
setlocal EnableExtensions DisableDelayedExpansion
rem A drive-relative PATH entry (C:bin, C:.) is resolved against the current
rem directory of that drive, which Antigravity passes on from the shell it was
rem started in (the hidden =C: variables), and cd /d changes it only for the
rem plugin root's drive. Every drive whose current directory is not its root is
rem reset to the root first (%%~fD is computed from the name; only such a drive is
rem touched).
for %%D in (A:. B:. C:. D:. E:. F:. G:. H:. I:. J:. K:. L:. M:. N:. O:. P:. Q:. R:. S:. T:. U:. V:. W:. X:. Y:. Z:.) do if /i not "%%~fD"=="%%~dD\" cd %%~dD\ 2>nul
cd /d "%~dp0.." || exit /b 2
set CAUSORYN_LF=^


setlocal EnableDelayedExpansion
rem The leading "-" keeps the variable defined, so the substrings below also expand
rem when PLUGIN_DATA is not set.
set "CAUSORYN_DATA=-!PLUGIN_DATA!"
set "CAUSORYN_OK="
for %%D in (A B C D E F G H I J K L M N O P Q R S T U V W X Y Z) do if /i "!CAUSORYN_DATA:~1,1!"=="%%D" set "CAUSORYN_OK=1"
if not "!CAUSORYN_DATA:~2,2!"==":\" if not "!CAUSORYN_DATA:~2,2!"==":/" set "CAUSORYN_OK="
if "!CAUSORYN_DATA:~-1!"=="\" set "CAUSORYN_OK="
set "CAUSORYN_CHECK=!CAUSORYN_DATA:"=!"
if not "!CAUSORYN_CHECK!"=="!CAUSORYN_DATA!" set "CAUSORYN_OK="
for %%L in ("!CAUSORYN_LF!") do set "CAUSORYN_CHECK=!CAUSORYN_DATA:%%~L=!"
if not "!CAUSORYN_CHECK!"=="!CAUSORYN_DATA!" set "CAUSORYN_OK="
endlocal & set "CAUSORYN_OK=%CAUSORYN_OK%"
if not defined CAUSORYN_OK (
  echo [causoryn-antigravity] refusing to start: PLUGIN_DATA must be a fully qualified local path; Antigravity sets it to the plugin's data directory 1>&2
  exit /b 2
)
rem The value holds no double quote and no line feed, so expanding it now cannot
rem change how a line is parsed. cmd.exe drops a carriage return from an expanded
rem line: a value that would lose one is refused instead of being changed.
set "CAUSORYN_PREFIX=%PLUGIN_DATA%"
setlocal EnableDelayedExpansion
set "CAUSORYN_OK="
if "!CAUSORYN_PREFIX!"=="!PLUGIN_DATA!" set "CAUSORYN_OK=1"
endlocal & set "CAUSORYN_OK=%CAUSORYN_OK%"
if not defined CAUSORYN_OK (
  echo [causoryn-antigravity] refusing to start: PLUGIN_DATA must be a fully qualified local path; Antigravity sets it to the plugin's data directory 1>&2
  exit /b 2
)
rem The launcher's own variables are removed before npx starts. cmd.exe expands
rem the whole line when it reads it, so the npx command still gets the checked
rem prefix.
set "CAUSORYN_LF=" & set "CAUSORYN_OK=" & set "CAUSORYN_PREFIX=" & npx -y --ignore-scripts --prefix "%CAUSORYN_PREFIX%" %*
