# smoke.ps1 —— 用真实模型 + 真实联网，跑一道题，看协议与检索链路是否真的能用。
# 不登录平台、不花平台额度：用的是项目 .env 里的 key，答案只打印到终端。
param(
    [string]$Question = "请查询 DeepSeek 官网（deepseek.com）新闻/公告页最近一条公告的标题和发布日期，并给出链接。",
    [int]$TimeoutSeconds = 200
)

$project = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $project ".env"
$settings = @{}
foreach ($line in Get-Content $envFile) {
    if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
    $k, $v = $line.Split('=', 2)
    $settings[$k.Trim()] = $v.Trim()
}
$base = $settings['DEEPSEEK_BASE_URL']
$key = $settings['DEEPSEEK_API_KEY']
if (-not $base -or -not $key) { throw ".env 里缺少 DEEPSEEK_BASE_URL / DEEPSEEK_API_KEY" }

$work = Join-Path $env:TEMP ("dsh-smoke-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $work | Out-Null
$errFile = Join-Path $work "stderr.log"

Push-Location $work
$sw = [Diagnostics.Stopwatch]::StartNew()
$stdout = & (Join-Path $project "dsh.exe") --baseurl $base --key $key prompt $Question 2>$errFile
$code = $LASTEXITCODE
$sw.Stop()
Pop-Location

Write-Host ("=== 退出码 {0} / 用时 {1:N1}s ===" -f $code, $sw.Elapsed.TotalSeconds)
Write-Host "`n--- stdout ---"
$stdout
Write-Host "`n--- 工作目录产物 ---"
Get-ChildItem $work -File | Select-Object Name, Length
Write-Host "`n--- stderr（尾部） ---"
Get-Content $errFile -Tail 40
Write-Host "`n--- trace 前 3 行 ---"
Get-Content (Join-Path $work "bench_trace.jsonl") -TotalCount 3 | ForEach-Object { $_.Substring(0, [Math]::Min(220, $_.Length)) }
Write-Host "`n工作目录：$work"