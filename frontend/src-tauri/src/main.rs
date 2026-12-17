#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use lry_fast::{
    compact_tree, glob_search, grep_search, GlobRequest, GlobResult, GrepRequest, GrepResult,
    TreeRequest, TreeResult,
};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_shell::ShellExt;

#[cfg(not(debug_assertions))]
use std::io::{BufRead, BufReader};
#[cfg(all(not(debug_assertions), windows))]
use std::os::windows::process::CommandExt;
#[cfg(not(debug_assertions))]
use std::process::{Child, Command, Stdio};
#[cfg(not(debug_assertions))]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex, OnceLock,
};
#[cfg(not(debug_assertions))]
use tauri::RunEvent;

/// 安全的外部 URL scheme 白名单。
/// 拒绝 file:// / javascript: / data: 等可能被恶意角色注入用于钓鱼或脱沙箱的 scheme。
fn is_safe_external_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
}

/// 前端外部链接拦截后调这个 command 让系统默认浏览器打开。
/// 通过系统默认 Shell 在外部浏览器中安全拉起链接。
#[tauri::command]
async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    if !is_safe_external_url(&url) {
        return Err(format!("Blocked unsafe URL scheme: {}", url));
    }
    app.shell()
        .open(&url, None)
        .map_err(|e| format!("shell.open failed: {}", e))
}

/// 原生 Rust 并发文件 glob 搜索（与 Python 侧车共用 lry-fast 核心库，零 IPC 跳数）。
#[tauri::command]
async fn fast_glob(req: GlobRequest) -> Result<GlobResult, String> {
    tauri::async_runtime::spawn_blocking(move || glob_search(req))
        .await
        .map_err(|e| format!("fast_glob join error: {}", e))?
}

/// 原生 Rust 并发内容/文件名检索（与 Python 侧车共用 lry-fast 核心库）。
#[tauri::command]
async fn fast_grep(req: GrepRequest) -> Result<GrepResult, String> {
    tauri::async_runtime::spawn_blocking(move || grep_search(req))
        .await
        .map_err(|e| format!("fast_grep join error: {}", e))?
}

/// 原生 Rust 紧凑目录树构建（与 Python 侧车共用 lry-fast 核心库）。
#[tauri::command]
async fn fast_tree(req: TreeRequest) -> Result<TreeResult, String> {
    tauri::async_runtime::spawn_blocking(move || compact_tree(req))
        .await
        .map_err(|e| format!("fast_tree join error: {}", e))?
}

/// 用全局 OnceLock 保存 Python 后端进程句柄，app 退出时 kill。
#[cfg(not(debug_assertions))]
static BACKEND_CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
#[cfg(not(debug_assertions))]
static BACKEND_KILLED: AtomicBool = AtomicBool::new(false);

#[cfg(not(debug_assertions))]
fn backend_slot() -> &'static Mutex<Option<Child>> {
    BACKEND_CHILD.get_or_init(|| Mutex::new(None))
}

/// Windows 上 `canonicalize()` 会返回 `\\?\` 扩展路径前缀；
/// 传给 `ShellExecuteW` 或 Python 子进程前需要剥离前缀。
#[cfg(windows)]
fn strip_win_verbatim(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{}", rest))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        path
    }
}

#[cfg(not(windows))]
#[allow(dead_code)]
fn strip_win_verbatim(path: PathBuf) -> PathBuf {
    path
}

/// 更新包受控缓存目录（与 Python 后端 `updater_service.get_updates_dir` 严格一致）。
fn resolve_updates_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        let trimmed = local.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("liuruyan-updates");
        }
    }
    std::env::temp_dir().join("liuruyan-updates")
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRuntimeInfo {
    can_auto_install: bool,
    is_dev: bool,
    platform: &'static str,
    updates_dir: String,
}

/// 查询当前桌面运行时的自动更新安装能力与受控缓存目录。
#[tauri::command]
fn get_update_runtime_info() -> UpdateRuntimeInfo {
    UpdateRuntimeInfo {
        can_auto_install: cfg!(windows),
        is_dev: cfg!(debug_assertions),
        platform: std::env::consts::OS,
        updates_dir: resolve_updates_dir().to_string_lossy().into_owned(),
    }
}

/// 校验受控目录内的已下载安装包：防目录穿越 + PE 头检查 + SHA-256 校验。
fn verify_downloaded_installer(
    installer_path: &str,
    expected_sha256: Option<&str>,
) -> Result<PathBuf, String> {
    let updates_dir = resolve_updates_dir();
    let canonical_dir = std::fs::canonicalize(&updates_dir)
        .map_err(|e| format!("更新目录不存在或不可访问: {}", e))?;
    let canonical_file = std::fs::canonicalize(installer_path)
        .map_err(|e| format!("未找到已下载的安装包文件: {}", e))?;

    if !canonical_file.starts_with(&canonical_dir) {
        return Err("安全拦截：仅允许执行官方更新缓存目录中的安装包".to_string());
    }
    if !canonical_file.is_file() {
        return Err("目标更新路径不是有效文件".to_string());
    }
    let ext_ok = canonical_file
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !ext_ok {
        return Err("仅允许自动安装 .exe 官方安装包".to_string());
    }

    let mut file = std::fs::File::open(&canonical_file)
        .map_err(|e| format!("无法读取安装包文件: {}", e))?;
    let mut header = [0u8; 2];
    file.read_exact(&mut header)
        .map_err(|e| format!("安装包文件不完整: {}", e))?;
    if &header != b"MZ" {
        return Err("安装包格式异常（非有效 Windows 可执行程序）".to_string());
    }

    if let Some(raw_expected) = expected_sha256 {
        let expected = raw_expected
            .trim()
            .to_ascii_lowercase()
            .strip_prefix("sha256:")
            .unwrap_or(raw_expected.trim())
            .to_ascii_lowercase();
        if !expected.is_empty() {
            let mut hasher = Sha256::new();
            hasher.update(header);
            let mut buf = vec![0u8; 256 * 1024];
            loop {
                let n = file
                    .read(&mut buf)
                    .map_err(|e| format!("校验安装包读取失败: {}", e))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            let digest = hasher.finalize();
            let mut actual = String::with_capacity(64);
            for b in digest {
                use std::fmt::Write;
                let _ = write!(&mut actual, "{:02x}", b);
            }
            if actual != expected {
                return Err("安装包 SHA-256 安全校验未通过，已中止安装".to_string());
            }
        }
    }

    Ok(strip_win_verbatim(canonical_file))
}

/// 校验并自动静默/极简进度条拉起 NSIS 覆盖升级，完成后自动重启柳如烟。
#[tauri::command]
async fn install_downloaded_update(
    installer_path: String,
    expected_sha256: Option<String>,
    silent: Option<bool>,
    relaunch: Option<bool>,
) -> Result<(), String> {
    let validated_path = tauri::async_runtime::spawn_blocking(move || {
        verify_downloaded_installer(&installer_path, expected_sha256.as_deref())
    })
    .await
    .map_err(|e| format!("安装包校验线程异常: {}", e))??;

    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOW;

        let is_silent = silent.unwrap_or(false);
        let should_relaunch = relaunch.unwrap_or(true);

        let mut args = vec![if is_silent { "/S" } else { "/P" }, "/UPDATE"];
        if should_relaunch {
            args.push("/R");
        }
        let params_str = args.join(" ");

        fn to_wide(s: &OsStr) -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        }

        let verb = to_wide(OsStr::new("open"));
        let file = to_wide(validated_path.as_os_str());
        let params = to_wide(OsStr::new(&params_str));

        // 通过 ShellExecuteW 拉起：兼容 NSIS highestAvailable UAC 提权，避免 CreateProcessW 报错 740。
        // 先确认拉起成功，再关闭后端与当前窗口，确保用户取消 UAC 时当前应用仍可正常继续使用。
        let res = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                params.as_ptr(),
                std::ptr::null(),
                SW_SHOW,
            )
        } as isize;

        if res <= 32 {
            let os_err = std::io::Error::last_os_error();
            let raw = os_err.raw_os_error().unwrap_or(0);
            if res == 5 || raw == 1223 {
                return Err("已取消安装授权，更新未执行".to_string());
            }
            return Err(format!("启动安装程序失败（code={}，os={}）", res, os_err));
        }

        #[cfg(not(debug_assertions))]
        kill_backend();

        std::process::exit(0);
    }

    #[cfg(not(windows))]
    {
        let _ = (validated_path, silent, relaunch);
        Err("当前操作系统暂不支持自动安装 .exe 安装包，请使用手动下载".to_string())
    }
}

#[cfg(not(debug_assertions))]
fn spawn_onedir_backend(app: &tauri::App) {
    let exe_name = if cfg!(windows) {
        "liuruyan-backend.exe"
    } else {
        "liuruyan-backend"
    };
    let resource_dir = strip_win_verbatim(
        app.path()
            .resource_dir()
            .expect("failed to resolve resource_dir"),
    );
    let in_bundle_dir = resource_dir.join("backend-dist").join(exe_name);
    let backend_exe = if in_bundle_dir.exists() {
        in_bundle_dir
    } else {
        resource_dir.join(exe_name)
    };

    if !backend_exe.exists() {
        panic!("failed to locate backend binary at {:?}", backend_exe);
    }

    let mut cmd = Command::new(&backend_exe);
    cmd.args(["--host", "127.0.0.1", "--port", "8001"])
        .env("LIURUYAN_PROD", "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(parent) = backend_exe.parent() {
        cmd.current_dir(parent);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

    let mut child = cmd.spawn().expect("failed to spawn onedir backend");

    if let Some(stdout) = child.stdout.take() {
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                println!("[backend] {}", line);
            }
        });
    }
    if let Some(stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                eprintln!("[backend err] {}", line);
            }
        });
    }

    BACKEND_KILLED.store(false, Ordering::SeqCst);
    *backend_slot().lock().unwrap() = Some(child);
}

#[cfg(not(debug_assertions))]
fn kill_backend() {
    if BACKEND_KILLED.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(mut child) = backend_slot().lock().unwrap().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    // Windows 兜底清扫：杀掉可能残留的同名子进程树（CREATE_NO_WINDOW 防闪黑窗）
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/IM", "liuruyan-backend.exe"])
            .creation_flags(CREATE_NO_WINDOW)
            .output();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            open_external,
            fast_glob,
            fast_grep,
            fast_tree,
            get_update_runtime_info,
            install_downloaded_update
        ])
        .setup(|app| {
            // Dev 模式不 spawn 后端进程：dev 时开发者靠 启动.bat 拉起 venv Python backend，
            // 走打包产物会和 venv 抢 127.0.0.1:8001 端口（10048）。
            // Prod（打包安装包后）拉起随包分发的 onedir backend-dist/liuruyan-backend.exe。
            #[cfg(not(debug_assertions))]
            {
                spawn_onedir_backend(app);
            }

            // 窗口默认 visible:false 防 WebView2 冷启白闪，正常由 index.html 首帧内联开场绘制后
            // 立刻调用 getCurrentWindow().show() 显现；此处加 900ms 兜底守护，保证任意异常下
            // 窗口都不会永久隐藏。
            let reveal_handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(900));
                if let Some(win) = reveal_handle.get_webview_window("main") {
                    if !win.is_visible().unwrap_or(true) {
                        let _ = win.show();
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app_handle, event| {
            #[cfg(not(debug_assertions))]
            if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
                kill_backend();
            }
            #[cfg(debug_assertions)]
            let _ = event;
        });
}
