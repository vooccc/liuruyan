use lry_fast::{
    compact_tree, glob_search, grep_search, GlobRequest, GlobResult, GrepRequest, GrepResult,
    TreeRequest, TreeResult,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tauri::webview::{DownloadEvent, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::ShellExt;

#[cfg(not(debug_assertions))]
use std::io::{BufRead, BufReader, Write};
#[cfg(not(debug_assertions))]
use std::net::{SocketAddr, TcpStream};
#[cfg(all(not(debug_assertions), windows))]
use std::os::windows::io::AsRawHandle;
#[cfg(all(not(debug_assertions), windows))]
use std::os::windows::process::CommandExt;
#[cfg(not(debug_assertions))]
use std::process::{Child, Command, Stdio};
#[cfg(not(debug_assertions))]
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    OnceLock,
};
#[cfg(not(debug_assertions))]
use std::time::{Duration, Instant};
#[cfg(not(debug_assertions))]
use tauri::RunEvent;

#[cfg(not(debug_assertions))]
const DEFAULT_BACKEND_PORT: u16 = 8001;

/// 选择本地后端监听端口：优先 8001，若被本机其他软件占用则自动回退到 OS 分配的空闲端口。
fn pick_backend_port(preferred: u16) -> u16 {
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", preferred)) {
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(preferred);
        drop(listener);
        return port;
    }
    if let Ok(listener) = TcpListener::bind(("127.0.0.1", 0)) {
        if let Ok(addr) = listener.local_addr() {
            let port = addr.port();
            drop(listener);
            return port;
        }
    }
    preferred
}

#[cfg(not(debug_assertions))]
static PROD_BACKEND_PORT: OnceLock<u16> = OnceLock::new();

#[cfg(not(debug_assertions))]
fn prod_backend_port() -> u16 {
    *PROD_BACKEND_PORT.get_or_init(|| pick_backend_port(DEFAULT_BACKEND_PORT))
}

/// 供前端启动期查询动态分配的实际后端地址（当 8001 被占用自动切端口时无缝透传）。
#[tauri::command]
fn get_api_base() -> Option<String> {
    #[cfg(not(debug_assertions))]
    {
        return Some(format!("http://127.0.0.1:{}", prod_backend_port()));
    }
    #[cfg(debug_assertions)]
    {
        None
    }
}

/// 生成 256-bit 加密级随机十六进制会话令牌，用于保护本地 FastAPI 后端免受跨站网页与未授权进程访问。
fn generate_random_api_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("OS CSPRNG failed while generating API token");
    let mut hex = String::with_capacity(64);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    hex
}

#[cfg(not(debug_assertions))]
static PROD_API_TOKEN: OnceLock<String> = OnceLock::new();

#[cfg(not(debug_assertions))]
fn prod_api_token() -> &'static str {
    PROD_API_TOKEN.get_or_init(generate_random_api_token)
}

/// 供 Tauri WebView 启动期通过 IPC 获取本进程后端会话令牌。
#[tauri::command]
fn get_api_token() -> Option<String> {
    #[cfg(not(debug_assertions))]
    {
        return Some(prod_api_token().to_string());
    }
    #[cfg(debug_assertions)]
    {
        std::env::var("LIURUYAN_API_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }
}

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

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_unc_like(s: &str) -> bool {
    s.starts_with(r"\\") || s.starts_with("//")
}

/// 将 `file:///` URI 或本地绝对路径规范化为安全的本机 PathBuf（拦截 UNC 网络共享与控制字符）。
fn normalize_local_file_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| (c as u32) < 0x20) {
        return Err("无效的本地文件路径".to_string());
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("file://") {
        let rest = &trimmed[7..];
        let after_host = if rest.starts_with('/') {
            rest
        } else if rest.len() >= 10 && rest[..10].eq_ignore_ascii_case("localhost/") {
            &rest[9..]
        } else {
            return Err("安全拦截：不支持打开远程主机或网络共享文件链接".to_string());
        };
        let end = after_host
            .find(|c| c == '?' || c == '#')
            .unwrap_or(after_host.len());
        let decoded = percent_decode_utf8(&after_host[..end]);
        let mut path_str = decoded.as_str();
        #[cfg(windows)]
        {
            let b = path_str.as_bytes();
            if b.len() >= 3 && b[0] == b'/' && b[1].is_ascii_alphabetic() && b[2] == b':' {
                path_str = &path_str[1..];
            }
        }
        if path_str.is_empty() || is_unc_like(path_str) {
            return Err("安全拦截：无效或受限的本地文件路径".to_string());
        }
        return Ok(PathBuf::from(path_str));
    }

    if is_unc_like(trimmed) {
        return Err("安全拦截：不支持打开网络共享（UNC）路径".to_string());
    }

    let candidate = PathBuf::from(trimmed);
    if !candidate.exists() {
        if let Some(hash_idx) = trimmed.find('#') {
            let without_frag = &trimmed[..hash_idx];
            if !without_frag.is_empty() && !is_unc_like(without_frag) {
                return Ok(PathBuf::from(without_frag));
            }
        }
    }
    Ok(candidate)
}

/// 严格白名单：仅允许非可执行、可安全查看/编辑的文件类型与目录直接由系统默认应用打开；
/// 其余文件（如 .exe / .bat / .ps1 / .js / .py / .vbs / .lnk 等）一律降级为在文件管理器中选中定位，避免意外执行。
fn should_open_local_path_directly(path: &Path) -> bool {
    if path.is_dir() {
        return true;
    }
    let Some(ext) = path.extension().and_then(|s| s.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        // 图片
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "ico" | "svg" | "avif" | "tif" | "tiff" | "heic" | "heif"
        // 音视频
        | "mp4" | "webm" | "mov" | "mkv" | "avi" | "mp3" | "wav" | "ogg" | "flac" | "m4a" | "aac"
        // 文档与表格
        | "pdf" | "txt" | "md" | "markdown" | "mdx" | "rst" | "csv" | "tsv" | "rtf"
        | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "odp" | "epub"
        // 非 WSH 安全的源码/配置/日志文本（刻意排除 js/mjs/cjs/vbs/py/sh/bat/cmd/ps1/exe/lnk 等可执行后缀）
        | "json" | "jsonc" | "json5" | "yaml" | "yml" | "toml" | "ini" | "cfg" | "conf" | "xml"
        | "css" | "scss" | "less" | "html" | "htm"
        | "ts" | "tsx" | "mts" | "cts" | "rs" | "go" | "c" | "h" | "cpp" | "cc" | "cxx" | "hpp"
        | "cs" | "java" | "kt" | "swift" | "dart" | "sql" | "graphql" | "proto"
        | "vue" | "svelte" | "astro" | "log" | "diff" | "patch" | "lock"
    )
}

fn open_local_file_sync(raw_path: &str, force_reveal: bool) -> Result<String, String> {
    let parsed = normalize_local_file_path(raw_path)?;
    let canonical = std::fs::canonicalize(&parsed)
        .map_err(|e| format!("本地文件不存在或无法访问: {}", e))?;
    let clean = strip_win_verbatim(canonical);
    let clean_str = clean.to_string_lossy();
    if is_unc_like(&clean_str) {
        return Err("安全拦截：禁止访问指向网络共享的符号链接".to_string());
    }

    let open_directly = !force_reveal && should_open_local_path_directly(&clean);

    #[cfg(windows)]
    {
        if open_directly {
            use std::ffi::OsStr;
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::UI::Shell::ShellExecuteW;
            use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOW;

            fn to_wide(s: &OsStr) -> Vec<u16> {
                s.encode_wide().chain(std::iter::once(0)).collect()
            }

            let verb = to_wide(OsStr::new("open"));
            let target = to_wide(clean.as_os_str());
            let res = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    verb.as_ptr(),
                    target.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    SW_SHOW,
                )
            } as isize;
            if res <= 32 {
                return Err(format!("系统无法打开该文件 (ShellExecuteW code={})", res));
            }
            return Ok("opened".to_string());
        } else {
            use std::os::windows::process::CommandExt;
            let escaped = clean_str.replace('"', "");
            std::process::Command::new("explorer.exe")
                .raw_arg(format!("/select,\"{}\"", escaped))
                .spawn()
                .map_err(|e| format!("无法在资源管理器中定位文件: {}", e))?;
            return Ok("revealed".to_string());
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if !open_directly {
            cmd.arg("-R");
        }
        cmd.arg(&clean)
            .spawn()
            .map_err(|e| format!("无法打开本地文件: {}", e))?;
        return Ok(if open_directly { "opened" } else { "revealed" }.to_string());
    }

    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let target = if open_directly {
            clean.as_path()
        } else {
            clean.parent().unwrap_or(clean.as_path())
        };
        std::process::Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("无法打开本地文件: {}", e))?;
        return Ok(if open_directly { "opened" } else { "revealed" }.to_string());
    }
}

/// 安全打开本机文件（非可执行安全类型交由系统默认程序打开；脚本/可执行文件改为在文件管理器中定位）。
#[tauri::command]
async fn open_local_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || open_local_file_sync(&path, false))
        .await
        .map_err(|e| format!("open_local_file join error: {}", e))?
}

/// 在系统文件管理器中定位并选中指定本机文件（用于下载完成提示「打开所在文件夹」等场景）。
#[tauri::command]
async fn reveal_local_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || open_local_file_sync(&path, true))
        .await
        .map_err(|e| format!("reveal_local_file join error: {}", e))?
}

#[derive(Clone, serde::Serialize)]
struct WebviewDownloadFinishedPayload {
    path: Option<String>,
    file_name: String,
    success: bool,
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

/// 用全局 OnceLock 保存 Python 后端进程句柄与 Windows Job Object，app 退出或崩溃时自动回收整棵进程树。
#[cfg(not(debug_assertions))]
static BACKEND_CHILD: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
#[cfg(not(debug_assertions))]
static BACKEND_KILLED: AtomicBool = AtomicBool::new(false);
#[cfg(not(debug_assertions))]
static BACKEND_RESTARTS: AtomicU32 = AtomicU32::new(0);

#[cfg(all(not(debug_assertions), windows))]
struct WindowsJobHandle(windows_sys::Win32::Foundation::HANDLE);
#[cfg(all(not(debug_assertions), windows))]
unsafe impl Send for WindowsJobHandle {}
#[cfg(all(not(debug_assertions), windows))]
unsafe impl Sync for WindowsJobHandle {}

#[cfg(all(not(debug_assertions), windows))]
static BACKEND_JOB: OnceLock<Option<WindowsJobHandle>> = OnceLock::new();

#[cfg(all(not(debug_assertions), windows))]
fn ensure_windows_kill_on_close_job() -> Option<windows_sys::Win32::Foundation::HANDLE> {
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    let opt = BACKEND_JOB.get_or_init(|| unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            eprintln!("[backend] failed to create Windows Job Object");
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            eprintln!("[backend] SetInformationJobObject(KILL_ON_JOB_CLOSE) failed");
            return None;
        }
        Some(WindowsJobHandle(job))
    });
    opt.as_ref().map(|h| h.0)
}

#[cfg(all(not(debug_assertions), windows))]
fn assign_child_to_job(child: &Child) {
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
    if let Some(job) = ensure_windows_kill_on_close_job() {
        let handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        unsafe {
            let ok = AssignProcessToJobObject(job, handle);
            if ok == 0 {
                eprintln!("[backend] AssignProcessToJobObject failed (os={})", std::io::Error::last_os_error());
            }
        }
    }
}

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

/// 安装包最小体积底线（1 MB，与后端 updater_service 对齐，拦截空文件/错误页/伪造小可执行体）。
const MIN_INSTALLER_BYTES: u64 = 1024 * 1024;

fn normalize_expected_sha256(raw_expected: Option<&str>) -> Result<String, String> {
    let raw = raw_expected
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "安全拦截：自动安装必须提供官方 64 位 SHA-256 校验摘要，请改用手动下载".to_string())?;
    let stripped = raw
        .strip_prefix("sha256:")
        .or_else(|| raw.strip_prefix("SHA256:"))
        .unwrap_or(raw)
        .trim()
        .to_ascii_lowercase();
    if stripped.len() != 64 || !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("安全拦截：安装包 SHA-256 摘要格式无效，已中止安装".to_string());
    }
    Ok(stripped)
}

/// 校验受控目录内的已下载安装包：防目录穿越 + 最小体积 + PE 头检查 + 强制 SHA-256 校验。
fn verify_downloaded_installer(
    installer_path: &str,
    expected_sha256: Option<&str>,
) -> Result<PathBuf, String> {
    let expected = normalize_expected_sha256(expected_sha256)?;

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

    let meta = std::fs::metadata(&canonical_file)
        .map_err(|e| format!("无法读取安装包元信息: {}", e))?;
    if meta.len() < MIN_INSTALLER_BYTES {
        return Err("安装包体积异常偏小，已中止安装".to_string());
    }

    let mut file = std::fs::File::open(&canonical_file)
        .map_err(|e| format!("无法读取安装包文件: {}", e))?;
    let mut header = [0u8; 2];
    file.read_exact(&mut header)
        .map_err(|e| format!("安装包文件不完整: {}", e))?;
    if &header != b"MZ" {
        return Err("安装包格式异常（非有效 Windows 可执行程序）".to_string());
    }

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
fn resolve_backend_exe(app_handle: &AppHandle) -> Result<PathBuf, String> {
    let exe_name = if cfg!(windows) {
        "liuruyan-backend.exe"
    } else {
        "liuruyan-backend"
    };
    let resource_dir = strip_win_verbatim(
        app_handle
            .path()
            .resource_dir()
            .map_err(|e| format!("failed to resolve resource_dir: {}", e))?,
    );
    let in_bundle_dir = resource_dir.join("backend-dist").join(exe_name);
    let backend_exe = if in_bundle_dir.exists() {
        in_bundle_dir
    } else {
        resource_dir.join(exe_name)
    };
    if !backend_exe.exists() {
        return Err(format!("failed to locate backend binary at {:?}", backend_exe));
    }
    Ok(backend_exe)
}

#[cfg(not(debug_assertions))]
fn spawn_onedir_backend_from_handle(app_handle: AppHandle) {
    let backend_exe = match resolve_backend_exe(&app_handle) {
        Ok(p) => p,
        Err(msg) => {
            eprintln!("[backend] {}", msg);
            let _ = app_handle.emit("backend-crashed", msg);
            return;
        }
    };

    let port = prod_backend_port();
    let port_str = port.to_string();
    let mut cmd = Command::new(&backend_exe);
    cmd.args(["--host", "127.0.0.1", "--port", &port_str])
        .env("LIURUYAN_PROD", "1")
        .env("LIURUYAN_API_TOKEN", prod_api_token())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(parent) = backend_exe.parent() {
        cmd.current_dir(parent);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("failed to spawn backend on port {}: {}", port, err);
            eprintln!("[backend] {}", msg);
            let _ = app_handle.emit("backend-crashed", msg);
            return;
        }
    };

    #[cfg(windows)]
    assign_child_to_job(&child);

    let spawned_pid = child.id();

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

    // 轻量崩溃看门狗：检测到非预期退出时通知前端并按退避自动重启（最多 3 次）
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(Duration::from_millis(750));
            if BACKEND_KILLED.load(Ordering::SeqCst) {
                return;
            }
            let exited_status = {
                let mut guard = backend_slot().lock().unwrap();
                match guard.as_mut() {
                    Some(c) if c.id() == spawned_pid => match c.try_wait() {
                        Ok(Some(status)) => {
                            *guard = None;
                            Some(status)
                        }
                        Ok(None) => None,
                        Err(_) => {
                            *guard = None;
                            return;
                        }
                    },
                    _ => return,
                }
            };

            if let Some(status) = exited_status {
                if BACKEND_KILLED.load(Ordering::SeqCst) {
                    return;
                }
                let attempt = BACKEND_RESTARTS.fetch_add(1, Ordering::SeqCst) + 1;
                eprintln!(
                    "[backend] exited unexpectedly (pid={}, status={:?}, restart_attempt={})",
                    spawned_pid, status, attempt
                );
                let _ = app_handle.emit(
                    "backend-crashed",
                    format!("后端进程意外退出 ({:?})，尝试恢复第 {} 次", status.code(), attempt),
                );
                if attempt <= 3 {
                    let delay_secs = 1u64 << (attempt - 1);
                    std::thread::sleep(Duration::from_secs(delay_secs));
                    if !BACKEND_KILLED.load(Ordering::SeqCst) {
                        spawn_onedir_backend_from_handle(app_handle.clone());
                    }
                }
                return;
            }
        }
    });
}

#[cfg(not(debug_assertions))]
fn spawn_onedir_backend(app: &tauri::App) {
    spawn_onedir_backend_from_handle(app.handle().clone());
}

#[cfg(not(debug_assertions))]
fn request_graceful_backend_shutdown(port: u16, token: &str) {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(350)) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(350)));
        let _ = stream.set_read_timeout(Some(Duration::from_millis(350)));
        let req = format!(
            "POST /internal/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-Lry-Token: {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            port, token
        );
        let _ = stream.write_all(req.as_bytes());
        let mut sink = [0u8; 128];
        let _ = stream.read(&mut sink);
    }
}

#[cfg(not(debug_assertions))]
fn kill_backend() {
    if BACKEND_KILLED.swap(true, Ordering::SeqCst) {
        return;
    }
    let child_opt = backend_slot().lock().unwrap().take();
    if let Some(mut child) = child_opt {
        let pid = child.id();
        // 1) 优先走优雅停机接口，给 FastAPI lifespan / SQLite WAL / ACP 最多 2 秒正常收口
        request_graceful_backend_shutdown(prod_backend_port(), prod_api_token());
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut exited_cleanly = false;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => {
                    exited_cleanly = true;
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        // 2) 超时兜底：仅按当前子进程 PID 精确终止进程树（绝不再用 /IM 误杀其他实例）
        if !exited_cleanly {
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                let _ = Command::new("taskkill")
                    .args(["/F", "/T", "/PID", &pid.to_string()])
                    .creation_flags(CREATE_NO_WINDOW)
                    .output();
            }
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            open_external,
            open_local_file,
            reveal_local_file,
            get_api_token,
            get_api_base,
            fast_glob,
            fast_grep,
            fast_tree,
            get_update_runtime_info,
            install_downloaded_update
        ])
        .setup(|app| {
            // 由代码创建主窗口并挂载 WebView 下载监听，解决桌面壳无浏览器下载栏导致「点导出无反馈」的体验问题
            if app.get_webview_window("main").is_none() {
                if let Some(win_cfg) = app.config().app.windows.first().cloned() {
                    let pending_downloads: Arc<Mutex<HashMap<String, PathBuf>>> =
                        Arc::new(Mutex::new(HashMap::new()));
                    let pending_for_cb = Arc::clone(&pending_downloads);
                    WebviewWindowBuilder::from_config(app.handle(), &win_cfg)?
                        .on_download(move |webview, event| match event {
                            DownloadEvent::Requested { url, destination } => {
                                if let Ok(mut map) = pending_for_cb.lock() {
                                    if map.len() > 64 {
                                        map.clear();
                                    }
                                    map.insert(url.as_str().to_string(), destination.clone());
                                }
                                true
                            }
                            DownloadEvent::Finished { url, path, success } => {
                                let fallback = pending_for_cb
                                    .lock()
                                    .ok()
                                    .and_then(|mut map| map.remove(url.as_str()));
                                let final_path = path.or(fallback).map(strip_win_verbatim);
                                let file_name = final_path
                                    .as_ref()
                                    .and_then(|p| p.file_name())
                                    .map(|n| n.to_string_lossy().into_owned())
                                    .filter(|s| !s.is_empty())
                                    .unwrap_or_else(|| "download".to_string());
                                let path_str =
                                    final_path.map(|p| p.to_string_lossy().into_owned());
                                let _ = webview.emit(
                                    "webview-download-finished",
                                    WebviewDownloadFinishedPayload {
                                        path: path_str,
                                        file_name,
                                        success,
                                    },
                                );
                                true
                            }
                            _ => true,
                        })
                        .build()?;
                }
            }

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_unique_64_hex_api_tokens() {
        let t1 = generate_random_api_token();
        let t2 = generate_random_api_token();
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(t1, t2);
    }

    #[test]
    fn rejects_missing_or_malformed_sha256() {
        assert!(normalize_expected_sha256(None).is_err());
        assert!(normalize_expected_sha256(Some("")).is_err());
        assert!(normalize_expected_sha256(Some("not-a-hash")).is_err());
        let valid = "a".repeat(64);
        assert_eq!(normalize_expected_sha256(Some(&format!("SHA256:{}", valid))).unwrap(), valid);
    }

    #[test]
    fn rejects_installer_outside_updates_dir() {
        let valid = "a".repeat(64);
        let err = verify_downloaded_installer(r"C:\Windows\System32\cmd.exe", Some(&valid));
        assert!(err.is_err());
    }

    #[test]
    fn picks_fallback_port_when_preferred_is_occupied() {
        let occupied = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral");
        let busy_port = occupied.local_addr().unwrap().port();
        let picked = pick_backend_port(busy_port);
        assert_ne!(picked, busy_port);
        assert!(picked > 0);
        drop(occupied);
    }

    #[test]
    fn normalizes_file_uris_and_blocks_unc_paths() {
        let p = normalize_local_file_path("file:///./campus.jpg#L10-L20")
            .expect("should parse valid file uri");
        #[cfg(windows)]
        assert_eq!(p, PathBuf::from("./campus.jpg"));
        #[cfg(not(windows))]
        assert_eq!(p, PathBuf::from("/./campus.jpg"));

        assert!(normalize_local_file_path(r"\\evil-server\share\a.png").is_err());
        assert!(normalize_local_file_path("file://evil-server/share/a.png").is_err());
        assert!(normalize_local_file_path("file:///C:/foo\0bar.png").is_err());
        assert!(normalize_local_file_path("").is_err());
    }

    #[test]
    fn classifies_safe_viewable_vs_executable_files() {
        assert!(should_open_local_path_directly(Path::new("portrait.jpg")));
        assert!(should_open_local_path_directly(Path::new("diagram.PNG")));
        assert!(should_open_local_path_directly(Path::new("SKILL.md")));
        assert!(should_open_local_path_directly(Path::new("report.pdf")));
        assert!(should_open_local_path_directly(Path::new("canvas.ts")));
        assert!(should_open_local_path_directly(Path::new("lib.rs")));

        // 可执行/脚本文件绝不允许直接 ShellExecute open（将安全降级为文件管理器定位）
        assert!(!should_open_local_path_directly(Path::new("setup.exe")));
        assert!(!should_open_local_path_directly(Path::new("run.bat")));
        assert!(!should_open_local_path_directly(Path::new("run.cmd")));
        assert!(!should_open_local_path_directly(Path::new("script.ps1")));
        assert!(!should_open_local_path_directly(Path::new("evil.js")));
        assert!(!should_open_local_path_directly(Path::new("evil.vbs")));
        assert!(!should_open_local_path_directly(Path::new("shortcut.lnk")));
        assert!(!should_open_local_path_directly(Path::new("tool.py")));
        assert!(!should_open_local_path_directly(Path::new("deploy.sh")));
    }
}
