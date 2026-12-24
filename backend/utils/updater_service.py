"""全自动软件更新服务（Release 检测 · 断点续传流式下载 · SHA-256 完整性校验 · 缓存管理）。

架构原则：
- 热路径零阻塞：所有网络 I/O 走 httpx 异步客户端，磁盘写入 / SHA-256 计算 / 清理
  全部委托 `asyncio.to_thread`，严禁阻塞 FastAPI 事件循环。
- 安全边界：
  1. 下载源主机白名单仅允许 GitHub 官方域名；
  2. 若启用加速镜像兜底，强制要求已从 GitHub 官方 API 取得 64 位 SHA-256 摘要，
     下载完毕后必须逐字节匹配，否则立刻删除并报错；
  3. 仅落盘至规范化更新目录 `%LOCALAPPDATA%\\liuruyan-updates`（回退系统临时目录），
     文件名严格清洗并校验 PE 头（MZ）与文件体积。
"""

from __future__ import annotations

import asyncio
import hashlib
import html
import json
import logging
import os
import re
import tempfile
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

import httpx

logger = logging.getLogger(__name__)

GITHUB_REPO = "vooccc/liuruyan"
GITHUB_RELEASES_API = f"https://api.github.com/repos/{GITHUB_REPO}/releases"
GITHUB_RELEASES_HTML = f"https://github.com/{GITHUB_REPO}/releases"
GITHUB_RELEASES_ATOM = f"https://github.com/{GITHUB_REPO}/releases.atom"
GITHUB_LATEST_JSON = f"https://github.com/{GITHUB_REPO}/releases/latest"

ALLOWED_DOWNLOAD_HOSTS = frozenset(
    {
        "github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
    }
)

# 仅在持有 GitHub 官方 SHA-256 摘要且直连/代理均失败时启用镜像加速兜底；
# 校验失败会自动丢弃并继续尝试下一候选源。
VERIFIED_MIRROR_PREFIXES = (
    "https://ghfast.top/",
    "https://gh-proxy.com/",
)

# 常见本地 HTTP/混合代理端口（按国内桌面环境普及度排序）
COMMON_LOCAL_PROXY_PORTS = (7897, 7890, 10809, 20171, 7891, 1080)

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]")
_MIN_INSTALLER_BYTES = 1 * 1024 * 1024  # 1 MB，排除 HTML 错误页
_DOWNLOAD_CHUNK_SIZE = 256 * 1024  # 256 KB，平衡吞吐与进度平滑度


def parse_semver(version: str) -> tuple[int, ...]:
    """将版本串（如 'v2.0.30' / '2.0.30'）解析为整数元组用于比较。"""
    cleaned = re.sub(r"^[^\d]*", "", (version or "").strip())
    if not cleaned:
        return (0,)
    # 去掉 prerelease / build metadata 后缀（例如 -beta.1）
    core = re.split(r"[-+]", cleaned, maxsplit=1)[0]
    parts: list[int] = []
    for seg in core.split("."):
        m = re.match(r"(\d+)", seg)
        parts.append(int(m.group(1)) if m else 0)
    return tuple(parts) if parts else (0,)


def is_newer_version(remote_ver: str, local_ver: str) -> bool:
    """判断 remote_ver 是否严格高于 local_ver。"""
    r = parse_semver(remote_ver)
    l = parse_semver(local_ver)
    max_len = max(len(r), len(l))
    r_pad = r + (0,) * (max_len - len(r))
    l_pad = l + (0,) * (max_len - len(l))
    return r_pad > l_pad


def normalize_sha256(raw: Optional[str]) -> Optional[str]:
    """从 GitHub digest（'sha256:xxxx'）或纯 hex 串提取规范 64 位小写 hex。"""
    if not raw:
        return None
    val = raw.strip().lower()
    if val.startswith("sha256:"):
        val = val[len("sha256:") :].strip()
    return val if _SHA256_RE.match(val) else None


def is_allowed_download_url(url: str) -> bool:
    """严格校验下载地址必须为 HTTPS 且属于 GitHub 官方分发域名。"""
    try:
        parsed = urllib.parse.urlparse((url or "").strip())
    except Exception:
        return False
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    return host in ALLOWED_DOWNLOAD_HOSTS


def sanitize_installer_filename(asset_name: Optional[str], version: str) -> str:
    """规范化安装包文件名，防止目录穿越。"""
    base = Path(asset_name or "").name.strip()
    if base:
        cleaned = _SAFE_FILENAME_RE.sub("_", base)
    else:
        safe_ver = _SAFE_FILENAME_RE.sub("_", version.strip().lstrip("v") or "latest")
        cleaned = f"liuruyan_{safe_ver}_x64-setup.exe"
    if not cleaned.lower().endswith(".exe"):
        cleaned = f"{cleaned}.exe"
    if len(cleaned) > 128:
        cleaned = cleaned[:120] + ".exe"
    return cleaned


def get_updates_dir() -> Path:
    """返回更新包存放目录（与 Rust 端 `resolve_updates_dir` 严格保持一致）。"""
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
        if local_app_data:
            return Path(local_app_data) / "liuruyan-updates"
    return Path(tempfile.gettempdir()) / "liuruyan-updates"


def _meta_path_for(installer_path: Path) -> Path:
    return installer_path.with_suffix(installer_path.suffix + ".meta.json")


def _compute_file_sha256_and_verify_pe(path: Path) -> tuple[str, int, bool]:
    """在工作线程中计算文件 SHA-256、体积与 PE 魔数（MZ）。"""
    hasher = hashlib.sha256()
    size = 0
    is_pe = False
    with open(path, "rb") as fp:
        first = fp.read(_DOWNLOAD_CHUNK_SIZE)
        if first:
            is_pe = first[:2] == b"MZ"
            size += len(first)
            hasher.update(first)
        while True:
            buf = fp.read(_DOWNLOAD_CHUNK_SIZE)
            if not buf:
                break
            size += len(buf)
            hasher.update(buf)
    return hasher.hexdigest().lower(), size, is_pe


def _check_cached_installer_sync(
    updates_dir: Path,
    version: str,
    asset_name: Optional[str],
    expected_size: Optional[int],
    expected_sha256: Optional[str],
) -> Optional[dict[str, Any]]:
    """检查目标版本的完整安装包是否已缓存且通过校验。"""
    filename = sanitize_installer_filename(asset_name, version)
    target = updates_dir / filename
    if not target.is_file():
        return None

    try:
        stat_size = target.stat().st_size
    except OSError:
        return None

    if stat_size < _MIN_INSTALLER_BYTES:
        return None
    if expected_size and expected_size > 0 and stat_size != expected_size:
        return None

    meta_file = _meta_path_for(target)
    norm_expected = normalize_sha256(expected_sha256)
    cached_meta: dict[str, Any] = {}
    if meta_file.is_file():
        try:
            cached_meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except Exception:
            cached_meta = {}

    # 快速命中：meta 中的 size + mtime + sha256 与磁盘一致
    mtime_ns = target.stat().st_mtime_ns
    if (
        cached_meta.get("size") == stat_size
        and cached_meta.get("mtime_ns") == mtime_ns
        and cached_meta.get("pe_valid") is True
    ):
        cached_sha = normalize_sha256(cached_meta.get("sha256"))
        if norm_expected:
            if cached_sha == norm_expected:
                return {
                    "path": str(target),
                    "size": stat_size,
                    "sha256": cached_sha,
                    "sha256_verified": True,
                }
            # meta 不匹配，重新实算一次以防外部更新
        elif cached_sha:
            return {
                "path": str(target),
                "size": stat_size,
                "sha256": cached_sha,
                "sha256_verified": False,
            }

    # 完整实算校验
    try:
        actual_sha, actual_size, is_pe = _compute_file_sha256_and_verify_pe(target)
    except OSError:
        return None

    if not is_pe or actual_size < _MIN_INSTALLER_BYTES:
        return None
    if expected_size and expected_size > 0 and actual_size != expected_size:
        return None
    if norm_expected and actual_sha != norm_expected:
        return None

    # 回写 meta 加速后续查询
    try:
        meta_file.write_text(
            json.dumps(
                {
                    "version": version,
                    "size": actual_size,
                    "mtime_ns": target.stat().st_mtime_ns,
                    "sha256": actual_sha,
                    "sha256_verified": bool(norm_expected),
                    "pe_valid": True,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
    except OSError:
        pass

    return {
        "path": str(target),
        "size": actual_size,
        "sha256": actual_sha,
        "sha256_verified": bool(norm_expected),
    }


def _cleanup_old_installers_sync(
    updates_dir: Path,
    keep_filename: Optional[str] = None,
    current_version: Optional[str] = None,
) -> int:
    """清理旧版本残留安装包与临时分片文件，返回删除文件数量。"""
    if not updates_dir.is_dir():
        return 0
    removed = 0
    for item in list(updates_dir.iterdir()):
        if not item.is_file():
            continue
        name = item.name
        if keep_filename and (
            name == keep_filename
            or name == f"{keep_filename}.meta.json"
            or name == f"{keep_filename}.part"
        ):
            continue

        should_remove = False
        if current_version:
            # 从文件名提取版本号（如 liuruyan_2.0.30_x64-setup.exe）
            m = re.search(r"(\d+\.\d+\.\d+)", name)
            if m and not is_newer_version(m.group(1), current_version):
                should_remove = True
        elif keep_filename:
            # 显式指定保留最新下载文件时，清理其他历史 .exe / .part / .meta.json
            if name.endswith((".exe", ".part", ".meta.json")):
                should_remove = True

        if should_remove:
            try:
                item.unlink()
                removed += 1
            except OSError:
                pass
    return removed


async def _probe_tcp_port(host: str, port: int, timeout: float = 0.15) -> Optional[str]:
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=timeout)
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        return f"http://{host}:{port}"
    except Exception:
        return None


async def detect_proxy_url() -> Optional[str]:
    """异步探测可用代理（环境变量 -> Windows 系统代理 -> 常见本地代理端口）。"""
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        val = os.environ.get(key, "").strip()
        if val and val.startswith(("http://", "https://")):
            return val

    # 系统代理（Windows 注册表 / IE 设置）
    try:
        sys_proxies = await asyncio.to_thread(urllib.request.getproxies)
        for proto in ("https", "http"):
            val = (sys_proxies.get(proto) or "").strip()
            if val:
                if "://" not in val:
                    val = f"http://{val}"
                if val.startswith(("http://", "https://")):
                    return val
    except Exception:
        pass

    # 并行探测常见本地 HTTP/混合代理端口（总耗时 <= 150ms）
    results = await asyncio.gather(
        *(_probe_tcp_port("127.0.0.1", port) for port in COMMON_LOCAL_PROXY_PORTS),
        return_exceptions=True,
    )
    for res in results:
        if isinstance(res, str) and res:
            return res
    return None


def _pick_windows_exe_asset(assets: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
    """从 GitHub Release assets 中挑选最佳 Windows NSIS 安装包。"""
    exe_assets = [
        a
        for a in (assets or [])
        if isinstance(a, dict) and a.get("state") == "uploaded"
        and isinstance(a.get("size"), int) and a["size"] > 0
        and isinstance(a.get("name"), str) and a["name"].lower().endswith(".exe")
        and is_allowed_download_url(a.get("browser_download_url", ""))
        and urllib.parse.urlparse(a["browser_download_url"]).path.lower().endswith(".exe")
    ]
    if not exe_assets:
        return None
    # 优先匹配 x64-setup.exe / setup.exe
    for asset in exe_assets:
        lower = asset["name"].lower()
        if "x64" in lower and "setup" in lower:
            return asset
    for asset in exe_assets:
        if "setup" in asset["name"].lower():
            return asset
    return exe_assets[0]


def _extract_sha256_from_release(release: dict[str, Any], asset: Optional[dict[str, Any]]) -> Optional[str]:
    """优先从 GitHub asset.digest 提取官方 SHA-256，其次兼容发布说明中的校验值。"""
    if asset:
        digest = normalize_sha256(asset.get("digest"))
        if digest:
            return digest
    body = release.get("body") or ""
    if body:
        m = re.search(r"sha-?256[:：\s`]+([0-9a-fA-F]{64})", body, re.IGNORECASE)
        if m:
            return m.group(1).lower()
    return None


def _serialize_release_summary(release: dict[str, Any]) -> dict[str, Any]:
    tag = (release.get("tag_name") or "").strip().lstrip("vV")
    asset = _pick_windows_exe_asset(release.get("assets") or [])
    return {
        "version": tag,
        "name": release.get("name") or f"v{tag}",
        "notes": release.get("body") or "",
        "published_at": release.get("published_at") or "",
        "html_url": release.get("html_url") or GITHUB_RELEASES_HTML,
        "download_url": asset["browser_download_url"] if asset else "",
        "asset_name": (asset or {}).get("name"),
        "asset_size": (asset or {}).get("size"),
        "sha256": _extract_sha256_from_release(release, asset),
        "prerelease": bool(release.get("prerelease", False)),
    }


async def _fetch_github_json(url: str, proxy_url: Optional[str], timeout: float = 10.0) -> tuple[Any, bool]:
    """拉取 GitHub API JSON；若代理失败则自动降级直连。返回 (data, via_proxy)。"""
    headers = {
        "User-Agent": "Liuruyan-Desktop-App",
        "Accept": "application/vnd.github+json",
    }
    attempts: list[tuple[Optional[str], bool]] = []
    if proxy_url:
        attempts.append((proxy_url, True))
    attempts.append((None, False))

    last_exc: Optional[Exception] = None
    for p_url, via_proxy in attempts:
        try:
            async with httpx.AsyncClient(
                proxy=p_url,
                timeout=httpx.Timeout(timeout, connect=6.0),
                follow_redirects=True,
                trust_env=False,
            ) as client:
                resp = await client.get(url, headers=headers)
                if resp.status_code == 404:
                    raise httpx.HTTPStatusError("Not Found", request=resp.request, response=resp)
                resp.raise_for_status()
                return resp.json(), via_proxy
        except httpx.HTTPStatusError:
            raise
        except Exception as exc:
            last_exc = exc
            logger.debug("GitHub fetch failed (via_proxy=%s): %s", via_proxy, exc)
            continue

    assert last_exc is not None
    raise last_exc


def _html_notes_to_markdown(raw_html: str) -> str:
    """将 GitHub releases.atom 中的 HTML 发行说明温和转换为整洁的 Markdown 文本。"""
    if not raw_html:
        return ""
    text = raw_html
    text = re.sub(r"<h[1-6][^>]*>(.*?)</h[1-6]>", lambda m: f"\n### {m.group(1).strip()}\n", text, flags=re.S | re.I)
    text = re.sub(r"<li[^>]*>(.*?)</li>", lambda m: f"\n- {m.group(1).strip()}", text, flags=re.S | re.I)
    text = re.sub(r"<strong[^>]*>(.*?)</strong>", lambda m: f"**{m.group(1).strip()}**", text, flags=re.S | re.I)
    text = re.sub(r"<(code|tt)[^>]*>(.*?)</\1>", lambda m: f"`{m.group(2).strip()}`", text, flags=re.S | re.I)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.I)
    text = re.sub(r"</p>", "\n", text, flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _parse_human_size_bytes(raw: str) -> Optional[int]:
    m = re.search(r"([0-9]+(?:\.[0-9]+)?)\s*(B|KB|MB|GB)\b", raw or "", re.IGNORECASE)
    if not m:
        return None
    val = float(m.group(1))
    unit = m.group(2).upper()
    mul = {"B": 1, "KB": 1024, "MB": 1024**2, "GB": 1024**3}[unit]
    return int(val * mul)


def _parse_atom_releases(xml_text: str) -> list[dict[str, Any]]:
    """解析 GitHub releases.atom，零 API 速率限制。"""
    if not xml_text.strip():
        return []
    root = ET.fromstring(xml_text)
    ns = {"a": "http://www.w3.org/2005/Atom"}
    results: list[dict[str, Any]] = []
    for entry in root.findall("a:entry", ns):
        link_el = entry.find("a:link", ns)
        href = (link_el.attrib.get("href") if link_el is not None else "") or ""
        tag = ""
        m = re.search(r"/releases/tag/([^/?#]+)", href)
        if m:
            tag = urllib.parse.unquote(m.group(1))
        if not tag:
            id_text = (entry.findtext("a:id", default="", namespaces=ns) or "").strip()
            tag = id_text.rsplit("/", 1)[-1]
        ver = tag.strip().lstrip("vV")
        if not ver:
            continue
        title = (entry.findtext("a:title", default="", namespaces=ns) or f"v{ver}").strip()
        updated = (entry.findtext("a:updated", default="", namespaces=ns) or "").strip()
        content_raw = entry.findtext("a:content", default="", namespaces=ns) or ""
        notes = _html_notes_to_markdown(content_raw)
        results.append(
            {
                "tag": tag,
                "version": ver,
                "name": title,
                "notes": notes,
                "published_at": updated,
                "html_url": href or f"{GITHUB_RELEASES_HTML}/tag/{tag}",
                "download_url": "",
                "asset_name": None,
                "asset_size": None,
                "sha256": None,
                "prerelease": bool(re.search(r"-(alpha|beta|rc)", ver, re.I)),
            }
        )
    return results


def _parse_expanded_assets_exe(html_text: str) -> dict[str, Any]:
    """从 GitHub expanded_assets HTML 片段提取 .exe 直链、文件名与官方 SHA-256 摘要。"""
    # 按 <li> 分段避免多个资产互相串扰
    items = re.findall(r"<li\b[^>]*>.*?</li>", html_text or "", flags=re.S | re.I)
    candidates: list[dict[str, Any]] = []
    for li in items:
        href_m = re.search(r'href="(/[^"]+/releases/download/[^"]+\.exe)"', li, re.I)
        if not href_m:
            continue
        rel_path = html.unescape(href_m.group(1))
        name = Path(urllib.parse.unquote(rel_path)).name
        sha_m = re.search(r"sha256:([0-9a-fA-F]{64})", li, re.I)
        size_bytes = _parse_human_size_bytes(li)
        if size_bytes == 0:
            continue
        candidates.append(
            {
                "asset_name": name,
                "download_url": f"https://github.com{rel_path}",
                "sha256": sha_m.group(1).lower() if sha_m else None,
                "asset_size": size_bytes,
            }
        )
    if not candidates:
        return {}
    for c in candidates:
        lower = c["asset_name"].lower()
        if "x64" in lower and "setup" in lower:
            return c
    return candidates[0]


async def _fetch_text_with_proxy_fallback(
    url: str,
    proxy_url: Optional[str],
    headers: Optional[dict[str, str]] = None,
    timeout: float = 10.0,
) -> tuple[str, bool]:
    req_headers = {"User-Agent": "Liuruyan-Desktop-App"}
    if headers:
        req_headers.update(headers)
    attempts: list[tuple[Optional[str], bool]] = []
    if proxy_url:
        attempts.append((proxy_url, True))
    attempts.append((None, False))

    last_exc: Optional[Exception] = None
    for p_url, via_proxy in attempts:
        try:
            async with httpx.AsyncClient(
                proxy=p_url,
                timeout=httpx.Timeout(timeout, connect=6.0),
                follow_redirects=True,
                trust_env=False,
            ) as client:
                resp = await client.get(url, headers=req_headers)
                resp.raise_for_status()
                return resp.text, via_proxy
        except httpx.HTTPStatusError as exc:
            # 403 限流时继续尝试下一路线（如直连）
            last_exc = exc
            if exc.response is not None and exc.response.status_code == 404:
                raise
            continue
        except Exception as exc:
            last_exc = exc
            continue
    assert last_exc is not None
    raise last_exc


async def _fetch_releases_via_web_fallback(proxy_url: Optional[str]) -> tuple[list[dict[str, Any]], bool]:
    """当 api.github.com 遇到共享代理 IP 403 限流时，无缝切换至无速率限制的 GitHub Web 源。"""
    atom_text, via_proxy = await _fetch_text_with_proxy_fallback(GITHUB_RELEASES_ATOM, proxy_url)
    releases = _parse_atom_releases(atom_text)

    latest_tag = ""
    try:
        latest_json_text, vp = await _fetch_text_with_proxy_fallback(
            GITHUB_LATEST_JSON,
            proxy_url,
            headers={"Accept": "application/json"},
        )
        via_proxy = via_proxy or vp
        latest_data = json.loads(latest_json_text)
        latest_tag = str(latest_data.get("tag_name") or "").strip()
    except Exception:
        if releases:
            latest_tag = releases[0].get("tag") or f"v{releases[0]['version']}"

    if not releases and latest_tag:
        ver = latest_tag.lstrip("vV")
        releases = [
            {
                "tag": latest_tag,
                "version": ver,
                "name": f"v{ver}",
                "notes": "",
                "published_at": "",
                "html_url": f"{GITHUB_RELEASES_HTML}/tag/{latest_tag}",
                "download_url": "",
                "asset_name": None,
                "asset_size": None,
                "sha256": None,
                "prerelease": False,
            }
        ]

    # 拉取最新正式版的 expanded_assets，获取精准 .exe 直链与官方 SHA-256 摘要
    target_rel = next((r for r in releases if not r["prerelease"]), releases[0] if releases else None)
    if target_rel:
        tag_for_assets = target_rel.get("tag") or f"v{target_rel['version']}"
        try:
            assets_html, vp = await _fetch_text_with_proxy_fallback(
                f"{GITHUB_RELEASES_HTML}/expanded_assets/{urllib.parse.quote(tag_for_assets)}",
                proxy_url,
            )
            via_proxy = via_proxy or vp
            exe_info = _parse_expanded_assets_exe(assets_html)
            if exe_info:
                # 网页只提供取整后的容量，不能当作安装包精确字节数。
                exe_info.pop("asset_size", None)
                target_rel.update(exe_info)
        except Exception as exc:
            logger.debug("expanded_assets fetch skipped: %s", exc)

    # 移除内部辅助字段 tag
    for r in releases:
        r.pop("tag", None)
    return releases, via_proxy


async def check_github_releases(current_version: Optional[str] = None) -> dict[str, Any]:
    """查询 GitHub Releases 最新版本与历史版本列表，并检查本地缓存就绪状态。"""
    updates_dir = get_updates_dir()

    # 若传入当前已运行版本，异步清理 <= current_version 的历史安装包
    if current_version:
        await asyncio.to_thread(_cleanup_old_installers_sync, updates_dir, None, current_version)

    proxy_url = await detect_proxy_url()
    via_proxy = False
    releases: list[dict[str, Any]] = []

    try:
        raw_list, via_proxy = await _fetch_github_json(f"{GITHUB_RELEASES_API}?per_page=8", proxy_url)
        if isinstance(raw_list, list):
            for rel in raw_list:
                if not isinstance(rel, dict) or rel.get("draft"):
                    continue
                summary = _serialize_release_summary(rel)
                if summary["version"]:
                    releases.append(summary)
    except httpx.HTTPStatusError as exc:
        code = exc.response.status_code if exc.response is not None else 500
        if code == 404:
            return {
                "success": False,
                "is_private_or_404": True,
                "message": "未在 GitHub 检索到公开发布的 Release。",
            }
        # 403 / 429 常见于共享代理出口 IP 触达 GitHub REST API 限流，无缝切换无速率限制 Web 源
        logger.info("GitHub REST API returned HTTP %s, falling back to web release feed", code)
        try:
            releases, via_proxy = await _fetch_releases_via_web_fallback(proxy_url)
        except Exception as fb_exc:
            logger.warning("web release feed fallback failed: %s", fb_exc)
            return {
                "success": False,
                "is_private_or_404": False,
                "message": f"GitHub API 请求失败 (HTTP {code})",
            }
    except Exception as exc:
        logger.info("GitHub REST API unavailable (%s), falling back to web release feed", exc)
        try:
            releases, via_proxy = await _fetch_releases_via_web_fallback(proxy_url)
        except Exception as fb_exc:
            logger.warning("check_update failed: %s (fallback: %s)", exc, fb_exc)
            return {
                "success": False,
                "is_private_or_404": False,
                "message": f"网络连接受限: {exc}",
            }

    # 优先选正式版（非 prerelease）
    stable_releases = [r for r in releases if not r["prerelease"]]
    latest = stable_releases[0] if stable_releases else (releases[0] if releases else None)

    if not latest:
        return {
            "success": False,
            "is_private_or_404": True,
            "message": "未在 GitHub 检索到公开发布的正式版本。",
        }

    cached = None
    if latest["download_url"]:
        cached = await asyncio.to_thread(
            _check_cached_installer_sync,
            updates_dir,
            latest["version"],
            latest.get("asset_name"),
            latest.get("asset_size"),
            latest.get("sha256"),
        )

    return {
        "success": True,
        "latest_version": latest["version"],
        "release_name": latest["name"],
        "release_notes": latest["notes"],
        "published_at": latest["published_at"],
        "download_url": latest["download_url"],
        "html_url": latest["html_url"],
        "asset_name": latest.get("asset_name"),
        "asset_size": latest.get("asset_size"),
        "sha256": latest.get("sha256"),
        "via_proxy": via_proxy,
        "cached_ready": bool(cached),
        "cached_installer_path": cached["path"] if cached else None,
        "cached_sha256_verified": bool(cached["sha256_verified"]) if cached else False,
        "recent_releases": stable_releases[:6] if stable_releases else releases[:6],
        "is_private_or_404": False,
        "message": "检测成功",
    }


@dataclass
class DownloadState:
    state: str = "idle"  # idle | downloading | verifying | ready | error | cancelled
    version: str = ""
    asset_name: str = ""
    downloaded_bytes: int = 0
    total_bytes: int = 0
    percent: float = 0.0
    speed_bps: float = 0.0
    eta_seconds: Optional[int] = None
    route: Optional[str] = None  # proxy | direct | mirror | cache
    installer_path: Optional[str] = None
    sha256_expected: Optional[str] = None
    sha256_actual: Optional[str] = None
    sha256_verified: bool = False
    error: Optional[str] = None
    started_at: Optional[float] = None
    finished_at: Optional[float] = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "state": self.state,
            "version": self.version,
            "asset_name": self.asset_name,
            "downloaded_bytes": self.downloaded_bytes,
            "total_bytes": self.total_bytes,
            "percent": round(self.percent, 1),
            "speed_bps": round(self.speed_bps, 1),
            "eta_seconds": self.eta_seconds,
            "route": self.route,
            "installer_path": self.installer_path,
            "sha256_expected": self.sha256_expected,
            "sha256_actual": self.sha256_actual,
            "sha256_verified": self.sha256_verified,
            "error": self.error,
        }


class UpdateDownloadManager:
    """进程内单例下载管理器：支持并发幂等、断点续传、取消、速率统计与 SHA-256 校验。"""

    def __init__(self) -> None:
        self._state = DownloadState()
        self._task: Optional[asyncio.Task[None]] = None
        self._cancel_event = asyncio.Event()
        self._lock = asyncio.Lock()

    def get_status(self) -> dict[str, Any]:
        return self._state.to_dict()

    async def cancel(self) -> dict[str, Any]:
        async with self._lock:
            self._cancel_event.set()
            task = self._task
        if task and not task.done():
            try:
                await asyncio.wait_for(task, timeout=3.0)
            except asyncio.TimeoutError:
                task.cancel()
            except Exception:
                pass
        if self._state.state in ("downloading", "verifying"):
            self._state.state = "cancelled"
            self._state.speed_bps = 0.0
            self._state.eta_seconds = None
        return self._state.to_dict()

    async def start(
        self,
        *,
        version: str,
        download_url: str,
        asset_name: Optional[str] = None,
        expected_size: Optional[int] = None,
        expected_sha256: Optional[str] = None,
    ) -> dict[str, Any]:
        if not is_allowed_download_url(download_url):
            raise ValueError("仅允许从 GitHub 官方 Releases 域名下载更新安装包")

        norm_ver = (version or "").strip().lstrip("vV")
        if not norm_ver:
            raise ValueError("版本号不能为空")

        filename = sanitize_installer_filename(asset_name, norm_ver)
        norm_sha = normalize_sha256(expected_sha256)
        updates_dir = get_updates_dir()

        async with self._lock:
            # 同一版本已在下载或校验中：直接复用当前任务（幂等）
            if (
                self._task
                and not self._task.done()
                and self._state.version == norm_ver
                and self._state.state in ("downloading", "verifying")
            ):
                return self._state.to_dict()

            # 若其他旧版本任务仍在运行，先取消
            if self._task and not self._task.done():
                self._cancel_event.set()
                try:
                    await asyncio.wait_for(self._task, timeout=2.0)
                except Exception:
                    self._task.cancel()

            # 检查本地缓存命中
            cached = await asyncio.to_thread(
                _check_cached_installer_sync,
                updates_dir,
                norm_ver,
                filename,
                expected_size,
                norm_sha,
            )
            if cached:
                self._state = DownloadState(
                    state="ready",
                    version=norm_ver,
                    asset_name=filename,
                    downloaded_bytes=cached["size"],
                    total_bytes=cached["size"],
                    percent=100.0,
                    speed_bps=0.0,
                    eta_seconds=0,
                    route="cache",
                    installer_path=cached["path"],
                    sha256_expected=norm_sha,
                    sha256_actual=cached["sha256"],
                    sha256_verified=bool(cached["sha256_verified"]),
                    error=None,
                    started_at=time.monotonic(),
                    finished_at=time.monotonic(),
                )
                return self._state.to_dict()

            self._cancel_event = asyncio.Event()
            self._state = DownloadState(
                state="downloading",
                version=norm_ver,
                asset_name=filename,
                downloaded_bytes=0,
                total_bytes=expected_size or 0,
                percent=0.0,
                speed_bps=0.0,
                eta_seconds=None,
                route=None,
                installer_path=None,
                sha256_expected=norm_sha,
                sha256_actual=None,
                sha256_verified=False,
                error=None,
                started_at=time.monotonic(),
            )
            self._task = asyncio.create_task(
                self._run_download(
                    updates_dir=updates_dir,
                    version=norm_ver,
                    filename=filename,
                    download_url=download_url,
                    expected_size=expected_size,
                    expected_sha256=norm_sha,
                )
            )
            return self._state.to_dict()

    async def _run_download(
        self,
        *,
        updates_dir: Path,
        version: str,
        filename: str,
        download_url: str,
        expected_size: Optional[int],
        expected_sha256: Optional[str],
    ) -> None:
        try:
            await asyncio.to_thread(updates_dir.mkdir, parents=True, exist_ok=True)
        except OSError as exc:
            self._state.state = "error"
            self._state.error = f"无法创建更新目录: {exc}"
            return

        target_path = updates_dir / filename
        part_path = updates_dir / f"{filename}.part"

        proxy_url = await detect_proxy_url()
        candidates: list[tuple[str, Optional[str], str]] = []
        if proxy_url:
            candidates.append((download_url, proxy_url, "proxy"))
        candidates.append((download_url, None, "direct"))
        # 仅在持有官方 SHA-256 摘要时追加镜像兜底，杜绝未校验二进制风险
        if expected_sha256:
            for prefix in VERIFIED_MIRROR_PREFIXES:
                candidates.append((f"{prefix}{download_url}", None, "mirror"))

        last_error: Optional[str] = None

        for url, p_url, route in candidates:
            if self._cancel_event.is_set():
                self._state.state = "cancelled"
                self._state.speed_bps = 0.0
                self._state.eta_seconds = None
                return

            self._state.state = "downloading"
            self._state.route = route
            self._state.error = None

            try:
                completed, server_total = await self._stream_once(
                    url=url,
                    proxy_url=p_url,
                    part_path=part_path,
                    expected_size=expected_size,
                )
                if not completed:
                    # 被用户主动取消
                    self._state.state = "cancelled"
                    self._state.speed_bps = 0.0
                    self._state.eta_seconds = None
                    return

                # 下载完毕 → 进入完整性校验阶段
                self._state.state = "verifying"
                self._state.speed_bps = 0.0
                self._state.eta_seconds = 0
                self._state.percent = 100.0

                actual_sha, actual_size, is_pe = await asyncio.to_thread(
                    _compute_file_sha256_and_verify_pe, part_path
                )

                if not is_pe or actual_size < _MIN_INSTALLER_BYTES:
                    await asyncio.to_thread(part_path.unlink, missing_ok=True)
                    last_error = "下载产物不是有效的 Windows 安装程序，正在切换线路重试"
                    logger.warning("[updater] Invalid PE or tiny file via %s (size=%d)", route, actual_size)
                    continue

                # 优先以服务端真实 Content-Length 检测截断；仅当无服务端长度且未给 SHA-256 时才参考近似 expected_size
                if server_total and server_total > 0 and actual_size != server_total:
                    await asyncio.to_thread(part_path.unlink, missing_ok=True)
                    last_error = f"文件下载不完整（实收 {actual_size} 字节，预期 {server_total} 字节）"
                    logger.warning("[updater] Truncated download via %s: %s", route, last_error)
                    continue

                if expected_sha256 and actual_sha != expected_sha256:
                    await asyncio.to_thread(part_path.unlink, missing_ok=True)
                    last_error = "安装包 SHA-256 安全校验未通过，已自动丢弃并拦截"
                    logger.error(
                        "[updater] SHA-256 mismatch via %s: expected=%s actual=%s",
                        route,
                        expected_sha256,
                        actual_sha,
                    )
                    continue

                # 原子落盘并写入元数据
                def _finalize() -> None:
                    os.replace(part_path, target_path)
                    _meta_path_for(target_path).write_text(
                        json.dumps(
                            {
                                "version": version,
                                "size": actual_size,
                                "mtime_ns": target_path.stat().st_mtime_ns,
                                "sha256": actual_sha,
                                "sha256_verified": bool(expected_sha256),
                                "pe_valid": True,
                            },
                            ensure_ascii=False,
                        ),
                        encoding="utf-8",
                    )
                    _cleanup_old_installers_sync(updates_dir, keep_filename=filename)

                await asyncio.to_thread(_finalize)

                self._state.state = "ready"
                self._state.downloaded_bytes = actual_size
                self._state.total_bytes = actual_size
                self._state.percent = 100.0
                self._state.installer_path = str(target_path)
                self._state.sha256_actual = actual_sha
                self._state.sha256_verified = bool(expected_sha256)
                self._state.error = None
                self._state.finished_at = time.monotonic()
                return

            except asyncio.CancelledError:
                self._state.state = "cancelled"
                self._state.speed_bps = 0.0
                self._state.eta_seconds = None
                return
            except Exception as exc:
                last_error = str(exc)
                logger.warning("[updater] Download attempt failed via %s: %s", route, exc)
                continue

        self._state.state = "error"
        self._state.speed_bps = 0.0
        self._state.eta_seconds = None
        self._state.error = f"自动下载失败（{last_error or '网络连接中断'}），可点击重试或使用手动下载。"

    async def _stream_once(
        self,
        *,
        url: str,
        proxy_url: Optional[str],
        part_path: Path,
        expected_size: Optional[int],
    ) -> tuple[bool, Optional[int]]:
        """执行单次流式下载（支持 HTTP Range 断点续传）。返回 (是否完成, 服务端真实总字节数)。"""
        existing_size = 0
        if await asyncio.to_thread(part_path.is_file):
            try:
                existing_size = (await asyncio.to_thread(part_path.stat)).st_size
            except OSError:
                existing_size = 0

        if expected_size and expected_size > 0 and existing_size > expected_size + 1024 * 1024:
            await asyncio.to_thread(part_path.unlink, missing_ok=True)
            existing_size = 0

        headers = {"User-Agent": "Liuruyan-Desktop-App"}
        if existing_size > 0:
            headers["Range"] = f"bytes={existing_size}-"

        server_total: Optional[int] = None

        async with httpx.AsyncClient(
            proxy=proxy_url,
            timeout=httpx.Timeout(connect=12.0, read=45.0, write=30.0, pool=15.0),
            follow_redirects=True,
            trust_env=False,
        ) as client:
            async with client.stream("GET", url, headers=headers) as resp:
                # 若 Range 越界，清空分片从头下载一次
                if resp.status_code == 416 and existing_size > 0:
                    await asyncio.to_thread(part_path.unlink, missing_ok=True)
                    return await self._stream_once(
                        url=url,
                        proxy_url=proxy_url,
                        part_path=part_path,
                        expected_size=expected_size,
                    )

                resp.raise_for_status()

                is_partial = resp.status_code == 206 and existing_size > 0
                mode = "ab" if is_partial else "wb"
                downloaded = existing_size if is_partial else 0

                content_len = int(resp.headers.get("content-length") or 0)
                if is_partial and content_len > 0:
                    total = existing_size + content_len
                    server_total = total
                elif content_len > 0:
                    total = content_len
                    server_total = total
                else:
                    total = expected_size or 0

                self._state.downloaded_bytes = downloaded
                self._state.total_bytes = total
                if total > 0:
                    self._state.percent = min(99.9, (downloaded / total) * 100.0)

                last_tick = time.monotonic()
                bytes_since_tick = 0
                ewma_speed = 0.0

                fp = await asyncio.to_thread(open, part_path, mode)
                try:
                    async for chunk in resp.aiter_bytes(chunk_size=_DOWNLOAD_CHUNK_SIZE):
                        if self._cancel_event.is_set():
                            return False, server_total
                        if not chunk:
                            continue
                        await asyncio.to_thread(fp.write, chunk)
                        n = len(chunk)
                        downloaded += n
                        bytes_since_tick += n
                        self._state.downloaded_bytes = downloaded

                        now = time.monotonic()
                        dt = now - last_tick
                        if dt >= 0.25:
                            instant = bytes_since_tick / dt
                            ewma_speed = instant if ewma_speed <= 0 else (0.3 * instant + 0.7 * ewma_speed)
                            self._state.speed_bps = ewma_speed
                            if total > 0:
                                self._state.percent = min(99.9, (downloaded / total) * 100.0)
                                remain = max(0, total - downloaded)
                                self._state.eta_seconds = int(remain / ewma_speed) if ewma_speed > 1 else None
                            last_tick = now
                            bytes_since_tick = 0
                    await asyncio.to_thread(fp.flush)
                finally:
                    await asyncio.to_thread(fp.close)

        return True, server_total


# 模块级单例下载管理器（无跨会话业务逻辑，仅维护本机安装包下载进度）
_download_manager = UpdateDownloadManager()


def get_download_manager() -> UpdateDownloadManager:
    return _download_manager
