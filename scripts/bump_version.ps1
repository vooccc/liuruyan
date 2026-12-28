<#
.SYNOPSIS
    默认只读版本。升版请在独立发行仓显式指定 -Mode patch/minor/major，或直接指定 -Version X.Y.Z（必须大于当前版本）。
#>
param(
    [ValidateSet("print", "patch", "minor", "major", "none")]
    [string]$Mode = "print",
    [string]$Version = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$TauriConfPath = Join-Path $ProjectRoot 'frontend\src-tauri\tauri.conf.json'
$oldVer = (Get-Content -LiteralPath $TauriConfPath -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($oldVer -notmatch '^(\d+)\.(\d+)\.(\d+)$') { throw "无效版本号: $oldVer" }
$major, $minor, $patch = [int]$Matches[1], [int]$Matches[2], [int]$Matches[3]
$cleanVersion = $Version.Trim().TrimStart('v', 'V')
if (-not $cleanVersion -and ($Mode -in @('print', 'none'))) {
    Write-Host "当前版本: $oldVer"
    exit 0
}

if (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'export_opensource.py')) {
    throw '开发仓禁止原地升版，避免重启正在使用的 Tauri Dev。请在独立发行仓运行此脚本。'
}
if ($cleanVersion) {
    if ($cleanVersion -notmatch '^(\d+)\.(\d+)\.(\d+)$') { throw "无效目标版本号: $Version" }
    $tMajor, $tMinor, $tPatch = [int]$Matches[1], [int]$Matches[2], [int]$Matches[3]
    $isGreater = ($tMajor -gt $major) -or ($tMajor -eq $major -and $tMinor -gt $minor) -or ($tMajor -eq $major -and $tMinor -eq $minor -and $tPatch -gt $patch)
    if (-not $isGreater) { throw "目标版本 $cleanVersion 必须大于当前版本 $oldVer" }
    $newVer = "$tMajor.$tMinor.$tPatch"
} else {
    switch ($Mode) {
        'patch' { $patch++ }
        'minor' { $minor++; $patch = 0 }
        'major' { $major++; $minor = 0; $patch = 0 }
    }
    $newVer = "$major.$minor.$patch"
}
$jsonRoot = '(\A\s*\{[^{}]*?"version"\s*:\s*")'
$fields = [ordered]@{
    'frontend\src-tauri\tauri.conf.json' = $jsonRoot
    'frontend\package.json' = $jsonRoot
    'frontend\package-lock.json' = @(
        $jsonRoot,
        '("packages"\s*:\s*\{\s*""\s*:\s*\{[^{}]*?"version"\s*:\s*")'
    )
    'frontend\src-tauri\Cargo.toml' = '(?m)(^\[package\]\s*\r?\n(?:[^\[\r\n]*\r?\n)*?version\s*=\s*")'
    'frontend\src-tauri\Cargo.lock' = '(?m)(^name = "liuruyan-agent"\r?\nversion = ")'
}
$updates = [ordered]@{}
foreach ($relative in $fields.Keys) {
    $path = Join-Path $ProjectRoot $relative
    $entry = Get-Item -LiteralPath $path -Force
    while ($entry -and $entry.FullName -ne $ProjectRoot) {
        if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "拒绝通过链接升版: $path" }
        if ($entry.PSIsContainer) { $entry = $entry.Parent } else { $entry = $entry.Directory }
    }
    $text = [IO.File]::ReadAllText($path)
    foreach ($prefix in $fields[$relative]) {
        $pattern = $prefix + [regex]::Escape($oldVer) + '(?=")'
        if ([regex]::Matches($text, $pattern).Count -ne 1) { throw "无法唯一定位应用版本 $oldVer : $path" }
        $text = [regex]::Replace($text, $pattern, ('${1}' + $newVer))
    }
    $updates[$path] = $text
}
foreach ($path in $updates.Keys) {
    [IO.File]::WriteAllText($path, $updates[$path])
}
Write-Host "发行仓版本递增: $oldVer -> $newVer"
