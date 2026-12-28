param(
    [Parameter(Mandatory=$true)]
    [string]$ProjectRoot,

    [ValidateSet('package','package:lite','package:lite:full')]
    [string]$PackageScript = 'package',
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"

$ProjectRoot = $ProjectRoot.Trim().Trim('"')
$ProjectRoot = [System.IO.Path]::GetFullPath($ProjectRoot)
$FrontendDir = Join-Path $ProjectRoot "frontend"
$LogPath = Join-Path $ProjectRoot "package_build.log"
$SidecarExe = Join-Path $ProjectRoot "frontend\src-tauri\backend-dist\liuruyan-backend.exe"
$SidecarDir = Join-Path $ProjectRoot "frontend\src-tauri\backend-dist"
$TargetDir = Join-Path $FrontendDir 'src-tauri\target'
$NsisDir = Join-Path $TargetDir "release\bundle\nsis"

if (Test-Path -LiteralPath (Join-Path $ProjectRoot 'scripts\export_opensource.py')) {
    throw '禁止在开发仓原地打包。请使用独立发行仓。'
}
foreach ($rel in @('.', 'backend','backend\venv','backend\dist','backend\build','frontend','frontend\node_modules','frontend\dist','frontend\src-tauri','frontend\src-tauri\target','frontend\src-tauri\backend-dist','package_build.log','package_build.log.lock')) {
    $item = Get-Item -LiteralPath (Join-Path $ProjectRoot $rel) -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "发现目录联接，拒绝跨仓构建: $rel" }
}
$manifest = Get-Content -LiteralPath (Join-Path $FrontendDir 'src-tauri\tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Write-Host "[check] v$($manifest.version) $ProjectRoot -> $TargetDir"
$required = @('frontend\node_modules\.bin\tauri.cmd','frontend\node_modules\.bin\vite.cmd','frontend\node_modules\.bin\tsc.cmd')
if ($PackageScript -eq 'package:lite') {
    $required += 'frontend\src-tauri\backend-dist\liuruyan-backend.exe'
} else {
    $backendScript = Join-Path $ProjectRoot 'backend\build_backend.ps1'
    $builder = Get-Command -Name $backendScript -CommandType ExternalScript -ErrorAction Stop
    if (-not $builder.Parameters.ContainsKey('CheckOnly')) {
        throw '发行仓后端打包脚本过旧，请先同步隔离版脚本。未启动构建。'
    }
    $required += 'backend\venv\Scripts\python.exe'
}
$missing = @($required | Where-Object { -not (Test-Path -LiteralPath (Join-Path $ProjectRoot $_) -PathType Leaf) })
if ($missing.Count) { throw "发行仓缺少独立依赖: $($missing -join ', ')。请在发行仓准备前端 npm ci 和后端 venv，未启动打包。" }
foreach ($proc in Get-Process -Name liuruyan-agent,liuruyan-backend -ErrorAction SilentlyContinue) {
    if ($proc.Path -and $proc.Path.StartsWith($ProjectRoot.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "当前发行仓程序仍在使用 (PID $($proc.Id))，取消构建。"
    }
}
if ($PackageScript -ne 'package:lite') { & $backendScript -CheckOnly }
if ($CheckOnly) { Write-Host '[check] OK'; exit 0 }
$PackageCommand = "npm run $PackageScript"
$startTime = Get-Date
$env:CARGO_TARGET_DIR = $TargetDir
$env:CARGO_BUILD_JOBS = '2'
$env:RUST_MIN_STACK = '8388608'
$env:NODE_OPTIONS = '--max-old-space-size=4096'
$lock = [IO.FileStream]::new("$LogPath.lock", [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None, 1, [IO.FileOptions]::DeleteOnClose)
try {
    $process = Start-Process -FilePath 'cmd.exe' -ArgumentList '/d','/c',"$PackageCommand > `"$LogPath`" 2>&1" -WorkingDirectory $FrontendDir -WindowStyle Hidden -PassThru

function Format-FileSize([long]$bytes) {
    if ($bytes -le 0) { return "-" }
    if ($bytes -gt 1GB) { return ("{0:N2} GB" -f ($bytes / 1GB)) }
    if ($bytes -gt 1MB) { return ("{0:N2} MB" -f ($bytes / 1MB)) }
    if ($bytes -gt 1KB) { return ("{0:N2} KB" -f ($bytes / 1KB)) }
    return ("$bytes B")
}

function Get-StatusLines {
    $now = Get-Date
    $elapsed = $now - $startTime
    $elapsedStr = "{0:hh\:mm\:ss}" -f $elapsed

    $pyinstallerExe = Test-Path (Join-Path $ProjectRoot "backend\dist\liuruyan-backend\liuruyan-backend.exe")

    $sidecar = Get-Item $SidecarExe -ErrorAction SilentlyContinue
    $sidecarReady = $null -ne $sidecar -and $sidecar.Length -gt 1000000
    $sidecarBytes = if ($sidecarReady -and (Test-Path $SidecarDir)) {
        (Get-ChildItem $SidecarDir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
    } else { 0 }
    $sidecarSize = if ($sidecarBytes -gt 0) { Format-FileSize $sidecarBytes } else { "-" }

    $bundleDir = Join-Path $TargetDir "release\bundle"
    $installer = Get-ChildItem -Path $bundleDir -Recurse -File -Include *.exe -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match 'bundle\\nsis\\' } |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $installerText = if ($installer -and $installer.LastWriteTime -gt $startTime) { $installer.Name } else { "-" }

    $pythonCount = (Get-Process python -ErrorAction SilentlyContinue | Measure-Object).Count
    $rustcCount = (Get-Process rustc -ErrorAction SilentlyContinue | Measure-Object).Count
    $nodeCount = (Get-Process node -ErrorAction SilentlyContinue | Measure-Object).Count

    $stage = "starting"
    if ($installer -and $installer.LastWriteTime -gt $startTime) {
        $stage = "installer generated"
    } elseif ($sidecarReady -and $rustcCount -gt 0) {
        $stage = "tauri rust build"
    } elseif ($sidecarReady -and $nodeCount -gt 0) {
        $stage = "frontend build / tauri prepare"
    } elseif ($pythonCount -gt 0 -and -not $sidecarReady) {
        $stage = "backend packaging (pyinstaller)"
    } elseif ($nodeCount -gt 0) {
        $stage = "npm / node running"
    }

    @(
        "============================================================",
        "  Liuruyan packaging dashboard",
        "============================================================",
        "Project : $ProjectRoot",
        "Command : $PackageCommand",
        "Elapsed : $elapsedStr",
        "Stage   : $stage",
        "",
        "Backend : $(if ($sidecarReady) { 'READY' } elseif ($pyinstallerExe) { 'DIST BUILT' } else { 'BUILDING' })",
        "Sidecar : $(if ($sidecarReady) { 'READY' } else { '-' }) ($sidecarSize)",
        "Package : $installerText",
        "Process : python=$pythonCount rustc=$rustcCount node=$nodeCount",
        "Log     : $LogPath"
    )
}

function Get-LogTailLines {
    $lines = @()
    $lines += "---- latest build log ----"
    if (Test-Path $LogPath) {
        $lines += Get-Content $LogPath -Tail 16 -ErrorAction SilentlyContinue
    } else {
        $lines += "waiting for build log..."
    }
    return $lines
}

function Write-Dashboard {
    $lines = @()
    $lines += ""
    $lines += "[$((Get-Date).ToString('HH:mm:ss'))] package progress snapshot"
    $lines += Get-StatusLines
    $lines += Get-LogTailLines
    $lines | ForEach-Object { Write-Host $_ }
}

while (-not $process.WaitForExit(5000)) {
    Write-Dashboard
}
$exitCode = $process.ExitCode

Write-Dashboard
Write-Host ""

} finally {
    $lock.Dispose()
}
exit $exitCode
