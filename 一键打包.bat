@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
set "ROOT=%~dp0."
if exist "%~dp0scripts\export_opensource.py" set "ROOT=%~dp0..\liuruyan"
for %%I in ("%ROOT%") do set "ROOT=%%~fI"
set "MODE=package"
set "CHECK="
if /i "%~1"=="--check" set "CHECK=-CheckOnly"
if /i "%~1"=="--lite" set "MODE=package:lite"
if /i "%~1"=="lite" set "MODE=package:lite"
if not "%~1"=="" if not defined CHECK if "%MODE%"=="package" set "MODE="
if not "%~2"=="" set "MODE="
if not defined MODE (
    echo 用法: 一键打包.bat [--check 或 --lite]
    exit /b 2
)
set "UNSAFE="
if exist "%ROOT%\scripts\export_opensource.py" set "UNSAFE=1"
if not exist "%ROOT%\frontend\src-tauri\tauri.conf.json" set "UNSAFE=1"
if not exist "%ROOT%\scripts\package_dashboard.ps1" set "UNSAFE=1"
if defined UNSAFE (
    echo [ERROR] 未找到独立发行仓，已取消构建。
    if "%~1"=="" pause
    exit /b 2
)
echo [release] %MODE%  "%ROOT%"
echo 仅构建发行仓当前版本，不自动导出、升版、提交或推送。
powershell.exe -NoProfile -NonInteractive -File "%~dp0scripts\package_dashboard.ps1" -ProjectRoot "%ROOT%" -PackageScript "%MODE%" %CHECK%
set "RESULT=%ERRORLEVEL%"
if defined CHECK exit /b %RESULT%
if "%RESULT%"=="0" (
    echo 安装包目录: "%ROOT%\frontend\src-tauri\target\release\bundle\nsis"
) else (
    echo [ERROR] 打包未完成，请检查上方错误。
)
if "%~1"=="" pause
exit /b %RESULT%
