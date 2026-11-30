@echo off
set "PATH=C:\Users\ZFK\.workbuddy\binaries\node\versions\22.22.2-6;%PATH%"
cd /d "C:\Users\ZFK\WorkBuddy\2026-11-26-17-28-55\dsh-mini-agent"
npx tsx src/cli.ts %*
