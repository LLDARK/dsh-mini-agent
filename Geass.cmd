@echo off
rem Geass.cmd —— 交互式命令行入口（Geass）。
rem
rem node 不在 PATH 时依次尝试：DSH_NODE → PATH → workbuddy 的版本目录 → Program Files。
rem 版本目录会随升级变化（例如 22.22.2-6 → 22.23.4-6），写死路径曾经让这个入口失效。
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
echo [Geass] 找不到 node.exe：请设置 DSH_NODE 或把 node 放进 PATH 1>&2
exit /b 127