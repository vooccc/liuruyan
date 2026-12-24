<#
.SYNOPSIS
    读取 / 修改项目版本号（同步更新 Tauri、npm、Cargo 配置及锁文件）。

.PARAMETER Mode
    - print : 只打印当前版本（不改文件）
    - patch : X.Y.Z -> X.Y.(Z+1)  【默认】
    - minor : X.Y.Z -> X.(Y+1).0
    - major : X.Y.Z -> (X+1).0.0
    - none  : 等价于 print
#>

param(
    [ValidateSet("print", "patch", "minor", "major", "none")]
    [string]$Mode = "patch"
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TauriConfPath = Join-Path $ProjectRoot "frontend\src-tauri\tauri.conf.json"
$PackageJsonPath = Join-Path $ProjectRoot "frontend\package.json"
$CargoTomlPath = Join-Path $ProjectRoot "frontend\src-tauri\Cargo.toml"

if (-not (Test-Path $TauriConfPath)) {
    Write-Error "未找到 tauri.conf.json: $TauriConfPath"
    exit 1
}

$content = Get-Content $TauriConfPath -Raw -Encoding UTF8

if ($content -notmatch '"version"\s*:\s*"(\d+)\.(\d+)\.(\d+)"') {
    Write-Error "tauri.conf.json 里没找到符合 semver 的 version 字段"
    exit 1
}

$major = [int]$matches[1]
$minor = [int]$matches[2]
$patch = [int]$matches[3]
$oldVer = "$major.$minor.$patch"

switch ($Mode) {
    "patch" { $patch++ }
    "minor" { $minor++; $patch = 0 }
    "major" { $major++; $minor = 0; $patch = 0 }
    default { }
}

$newVer = "$major.$minor.$patch"

if ($Mode -in @("print", "none")) {
    Write-Host "当前版本: $oldVer"
    exit 0
}

if ($oldVer -eq $newVer) {
    Write-Host "版本未变: $oldVer"
    exit 0
}

$UpstreamDir = Join-Path (Split-Path -Parent $ProjectRoot) "柳如烟"
$syncUpstream = (Test-Path $UpstreamDir) -and (Resolve-Path $UpstreamDir).Path -ne (Resolve-Path $ProjectRoot).Path
$roots = @($ProjectRoot)
if ($syncUpstream) { $roots += $UpstreamDir }

$lockPatterns = @{
    'frontend\package-lock.json' = @(
        '(\A\s*\{[^{}]*?"version"\s*:\s*")\d+\.\d+\.\d+(?=")',
        '("packages"\s*:\s*\{\s*""\s*:\s*\{[^{}]*?"version"\s*:\s*")\d+\.\d+\.\d+(?=")'
    )
    'frontend\src-tauri\Cargo.lock' = '(?m)(^name = "liuruyan-agent"\r?\nversion = ")\d+\.\d+\.\d+(?=")'
}
$lockUpdates = @{}
foreach ($root in $roots) {
    foreach ($relative in $lockPatterns.Keys) {
        $path = Join-Path $root $relative
        if (!(Test-Path -LiteralPath $path)) { continue }
        $text = [IO.File]::ReadAllText($path)
        foreach ($pattern in $lockPatterns[$relative]) {
            if ([regex]::Matches($text, $pattern).Count -ne 1) {
                throw "无法唯一定位锁文件中的应用版本：$path"
            }
            $text = [regex]::Replace($text, $pattern, ('${1}' + $newVer))
        }
        $lockUpdates[$path] = $text
    }
}

# 1. 更新 tauri.conf.json
$newTauriContent = $content -replace '"version"\s*:\s*"\d+\.\d+\.\d+"', "`"version`": `"$newVer`""
[System.IO.File]::WriteAllText($TauriConfPath, $newTauriContent, (New-Object System.Text.UTF8Encoding $false))

# 2. 同步更新 frontend/package.json
if (Test-Path $PackageJsonPath) {
    $pkgContent = Get-Content $PackageJsonPath -Raw -Encoding UTF8
    if ($pkgContent -match '"version"\s*:\s*"\d+\.\d+\.\d+"') {
        $newPkgContent = $pkgContent -replace '"version"\s*:\s*"\d+\.\d+\.\d+"', "`"version`": `"$newVer`""
        [System.IO.File]::WriteAllText($PackageJsonPath, $newPkgContent, (New-Object System.Text.UTF8Encoding $false))
    }
}

# 3. 同步更新 Cargo.toml
if (Test-Path $CargoTomlPath) {
    $cargoContent = Get-Content $CargoTomlPath -Raw -Encoding UTF8
    if ($cargoContent -match '(?m)^version\s*=\s*"\d+\.\d+\.\d+"') {
        $newCargoContent = $cargoContent -replace '(?m)^version\s*=\s*"\d+\.\d+\.\d+"', "version = `"$newVer`""
        [System.IO.File]::WriteAllText($CargoTomlPath, $newCargoContent, (New-Object System.Text.UTF8Encoding $false))
    }
}

# 4. 双向无感联动：若同级存在私有主工程，同步更新主工程版本，防止下次导出覆盖重置
if ($syncUpstream) {
    $UpstreamTauri = Join-Path $UpstreamDir "frontend\src-tauri\tauri.conf.json"
    $UpstreamPkg = Join-Path $UpstreamDir "frontend\package.json"
    $UpstreamCargo = Join-Path $UpstreamDir "frontend\src-tauri\Cargo.toml"

    if (Test-Path $UpstreamTauri) {
        $uContent = Get-Content $UpstreamTauri -Raw -Encoding UTF8
        $uNewContent = $uContent -replace '"version"\s*:\s*"\d+\.\d+\.\d+"', "`"version`": `"$newVer`""
        [System.IO.File]::WriteAllText($UpstreamTauri, $uNewContent, (New-Object System.Text.UTF8Encoding $false))
    }
    if (Test-Path $UpstreamPkg) {
        $uPkg = Get-Content $UpstreamPkg -Raw -Encoding UTF8
        $uNewPkg = $uPkg -replace '"version"\s*:\s*"\d+\.\d+\.\d+"', "`"version`": `"$newVer`""
        [System.IO.File]::WriteAllText($UpstreamPkg, $uNewPkg, (New-Object System.Text.UTF8Encoding $false))
    }
    if (Test-Path $UpstreamCargo) {
        $uCargo = Get-Content $UpstreamCargo -Raw -Encoding UTF8
        $uNewCargo = $uCargo -replace '(?m)^version\s*=\s*"\d+\.\d+\.\d+"', "version = `"$newVer`""
        [System.IO.File]::WriteAllText($UpstreamCargo, $uNewCargo, (New-Object System.Text.UTF8Encoding $false))
    }
    Write-Host "  [link] 已自动同步推进主工程版本: $newVer"
}

foreach ($path in $lockUpdates.Keys) {
    [IO.File]::WriteAllText($path, $lockUpdates[$path])
}
Write-Host "版本递增: $oldVer -> $newVer"
