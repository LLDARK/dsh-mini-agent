# build-launcher.ps1 —— 编译 dsh.exe（跑分入口的原生启动器）。
#
# 用系统自带的 .NET Framework 编译器，不装任何 SDK：
#   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe
#
# 产物 dsh.exe 只做参数转发，却能避开批处理的 %* 改写问题——提示词里的换行、
# 引号、& | % 都会原样到达 node。
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$source = Join-Path $root "tools\DshLauncher.cs"
$output = Join-Path $root "dsh.exe"

if (-not (Test-Path $source)) {
    throw "找不到源文件：$source"
}

$candidates = @(
    (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
)
$csc = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) {
    throw "找不到 csc.exe（需要 .NET Framework 4.x）。可以先用 dsh.cmd 代替。"
}

& $csc /nologo /target:exe /optimize+ /platform:anycpu "/out:$output" $source
if ($LASTEXITCODE -ne 0) {
    throw "csc 编译失败，退出码 $LASTEXITCODE"
}

Write-Host "[bench:exe] 已生成 $output"

# 把当前 node 的绝对路径写进 launcher-node.txt：跑分环境不一定有 PATH，
# 启动器会优先读这个文件，省掉一整套探测。
$nodeCandidates = @()
if ($env:DSH_NODE) { $nodeCandidates += $env:DSH_NODE }
$nodeCandidates += (Join-Path $root "node.exe")
$nodeCandidates += (Get-Command node.exe -ErrorAction SilentlyContinue | ForEach-Object { $_.Source })
$versions = Join-Path $env:USERPROFILE ".workbuddy\binaries\node\versions"
if (Test-Path $versions) {
    $nodeCandidates += Get-ChildItem $versions -Directory |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName "node.exe" }
}
$nodeCandidates += (Join-Path $env:ProgramFiles "nodejs\node.exe")

$resolvedNode = $nodeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if ($resolvedNode) {
    Set-Content -Path (Join-Path $root "launcher-node.txt") -Value $resolvedNode -Encoding ASCII
    Write-Host "[bench:exe] node 提示路径：$resolvedNode"
} else {
    Write-Warning "[bench:exe] 没找到 node.exe，launcher-node.txt 未生成（运行时再探测）"
}