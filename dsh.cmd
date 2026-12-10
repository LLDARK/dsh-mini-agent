@echo off
rem dsh.cmd —— 跑分入口的批处理启动器（dsh.exe 的退路）。
rem
rem 优先使用 dsh.exe：原生进程能逐字节保留提示词里的换行与特殊字符。
rem 只有在 dsh.exe 缺失时才走这里，参数经 %* 转发，cmd 会改写 % & | 等字符。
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
if exist "%ROOT%dist\bench.mjs" goto bundle
"%NODE_EXE%" "%ROOT%node_modules\tsx\dist\cli.mjs" "%ROOT%src\bench.ts" %*
exit /b %ERRORLEVEL%

:bundle
"%NODE_EXE%" "%ROOT%dist\bench.mjs" %*
exit /b %ERRORLEVEL%

:nonode
echo [dsh] 找不到 node.exe：请设置 DSH_NODE 或把 node 放进 PATH 1>&2
exit /b 127