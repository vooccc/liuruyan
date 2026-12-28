#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 开发版独立入口（进程名 `liuruyan-agent-dev.exe`），
/// 与安装版 `liuruyan-agent.exe` 物理区分进程名，避免 NSIS 安装/自动更新强杀开发版窗口。
fn main() {
    liuruyan_agent::run();
}
