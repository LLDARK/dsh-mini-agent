@echo off
rem dsh.cmd - batch fallback launcher for the Harness Bench entry point.
rem
rem Prefer dsh.exe: a native launcher forwards argv byte-for-byte, while %* here
rem may rewrite % & | inside the prompt. Use this file only when dsh.exe is absent.
rem
rem Keep this file ASCII-only: cmd.exe parses batch files with the OEM codepage.
setlocal
set "NODE_USE_ENV_PROXY=1"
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
if exist "%ROOT%dist\bench.mjs" goto bundle
"%NODE_EXE%" "%ROOT%node_modules\tsx\dist\cli.mjs" "%ROOT%src\bench.ts" %*
exit /b %ERRORLEVEL%

:bundle
"%NODE_EXE%" "%ROOT%dist\bench.mjs" %*
exit /b %ERRORLEVEL%

:nonode
echo [dsh] node.exe not found. Set DSH_NODE or add node to PATH. 1>&2
exit /b 127