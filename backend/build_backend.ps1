# Build backend directory bundle (--onedir) for Tauri packaging using PyInstaller.
# Generates an unpacked backend-dist directory so cold start skips self-extraction.
# Run from any directory — the script re-anchors to its own folder.

param([switch]$CheckOnly)

$ErrorActionPreference = "Stop"
$BackendDir = $PSScriptRoot
$ProjectRoot = [System.IO.Path]::GetFullPath((Join-Path $BackendDir ".."))
$DistBundleDir = Join-Path $ProjectRoot "frontend\src-tauri\backend-dist"
$BinaryTarget = Join-Path $DistBundleDir "liuruyan-backend.exe"
$PreviousBundle = "$DistBundleDir.previous"
$SpecFile = Join-Path $BackendDir "liuruyan-backend.spec"
$DistDir = Join-Path $BackendDir "dist"
$BuildDir = Join-Path $BackendDir "build"
$PythonExe = Join-Path $BackendDir "venv\Scripts\python.exe"
$BuiltDir = Join-Path $DistDir "liuruyan-backend"
$BuiltExe = Join-Path $BuiltDir "liuruyan-backend.exe"

$StartTime = Get-Date
Write-Host "============================================================"
Write-Host "  柳如烟 后端打包 (PyInstaller onedir 极速冷启模式)"
Write-Host "============================================================"
Write-Host "[build-backend] Project Root : $ProjectRoot"
Write-Host "[build-backend] Spec File    : $SpecFile"
Write-Host "[build-backend] Target Dir   : $DistBundleDir"
Write-Host ""

if (Test-Path -LiteralPath (Join-Path $ProjectRoot 'scripts\export_opensource.py')) {
    throw '开发仓不原地构建后端。请从独立发行仓打包。'
}
foreach ($relative in @('backend','backend\venv','backend\build','backend\dist','backend\dist\liuruyan-backend','frontend','frontend\src-tauri','frontend\src-tauri\backend-dist')) {
    $item = Get-Item -LiteralPath (Join-Path $ProjectRoot $relative) -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "构建路径包含目录联接，拒绝写入: $($item.FullName)"
    }
}
if (Test-Path -LiteralPath $PreviousBundle) { throw "上次构建的备份仍在，请先检查: $PreviousBundle" }
foreach ($proc in Get-Process -Name liuruyan-agent,liuruyan-backend -ErrorAction SilentlyContinue) {
    if ($proc.Path -and $proc.Path.StartsWith($ProjectRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "发行仓内程序正在运行 (PID $($proc.Id))。已取消本次打包，不会停止程序。"
    }
}
if (-not (Test-Path -LiteralPath $PythonExe -PathType Leaf)) {
    if ($env:GITHUB_ACTIONS -eq 'true') {
        $PythonExe = (Get-Command python -CommandType Application -ErrorAction Stop).Source
    } else {
        throw "发行仓没有独立 Python 环境 ($PythonExe)，取消构建。"
    }
}
if ($CheckOnly) { return }

# 执行 PyInstaller 打包
Write-Host "[build-backend] 正在执行打包..."
Push-Location $BackendDir
try {
    & $PythonExe -m PyInstaller $SpecFile --distpath $DistDir --workpath $BuildDir --clean -y
    if ($LASTEXITCODE -ne 0) {
        throw "PyInstaller 打包失败，退出码: $LASTEXITCODE"
    }
} finally {
    Pop-Location
}

if (-not (Test-Path $BuiltExe)) {
    throw "未找到预期的打包输出文件: $BuiltExe"
}

# 同步整个 onedir 目录到 Tauri resources 目标路径
Write-Host "[build-backend] 同步目录到 Tauri backend-dist..."
function Move-DirectoryWithRetry([string]$Source, [string]$Destination, [int]$MaxAttempts = 12, [int]$DelayMs = 500) {
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        try {
            [IO.Directory]::Move($Source, $Destination)
            return
        } catch [IO.IOException], [UnauthorizedAccessException] {
            if ($attempt -eq $MaxAttempts) { throw }
            Write-Host "[build-backend] 目录替换暂时被占用，等待 ${DelayMs}ms 后重试 ($attempt/$MaxAttempts)..."
            Start-Sleep -Milliseconds $DelayMs
        }
    }
}

$staging = "$DistBundleDir.new-$([Guid]::NewGuid().ToString('N'))"
try {
    Copy-Item -LiteralPath $BuiltDir -Destination $staging -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $staging 'liuruyan-backend.exe') -PathType Leaf)) {
        throw '后端复制不完整，已取消替换。'
    }
    if (Test-Path -LiteralPath $DistBundleDir) { Move-DirectoryWithRetry $DistBundleDir $PreviousBundle }
    try {
        Move-DirectoryWithRetry $staging $DistBundleDir
    } catch {
        if (Test-Path -LiteralPath $PreviousBundle) { Move-DirectoryWithRetry $PreviousBundle $DistBundleDir }
        throw
    }
    if (Test-Path -LiteralPath $PreviousBundle) { Remove-Item -LiteralPath $PreviousBundle -Recurse -Force }
} finally {
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
}

$Duration = (Get-Date) - $StartTime
$TotalBytes = (Get-ChildItem $DistBundleDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
$SizeMB = [Math]::Round($TotalBytes / 1MB, 2)

Write-Host ""
Write-Host "============================================================"
Write-Host "  [OK] 后端打包成功！"
Write-Host "  产物目录 : $DistBundleDir"
Write-Host "  总体积   : $SizeMB MB"
Write-Host "  打包耗时 : $([int]$Duration.TotalSeconds) 秒"
Write-Host "============================================================"
Write-Host ""
