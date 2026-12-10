@echo off
rem Geass.cmd - interactive CLI entry for the Geass agent.
rem
rem Keep this file ASCII-only: cmd.exe parses batch files with the OEM codepage,
rem so non-ASCII comments get mangled and may be executed as commands.
rem
rem Node lookup order: DSH_NODE -> node.exe on PATH -> workbuddy node versions
rem (newest first) -> Program Files\nodejs.
setlocal
set "ROOT=%~dp0"
set "NODE_EXE=%DSH_NODE%"
if defined NODE_EXE if exist "%NODE_EXE%" goto run
set "NODE_EXE="
for %%N in (node.exe) do if not defined NODE_EXE set "NODE_EXE=%%~$PATH:N"
if defined NODE_EXE goto run
for /f "delims=" %%D in ('dir /b /ad /o-n "%USERPROFILE%\.workbuddy\binaries\node\versions" 2^>nul') do if not defined NODE_EXE if exist "%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe" set "NODE_EXE=%USERPROFILE%\.workbuddy\binaries\node\versions\%%D\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE goto nonode

:run
"%NODE_EXE%" "%ROOT%node_modules\tsx\dist\cli.mjs" "%ROOT%src\cli.ts" %*
exit /b %ERRORLEVEL%

:nonode
echo [Geass] node.exe not found. Set DSH_NODE or add node to PATH. 1>&2
exit /b 127