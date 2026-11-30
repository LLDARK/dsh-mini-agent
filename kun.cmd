@echo off
set "PATH=C:\Users\ZFK\.workbuddy\binaries\node\versions\22.22.2-6;%PATH%"
cd /d "C:\Users\ZFK\dsh-mini-agent"
npx tsx src/cli.ts %*
