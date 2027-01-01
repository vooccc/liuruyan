# -*- coding: utf-8 -*-
"""自包含多源网页正文提取引擎（专供 web_extract 使用，零外部项目依赖）。

分层提取策略：
- 安全层：公网 URL 校验 + 逐跳重定向 SSRF 防护（兼容本机 TUN Fake-IP 198.18.0.0/15）+ 流式字节上限 + 编码自动识别。
- 质量校验层：统一识别微信验证页、Cloudflare/WAF 质询页、登录墙、JS 空壳与删文页，杜绝 HTTP 200 假成功。
- L1 专属适配器：微信公众号（js_content + 图文位置保留）、GitHub（Repo README / Issue / PR / Blob）、
  X/Twitter（fxtwitter/vxtwitter 公开 JSON，含长推文与 X Article）、B 站视频、小红书公开 SSR。
- L2 通用静态网页：Chrome 完整请求头 + trafilatura Markdown 提纯（保留表格/代码/标题，去导航评论）+ 结构化 HTML 兜底。
- L3 Jina Reader 兜底：对无登录墙的 JS/SPA 动态渲染页作为独立兜底层按需调用。
"""
from __future__ import annotations

import asyncio
import base64
import datetime
import html as html_lib
from html.parser import HTMLParser
import io
import ipaddress
import json
import logging
import os
import re
import socket
import uuid
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urljoin, urlparse, urlsplit

import requests

logger = logging.getLogger(__name__)

DEFAULT_RETURN_CHARS = 80_000
MAX_EXTRACT_CHARS = 500_000
DEFAULT_MAX_CHARS = DEFAULT_RETURN_CHARS
DEFAULT_TIMEOUT = 15
DEFAULT_MAX_BYTES = 8 * 1024 * 1024
DEFAULT_MAX_IMAGES = 30
MAX_INLINE_IMAGES = 4
MAX_INLINE_IMAGE_LONG_EDGE = 1600
MAX_INLINE_IMAGE_BYTES = 1_500_000
_MAX_GITHUB_ISSUE_COMMENTS = 30
_MAX_GITHUB_COMMENT_CHARS = 15_000
_TRAFILATURA_IMPORT_WARNED = False

_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

_BROWSER_HEADERS = {
    "User-Agent": _UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}

_FAKE_IP_BENCHMARK_NET = ipaddress.IPv4Network("198.18.0.0/15")
_CGNAT_NET = ipaddress.IPv4Network("100.64.0.0/10")

_BLOCKED_HOSTNAMES = frozenset({
    "localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
    "metadata.google.internal",
    "metadata.goog",
})

_LOGIN_WALL_DOMAINS: Dict[str, str] = {
    "linux.do": "linux.do 存在 Cloudflare 与登录保护",
    "zhihu.com": "知乎页面受登录墙与反爬限制",
    "zhuanlan.zhihu.com": "知乎专栏受登录墙与反爬限制",
    "feishu.cn": "飞书文档需要浏览器登录权限",
    "larksuite.com": "飞书/Lark 文档需要浏览器登录权限",
    "yuque.com": "语雀文档可能受登录态或访问权限限制",
    "zsxq.com": "知识星球内容需要登录权限",
    "wx.zsxq.com": "知识星球内容需要登录权限",
    "mp.weixin.qq.com": "微信公众号临时触发环境验证",
}

# 强反爬/验证/JS 拦截信号（用于短页或头部检测，避免误伤讨论反爬的长技术文章）
_STRONG_CHALLENGE_RE = re.compile(
    r"(?:wappoc_appmsgcaptcha|cf-browser-verification|challenge-platform|"
    r"checking your browser before accessing|attention required!\s*\|\s*cloudflare|"
    r"enable javascript and cookies to continue|please turn javascript on and reload|"
    r"you need to enable javascript to run this app|"
    r"当前环境异常.{0,30}(?:验证|继续访问)|完成安全验证|请完成安全验证)",
    re.I | re.S,
)

_SOFT_CHALLENGE_RE = re.compile(
    r"(?:just a moment\.\.\.|verify you are human|complete the security check|"
    r"环境异常|去验证|安全验证|访问过于频繁|请先登录查看|登录后查看全部|"
    r"please enable javascript|access denied|403 forbidden|429 too many requests|"
    r"验证码|人机验证|滑动验证)",
    re.I,
)

_WECHAT_DELETED_RE = re.compile(
    r"(?:该内容已被发布者删除|此内容因违规无法查看|该公众号已迁移|此内容发送失败无法查看)",
)

_SPA_PLACEHOLDER_RE = re.compile(
    r"^(?:loading(?:\.{0,3})|please wait(?:\.{0,3})|redirecting(?:\.{0,3})|"
    r"正在加载(?:\.{0,3}|…)?|加载中(?:\.{0,3}|…)?|请稍候(?:\.{0,3}|…)?|跳转中(?:\.{0,3}|…)?)$",
    re.I,
)

_SPA_ROOT_RE = re.compile(
    r"""(?:id\s*=\s*["'](?:root|app|__next|__nuxt|___gatsby|svelte|ember-application)["']|data-reactroot\b|ng-app\b)""",
    re.I,
)

_NOSCRIPT_JS_RE = re.compile(
    r"<noscript[^>]*>.*?(?:enable\s+javascript|requires?\s+javascript|javascript\s+(?:is\s+)?(?:disabled|required)|"
    r"开启\s*javascript|启用\s*javascript).*?</noscript>",
    re.I | re.S,
)

_HTML_BASE_HREF_RE = re.compile(r'<base[^>]+href\s*=\s*["\']([^"\']+)["\']', re.I)

_NOISE_IMG_RE = re.compile(
    r"(?:qrcode|wx_fmt=svg|res\.wx\.qq\.com|favicon|emoji|loading\.gif|"
    r"/avatar|/logo|spacer|blank\.gif|grey-placeholder|transparent\.png|"
    r"shields\.io|badgen\.net|badge\.svg|codecov\.io|coveralls\.io|"
    r"(?:^|[/_\-.?&])1x1(?:[/_\-.?&]|$))",
    re.I,
)

_BINARY_MIME_PREFIXES = (
    "video/",
    "audio/",
    "font/",
)

_RASTER_IMAGE_MIMES = frozenset({
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/webp",
    "image/gif",
    "image/bmp",
})

_DIRECT_IMAGE_EXT_RE = re.compile(r"\.(?:png|jpe?g|webp|gif|bmp)$", re.I)

_PLATFORM_REFERER_RULES: List[Tuple[Tuple[str, ...], str]] = [
    (("qpic.cn", "qlogo.cn", "weixin.qq.com"), "https://mp.weixin.qq.com/"),
    (("zhimg.com",), "https://www.zhihu.com/"),
    (("sinaimg.cn",), "https://weibo.com/"),
    (("xhscdn.com",), "https://www.xiaohongshu.com/"),
    (("byteimg.com", "toutiaoimg.com", "pstatp.com"), "https://www.toutiao.com/"),
    (("hdslb.com", "bilibili.com"), "https://www.bilibili.com/"),
    (("csdnimg.cn",), "https://blog.csdn.net/"),
    (("juejin.cn", "bytecdn.cn"), "https://juejin.cn/"),
    (("jianshu.io", "jianshu.com"), "https://www.jianshu.com/"),
    (("sspai.com",), "https://sspai.com/"),
    (("nlark.com",), "https://www.yuque.com/"),
    (("feishu.cn", "larksuite.com"), "https://www.feishu.cn/"),
]

_KNOWN_IMAGE_CDN_HOSTS = (
    "mmbiz.qpic.cn",
    "mmbiz.qlogo.cn",
    "pbs.twimg.com",
    "i0.hdslb.com",
    "i1.hdslb.com",
    "i2.hdslb.com",
    "pic1.zhimg.com",
    "pic2.zhimg.com",
    "pic3.zhimg.com",
    "pic4.zhimg.com",
    "picx.zhimg.com",
    "sns-webpic-qc.xhscdn.com",
)

_BINARY_MIMES = frozenset({
    "application/pdf",
    "application/zip",
    "application/gzip",
    "application/x-tar",
    "application/octet-stream",
    "application/msword",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
})

_PLAIN_TEXT_MIMES = frozenset({
    "text/plain",
    "text/markdown",
    "text/x-markdown",
    "text/csv",
    "application/json",
    "application/xml",
    "text/xml",
})


class UnsafeUrlError(ValueError):
    """目标 URL 命中 SSRF 或非法协议防护规则。"""


class ResponseTooLargeError(ValueError):
    """远端响应超过安全内存上限。"""


# ============================================================================
# 1. 公网 URL 校验、逐跳重定向 SSRF 防护与流式安全 HTTP GET
# ============================================================================

def _match_host(host: str, target: str) -> bool:
    h = (host or "").lower().rstrip(".")
    t = target.lower().rstrip(".")
    return h == t or h.endswith("." + t)


def _is_non_public_ip(
    ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address,
    *,
    allow_tun_fake_ip: bool = False,
) -> bool:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        ip_obj = ip_obj.ipv4_mapped
    if isinstance(ip_obj, ipaddress.IPv4Address):
        if allow_tun_fake_ip and ip_obj in _FAKE_IP_BENCHMARK_NET:
            return False
        if ip_obj in _CGNAT_NET:
            return True
    return bool(
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
        or not ip_obj.is_global
    )


def _try_parse_ip_literal(host: str) -> Optional[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    clean = host.strip().strip("[]")
    try:
        return ipaddress.ip_address(clean)
    except ValueError:
        pass
    try:
        packed = socket.inet_aton(clean)
        return ipaddress.IPv4Address(packed)
    except OSError:
        return None


def validate_public_http_url(url: str) -> Tuple[bool, str]:
    """校验 URL 为安全的公网 http(s) 地址，拦截回环/私网/云元数据/CGNAT，兼容本机 TUN Fake-IP。"""
    u = str(url or "").strip()
    if not u or "\x00" in u or any(ch in u for ch in ("\r", "\n")):
        return False, "无效的 URL"
    try:
        parsed = urlsplit(u)
    except ValueError:
        return False, "无法解析的 URL"

    if parsed.scheme.lower() not in ("http", "https"):
        return False, "仅允许 http:// 或 https:// 协议"
    if parsed.username or parsed.password:
        return False, "禁止在 URL 中携带凭据信息"

    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        return False, "URL 缺少主机名"
    if host in _BLOCKED_HOSTNAMES or host.endswith((".localhost", ".local", ".internal")):
        return False, "禁止访问本机或内网主机"

    lit_ip = _try_parse_ip_literal(host)
    if lit_ip is not None:
        if _is_non_public_ip(lit_ip, allow_tun_fake_ip=False):
            return False, f"禁止访问非公网 IP：{host}"
        return True, ""

    try:
        port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    except ValueError:
        return False, "无效端口"

    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        # 域名 DNS 暂不可达时交由请求层自然报错，兼容离线单测 Mock
        return True, ""
    except Exception:
        return False, "主机地址解析失败"

    # 域名（非字面 IP 且含点号）在本机 TUN Fake-IP 代理下会解析到 198.18.0.0/15，放行该虚拟段；
    # 仍严格拦截 loopback / RFC1918 私网 / 169.254 云元数据 / CGNAT / 未指定地址。
    allow_fake_ip = "." in host
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        ip_str = str(sockaddr[0]).split("%", 1)[0]
        try:
            addr = ipaddress.ip_address(ip_str)
        except ValueError:
            continue
        if _is_non_public_ip(addr, allow_tun_fake_ip=allow_fake_ip):
            return False, f"禁止访问解析到内网或本机的域名：{host}"

    return True, ""


def _read_response_bounded(resp: Any, max_bytes: int) -> bytes:
    """在内存上限内流式读取响应体，兼容真实 requests.Response 与测试替身对象。"""
    if isinstance(resp, requests.Response):
        buf = bytearray()
        try:
            for chunk in resp.iter_content(chunk_size=65536):
                if not chunk:
                    continue
                buf.extend(chunk)
                if len(buf) > max_bytes:
                    raise ResponseTooLargeError(f"响应体积超过 {max_bytes} 字节上限")
        finally:
            try:
                resp.close()
            except Exception:
                pass
        data = bytes(buf)
        resp._content = data
        resp._content_consumed = True
        return data

    raw = getattr(resp, "content", None)
    if isinstance(raw, (bytes, bytearray)):
        if len(raw) > max_bytes:
            raise ResponseTooLargeError(f"响应体积超过 {max_bytes} 字节上限")
        return bytes(raw)
    txt = getattr(resp, "text", None)
    if isinstance(txt, str):
        raw_b = txt.encode("utf-8", errors="replace")
        if len(raw_b) > max_bytes:
            raise ResponseTooLargeError(f"响应体积超过 {max_bytes} 字节上限")
        return raw_b
    return b""


def _decode_response_text(resp: Any, raw_bytes: bytes) -> str:
    """按 HTTP Content-Type -> HTML meta charset -> apparent_encoding -> utf-8 解码文本。"""
    if not raw_bytes:
        txt = getattr(resp, "text", None)
        return txt if isinstance(txt, str) else ""

    headers = getattr(resp, "headers", None) or {}
    ctype = str(headers.get("Content-Type") or headers.get("content-type") or "")
    m_hdr = re.search(r"charset\s*=\s*['\"]?([A-Za-z0-9._-]+)", ctype, re.I)
    if m_hdr:
        enc = m_hdr.group(1).strip()
        try:
            return raw_bytes.decode(enc, errors="replace")
        except LookupError:
            pass

    head_sample = raw_bytes[:4096].decode("ascii", errors="ignore")
    m_meta = re.search(
        r"<meta[^>]+charset\s*=\s*['\"]?\s*([A-Za-z0-9._-]+)",
        head_sample,
        re.I,
    )
    if m_meta:
        enc = m_meta.group(1).strip()
        try:
            return raw_bytes.decode(enc, errors="replace")
        except LookupError:
            pass

    apparent = getattr(resp, "apparent_encoding", None)
    if apparent:
        try:
            return raw_bytes.decode(apparent, errors="replace")
        except LookupError:
            pass

    return raw_bytes.decode("utf-8", errors="replace")


def safe_http_get(
    url: str,
    *,
    headers: Optional[Dict[str, str]] = None,
    timeout: float = DEFAULT_TIMEOUT,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_redirects: int = 5,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Tuple[Any, str, bytes]:
    """带公网校验、逐跳重定向校验与流式大小限制的同步 HTTP GET。

    返回 (response, final_url, raw_bytes)。
    """
    caller = get_fn or requests.get
    cur_url = str(url or "").strip()

    for _ in range(max_redirects + 1):
        ok, err = validate_public_http_url(cur_url)
        if not ok:
            raise UnsafeUrlError(err)

        resp = caller(
            cur_url,
            headers=headers,
            timeout=timeout,
            allow_redirects=False,
            stream=True,
        )
        status = int(getattr(resp, "status_code", 0) or 0)
        resp_headers = getattr(resp, "headers", None) or {}
        loc = resp_headers.get("Location") or resp_headers.get("location") or ""
        if status in (301, 302, 303, 307, 308) and loc:
            if hasattr(resp, "close"):
                try:
                    resp.close()
                except Exception:
                    pass
            cur_url = urljoin(cur_url, str(loc).strip())
            continue

        raw_bytes = _read_response_bounded(resp, max_bytes)
        final_u = str(getattr(resp, "url", "") or "").strip() or cur_url
        return resp, final_u, raw_bytes

    raise UnsafeUrlError("重定向次数过多")


# ============================================================================
# 2. 平台识别与统一内容有效性校验（杜绝假成功）
# ============================================================================

def detect_url_source(url: str) -> Dict[str, Any]:
    """根据 URL 域名识别平台类型与登录墙风险。"""
    u = (url or "").strip()
    try:
        host = (urlparse(u).hostname or "").strip().lower().rstrip(".")
    except Exception:
        host = ""
    if host.startswith("www."):
        host = host[4:]

    if host == "mp.weixin.qq.com":
        return {"adapter": "wechat", "label": "微信公众号", "login_wall_likely": False}
    if _match_host(host, "xiaohongshu.com") or _match_host(host, "xhslink.com"):
        return {"adapter": "xiaohongshu", "label": "小红书", "login_wall_likely": False}
    if host in ("x.com", "twitter.com", "mobile.twitter.com", "fxtwitter.com", "vxtwitter.com") or host.endswith(".x.com"):
        return {"adapter": "x", "label": "X / Twitter", "login_wall_likely": False}
    if host == "github.com":
        return {"adapter": "github", "label": "GitHub", "login_wall_likely": False}
    if _match_host(host, "bilibili.com") or host == "b23.tv":
        return {"adapter": "bilibili", "label": "B站", "login_wall_likely": False}
    for dom in ("linux.do", "zhihu.com", "feishu.cn", "larksuite.com", "yuque.com", "zsxq.com"):
        if _match_host(host, dom):
            return {"adapter": "web", "label": dom, "login_wall_likely": True}
    return {"adapter": "web", "label": host or "网页", "login_wall_likely": False}


def _login_wall_reason(host: str) -> str:
    h = (host or "").lower().rstrip(".")
    if h.startswith("www."):
        h = h[4:]
    for dom, reason in _LOGIN_WALL_DOMAINS.items():
        if _match_host(h, dom):
            return reason
    return ""


def classify_validation_failure(
    url: str,
    content: str,
    *,
    title: str = "",
    adapter: str = "",
    has_images: bool = False,
) -> Tuple[bool, str, str]:
    """校验提取结果是否为真实有效正文，返回 (is_valid, reason, failure_kind)。

    failure_kind 枚举：
    - ""           通过校验
    - "deleted"    文章已删除/违规
    - "antibot"    微信验证页、Cloudflare/WAF 或人机验证
    - "login_wall" 已知登录墙站点拦截
    - "spa_shell"  非登录墙页面正文过短/空壳（适合 Jina/云端渲染兜底）
    """
    text = (content or "").strip()
    title_s = (title or "").strip()
    host = ""
    try:
        host = (urlparse(url).hostname or "").lower()
    except Exception:
        host = ""

    known = _login_wall_reason(host)

    if not text and not has_images:
        if known:
            return False, f"{known}（空响应）", "login_wall"
        return False, "未能提取到正文内容（空响应）", "spa_shell"

    # 微信公众号专项校验：即使来自云端提取后端，也拦截验证页/删文页
    if host == "mp.weixin.qq.com":
        if _WECHAT_DELETED_RE.search(text[:1000]):
            return False, "该微信公众号文章已被删除或因违规无法查看", "deleted"
        if len(text) < 800 and (
            "环境异常" in text
            or "去验证" in text
            or "wappoc_appmsgcaptcha" in text
            or "完成验证后即可继续访问" in text
        ):
            return False, "微信公众号返回了环境安全验证页，未获取到正文", "antibot"

    # 强反爬/验证特征（限制在较短页面上触发，避免误伤讨论反爬的长文）
    if len(text) < 2500 and _STRONG_CHALLENGE_RE.search(text[:2000]):
        if "javascript" in text[:2000].lower() and "cloudflare" not in text[:2000].lower() and not known:
            return False, "目标页面需要 JavaScript 渲染才能显示正文", "spa_shell"
        return False, known or "目标页面返回了反爬或安全验证页，未获取到正文", ("login_wall" if known else "antibot")

    # 软反爬/登录墙特征（仅在页面明显过短时触发）
    if len(text) < 800:
        probe = f"{title_s}\n{text}"
        if _SOFT_CHALLENGE_RE.search(probe):
            if known:
                return False, known, "login_wall"
            return False, "目标页面疑似反爬、人机验证或登录拦截页", "antibot"

    # 结构化平台（推文/B站视频/GitHub/纯文本/已确认无脚本的短静态页）允许较短正文；其余过短视为 JS 空壳
    if adapter == "static_short":
        min_chars = 3
    elif adapter in ("x", "bilibili", "github", "plain_text"):
        min_chars = 10
    else:
        min_chars = 40
    if _SPA_PLACEHOLDER_RE.fullmatch(text):
        if known:
            return False, f"{known}（占位文本）", "login_wall"
        return False, f"页面仅返回占位加载文本（{text!r}），需要动态渲染", "spa_shell"
    if len(text) < min_chars and not has_images:
        if known:
            return False, f"{known}，仅提取到 {len(text)} 字符", "login_wall"
        return False, f"提取内容过短（仅 {len(text)} 字符），页面可能是动态渲染或受访问限制", "spa_shell"

    return True, "", ""


def validate_extracted_content(
    url: str,
    content: str,
    *,
    title: str = "",
    adapter: str = "",
    has_images: bool = False,
) -> Tuple[bool, str]:
    """校验提取结果是否为真实有效正文，拦截验证页、反爬页、登录墙和空壳。

    同时供本地提取器与云端提取后端（Tavily / Exa / Firecrawl / Jina）复用。
    """
    ok, reason, _ = classify_validation_failure(
        url,
        content,
        title=title,
        adapter=adapter,
        has_images=has_images,
    )
    return ok, reason


# ============================================================================
# 3. HTML 解析与清理工具
# ============================================================================

def _extract_html_title(raw_html: str) -> str:
    for pat in (
        r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)["\']',
        r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+property=["\']og:title["\']',
        r'<h1[^>]*id=["\']activity-name["\'][^>]*>(.*?)</h1>',
        r"<title[^>]*>(.*?)</title>",
    ):
        m = re.search(pat, raw_html, flags=re.S | re.I)
        if m:
            txt = re.sub(r"<[^>]+>", "", m.group(1))
            txt = html_lib.unescape(re.sub(r"\s+", " ", txt)).strip()
            if txt:
                return txt
    return ""


def _extract_meta_author(raw_html: str) -> str:
    for pat in (
        r'<meta[^>]+(?:name|property)=["\'](?:author|og:article:author|article:author)["\'][^>]+content=["\']([^"\']+)["\']',
        r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:name|property)=["\'](?:author|og:article:author|article:author)["\']',
    ):
        m = re.search(pat, raw_html, flags=re.S | re.I)
        if m:
            txt = html_lib.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip()
            if txt and len(txt) <= 80:
                return txt
    return ""


def _effective_base_url(raw_html: str, page_url: str) -> str:
    """结合 HTML <base href> 计算准确的相对链接基准 URL。"""
    m = _HTML_BASE_HREF_RE.search(raw_html[:8192])
    if m:
        href = html_lib.unescape(m.group(1)).strip()
        if href:
            try:
                return urljoin(page_url, href)
            except Exception:
                pass
    return page_url


def _resolve_markdown_links(md_text: str, base_url: str) -> str:
    """按 RFC 3986 标准用 urljoin(base_url, href) 修复 Markdown 链接中的相对路径。

    解决 trafilatura 传入 url= 时错误以站点根目录拼接相对路径（丢失中间目录如 /3/library/）的问题。
    """
    if not md_text or not base_url:
        return md_text

    def _repl(m: re.Match) -> str:
        prefix = m.group(1)  # "" 或 "!"（图片留给 _extract_markdown_images 或一同补全）
        label = m.group(2)
        raw_href = (m.group(3) or "").strip()
        title_part = m.group(4) or ""
        if not raw_href:
            return m.group(0)
        href = raw_href.strip("<>")
        low = href.lower()
        if low.startswith(("http://", "https://", "mailto:", "tel:", "data:", "javascript:")):
            return m.group(0)
        resolved = urljoin(base_url, href)
        return f"{prefix}[{label}]({resolved}{title_part})"

    return re.sub(
        r'(!?)\[([^\]]*)\]\(([^)\s]+)(\s+"[^"]*")?\)',
        _repl,
        md_text,
    )


def _looks_like_js_spa_shell(raw_html: str, extracted_text: str) -> bool:
    """判断短页面是否为真正的 JS/SPA 动态空壳，而非本身很短的静态网页（如 'Open on Monday.'）。"""
    text = (extracted_text or "").strip()
    if not text:
        return True
    if _SPA_PLACEHOLDER_RE.fullmatch(text):
        return True
    if _NOSCRIPT_JS_RE.search(raw_html):
        return True
    script_count = len(re.findall(r"<script\b", raw_html, re.I))
    if script_count == 0:
        # 没有任何 <script> 标签的短静态页，不是 JS/SPA 动态渲染空壳
        return False
    if _SPA_ROOT_RE.search(raw_html):
        return True
    # 存在多个外部/打包脚本且几乎没有正文文本时才判为 SPA 空壳
    has_bundle_script = bool(re.search(r"<script[^>]+src\s*=", raw_html, re.I))
    if has_bundle_script and script_count >= 2 and len(text) < 25:
        return True
    return False


_STRUCTURED_DROP_TAGS = frozenset({
    "script", "style", "nav", "header", "footer", "form",
    "noscript", "svg", "iframe", "button", "template",
})

_STRUCTURED_DROP_CLASS_RE = re.compile(
    r"(?:^|\s)(?:headerlink|sphinxsidebar|site-sidebar|nav-sidebar|left-sidebar|right-sidebar|toc-sidebar|"
    r"related|breadcrumb|breadcrumbs|copybtn|copy-button|edit-this-page|nav-footer|site-nav)(?:\s|$)",
    re.I,
)

_CODE_LANG_CLASS_RE = re.compile(
    r"(?:highlight|language|lang)-([A-Za-z0-9_+#.-]+)",
    re.I,
)


def _find_main_content_node(raw_html: str) -> Any:
    """使用 lxml.html 定位主正文容器（<main> / [role=main] / <article> / 常见文档主容器）。"""
    try:
        from lxml import html as lhtml
    except Exception:
        return None
    try:
        doc = lhtml.fromstring(raw_html)
    except Exception:
        return None

    for xp in (
        '//main',
        '//*[@role="main"]',
        '//article',
        '//*[contains(concat(" ", normalize-space(@class), " "), " markdown-body ")]',
        '//*[contains(concat(" ", normalize-space(@class), " "), " rst-content ")]',
        '//*[contains(concat(" ", normalize-space(@class), " "), " md-content ")]',
    ):
        nodes = doc.xpath(xp)
        if nodes:
            # 若存在多个 article，优先选文本最长的那一个
            return max(nodes, key=lambda n: len((n.text_content() or "").strip()))
    return None


def _should_drop_dom_node(el: Any) -> bool:
    tag = str(getattr(el, "tag", "") or "").lower()
    if not isinstance(el.tag, str):
        return True  # Comment / ProcessingInstruction
    if tag in _STRUCTURED_DROP_TAGS:
        return True
    role = str(el.attrib.get("role") or "").strip().lower()
    if role in ("navigation", "banner", "contentinfo", "search", "complementary"):
        return True
    if str(el.attrib.get("aria-hidden") or "").strip().lower() == "true":
        return True
    cls = str(el.attrib.get("class") or "")
    if cls and _STRUCTURED_DROP_CLASS_RE.search(cls):
        return True
    # <aside> 位于主正文容器内且含代码/表格/说明框（如 Sphinx .. sidebar:: Hello World!）时保留，
    # 仅当无实质代码块且以广告/纯导航链接为主时剔除。
    if tag == "aside":
        if el.xpath(".//pre | .//table"):
            return False
        if re.search(r"\b(?:ad|ads|advert|promo|sponsor|share|social|related|toc|menu|nav)\b", cls, re.I):
            return True
        txt = (el.text_content() or "").strip()
        link_txt = "".join((a.text_content() or "").strip() for a in el.xpath(".//a"))
        if txt and len(link_txt) / max(len(txt), 1) > 0.7:
            return True
    return False


def _detect_pre_language(pre_el: Any) -> str:
    cur = pre_el
    for _ in range(3):
        if cur is None:
            break
        cls = str(getattr(cur, "attrib", {}).get("class") or "")
        m = _CODE_LANG_CLASS_RE.search(cls)
        if m:
            lang = m.group(1).lower()
            if lang not in ("default", "none", "text", "plain"):
                return "python" if lang in ("python3", "pycon", "py") else lang
        cur = cur.getparent()
    # 也检查 <pre><code class="language-...">
    for child in pre_el:
        if isinstance(child.tag, str) and child.tag.lower() == "code":
            cls = str(child.attrib.get("class") or "")
            m = _CODE_LANG_CLASS_RE.search(cls)
            if m:
                lang = m.group(1).lower()
                if lang not in ("default", "none", "text", "plain"):
                    return "python" if lang in ("python3", "pycon", "py") else lang
    return ""


def _trafilatura_dropped_code_blocks(main_node: Any, extracted_md: str) -> bool:
    """检查 trafilatura 是否丢弃了主正文容器中的实质性 <pre> 代码块。"""
    if main_node is None:
        return False
    norm_md = re.sub(r"\s+", " ", extracted_md or "")
    for pre in main_node.xpath(".//pre"):
        # 跳过被导航/侧栏包裹的 pre
        anc = pre
        dropped = False
        while anc is not None and anc is not main_node:
            if _should_drop_dom_node(anc):
                dropped = True
                break
            anc = anc.getparent()
        if dropped:
            continue
        code_txt = (pre.text_content() or "").strip()
        if len(code_txt) < 20:
            continue
        # 取前两段代表性代码片段做规范化比对（兼容 trafilatura 调整缩进/空行）
        norm_code = re.sub(r"\s+", " ", code_txt)
        probe_head = norm_code[:60].strip()
        probe_tail = norm_code[-40:].strip() if len(norm_code) > 60 else probe_head
        if probe_head and probe_head not in norm_md and probe_tail not in norm_md:
            return True
    return False


def _render_dom_table_markdown(table_el: Any, base_url: str) -> str:
    rows: List[List[str]] = []
    for tr in table_el.xpath(".//tr"):
        cells: List[str] = []
        for cell in tr.xpath("./th|./td"):
            txt = _render_dom_inline(cell, base_url)
            txt = re.sub(r"\s+", " ", txt).strip().replace("|", "\\|")
            cells.append(txt)
        if cells:
            rows.append(cells)
    if not rows:
        return ""
    col_n = max(len(r) for r in rows)
    norm_rows = [r + [""] * (col_n - len(r)) for r in rows]
    lines = [
        "| " + " | ".join(norm_rows[0]) + " |",
        "| " + " | ".join(["---"] * col_n) + " |",
    ]
    for r in norm_rows[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n".join(lines)


def _render_dom_inline(el: Any, base_url: str) -> str:
    parts: List[str] = []
    if el.text:
        parts.append(el.text)
    for child in el:
        if _should_drop_dom_node(child):
            if child.tail:
                parts.append(child.tail)
            continue
        tag = child.tag.lower()
        if tag == "br":
            parts.append("\n")
        elif tag == "code":
            code_s = (child.text_content() or "").strip()
            if code_s:
                fence = "``" if "`" in code_s else "`"
                parts.append(f"{fence}{code_s}{fence}")
        elif tag in ("strong", "b"):
            inner = _render_dom_inline(child, base_url).strip()
            if inner:
                parts.append(f"**{inner}**")
        elif tag in ("em", "i"):
            inner = _render_dom_inline(child, base_url).strip()
            if inner:
                parts.append(f"*{inner}*")
        elif tag == "a":
            href = (child.attrib.get("href") or "").strip()
            label = re.sub(r"\s+", " ", _render_dom_inline(child, base_url)).strip()
            if href and not href.lower().startswith("javascript:") and label:
                abs_href = urljoin(base_url, href)
                parts.append(f"[{label}]({abs_href})")
            elif label:
                parts.append(label)
        elif tag == "img":
            src = (child.attrib.get("data-src") or child.attrib.get("src") or "").strip()
            alt = (child.attrib.get("alt") or "").strip()
            if src and not src.lower().startswith("data:"):
                parts.append(f"![{alt}]({urljoin(base_url, src)})")
        else:
            parts.append(_render_dom_inline(child, base_url))
        if child.tail:
            parts.append(child.tail)
    return "".join(parts)


def _render_dom_block(el: Any, base_url: str, *, list_depth: int = 0) -> str:
    if _should_drop_dom_node(el):
        return ""
    tag = el.tag.lower()

    if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
        level = int(tag[1])
        txt = re.sub(r"\s+", " ", _render_dom_inline(el, base_url)).strip()
        return f"{'#' * level} {txt}" if txt else ""

    if tag == "pre":
        code_txt = (el.text_content() or "").strip("\r\n")
        if not code_txt.strip():
            return ""
        lang = _detect_pre_language(el)
        fence = "````" if "```" in code_txt else "```"
        return f"{fence}{lang}\n{code_txt}\n{fence}"

    if tag == "p":
        txt = re.sub(r"[ \t\r\f\v]+", " ", _render_dom_inline(el, base_url)).strip()
        return txt

    if tag == "hr":
        return "---"

    if tag == "table":
        return _render_dom_table_markdown(el, base_url)

    if tag == "blockquote":
        inner = _render_dom_children(el, base_url, list_depth=list_depth)
        if not inner:
            return ""
        return "\n".join(f"> {ln}" if ln.strip() else ">" for ln in inner.splitlines())

    if tag in ("ul", "ol"):
        items: List[str] = []
        indent = "  " * list_depth
        idx = 1
        for child in el:
            if not isinstance(child.tag, str) or child.tag.lower() != "li" or _should_drop_dom_node(child):
                continue
            marker = f"{idx}." if tag == "ol" else "-"
            idx += 1
            li_parts: List[str] = []
            # 列表项可能混排文本、段落、子列表或代码块
            has_block_child = any(
                isinstance(c.tag, str) and c.tag.lower() in ("p", "ul", "ol", "pre", "blockquote", "table", "div")
                for c in child
            )
            if not has_block_child:
                inline = re.sub(r"\s+", " ", _render_dom_inline(child, base_url)).strip()
                if inline:
                    items.append(f"{indent}{marker} {inline}")
            else:
                if (child.text or "").strip():
                    li_parts.append(re.sub(r"\s+", " ", child.text).strip())
                for c in child:
                    if _should_drop_dom_node(c):
                        continue
                    ctag = c.tag.lower()
                    if ctag in ("ul", "ol"):
                        sub = _render_dom_block(c, base_url, list_depth=list_depth + 1)
                        if sub:
                            li_parts.append("\n" + sub)
                    elif ctag in ("p", "pre", "blockquote", "table", "div", "section"):
                        blk = _render_dom_block(c, base_url, list_depth=list_depth + 1)
                        if blk:
                            li_parts.append(blk)
                    else:
                        inl = re.sub(r"\s+", " ", _render_dom_inline(c, base_url)).strip()
                        if inl:
                            li_parts.append(inl)
                    if (c.tail or "").strip():
                        li_parts.append(re.sub(r"\s+", " ", c.tail).strip())
                if li_parts:
                    first = li_parts[0].lstrip("\n")
                    rest = li_parts[1:]
                    entry = f"{indent}{marker} {first}"
                    for r_blk in rest:
                        if r_blk.startswith("\n"):
                            entry += r_blk
                        else:
                            entry += "\n" + "\n".join(
                                (f"{indent}  {ln}" if ln.strip() else "") for ln in r_blk.splitlines()
                            )
                    items.append(entry)
        return "\n".join(items)

    if tag == "dl":
        dl_parts: List[str] = []
        for child in el:
            if not isinstance(child.tag, str) or _should_drop_dom_node(child):
                continue
            ctag = child.tag.lower()
            if ctag == "dt":
                dt_txt = re.sub(r"\s+", " ", _render_dom_inline(child, base_url)).strip()
                if dt_txt:
                    dl_parts.append(f"**{dt_txt}**")
            elif ctag == "dd":
                dd_txt = _render_dom_children(child, base_url, list_depth=list_depth)
                if dd_txt:
                    dl_parts.append(dd_txt)
        return "\n\n".join(dl_parts)

    if tag == "img":
        src = (el.attrib.get("data-src") or el.attrib.get("src") or "").strip()
        alt = (el.attrib.get("alt") or "").strip()
        if src and not src.lower().startswith("data:"):
            return f"![{alt}]({urljoin(base_url, src)})"
        return ""

    return _render_dom_children(el, base_url, list_depth=list_depth)


def _render_dom_children(el: Any, base_url: str, *, list_depth: int = 0) -> str:
    blocks: List[str] = []
    inline_buf: List[str] = []

    def _flush_inline() -> None:
        if not inline_buf:
            return
        txt = re.sub(r"[ \t\r\f\v]+", " ", "".join(inline_buf)).strip()
        inline_buf.clear()
        if txt:
            blocks.append(txt)

    if el.text:
        inline_buf.append(el.text)
    for child in el:
        if _should_drop_dom_node(child):
            if child.tail:
                inline_buf.append(child.tail)
            continue
        ctag = child.tag.lower()
        if ctag in (
            "h1", "h2", "h3", "h4", "h5", "h6", "p", "pre", "ul", "ol",
            "dl", "table", "blockquote", "hr", "div", "section", "article", "main", "figure", "aside",
        ):
            _flush_inline()
            blk = _render_dom_block(child, base_url, list_depth=list_depth)
            if blk:
                blocks.append(blk)
        else:
            inline_buf.append(_render_dom_inline(child, base_url))
        if child.tail:
            inline_buf.append(child.tail)
    _flush_inline()
    return "\n\n".join(blocks)


def _extract_structured_main_markdown(main_node: Any, base_url: str) -> str:
    """将技术文档主容器保真转换为结构化 Markdown（完整保留代码块、表格、定义列表与准确相对链接）。"""
    if main_node is None:
        return ""
    md = _render_dom_block(main_node, base_url)
    md = re.sub(r"\n{3,}", "\n\n", md).strip()
    return md


def _extract_html_fallback(raw_html: str, max_chars: int = DEFAULT_MAX_CHARS) -> str:
    """结构化 HTML 正文兜底提取：剔除导航/脚本/样式/注释，保留段落与块级换行。"""
    cleaned = re.sub(r"<!--.*?-->", " ", raw_html, flags=re.S)
    cleaned = re.sub(
        r"<(script|style|nav|header|footer|aside|form|noscript|svg|iframe)[^>]*>.*?</\1>",
        " ",
        cleaned,
        flags=re.S | re.I,
    )
    m = re.search(r"<(article|main)[^>]*>(.*?)</\1>", cleaned, flags=re.S | re.I)
    scope = m.group(2) if m else cleaned

    # 先把常见块级标签转换成换行，避免表格/列表/段落全部糊成一行
    block_text = re.sub(
        r"</?(?:p|br|div|section|article|h[1-6]|li|tr|blockquote|pre|hr)[^>]*>",
        "\n",
        scope,
        flags=re.I,
    )
    block_text = re.sub(r"<[^>]+>", " ", block_text)
    block_text = html_lib.unescape(block_text)

    lines: List[str] = []
    for raw_ln in block_text.splitlines():
        ln = re.sub(r"[ \t\r\f\v]+", " ", raw_ln).strip()
        if ln:
            lines.append(ln)
    article = "\n\n".join(lines)
    article = re.sub(r"\n{3,}", "\n\n", article).strip()
    return article[:max_chars]


def _extract_markdown_images(
    md_text: str,
    base_url: str,
    *,
    max_images: int = DEFAULT_MAX_IMAGES,
) -> Tuple[str, List[Dict[str, str]]]:
    """清理 Markdown 中的 data:image 内联大串，收集规范化的正文图片 URL 列表。"""
    images: List[Dict[str, str]] = []
    seen: set[str] = set()

    def _repl(m: re.Match) -> str:
        alt = (m.group(1) or "").strip()
        raw_src = (m.group(2) or "").strip().strip("<>")
        if not raw_src or raw_src.lower().startswith("data:"):
            return ""
        abs_u = urljoin(base_url, raw_src)
        if not abs_u.startswith(("http://", "https://")):
            return ""
        if _NOISE_IMG_RE.search(abs_u):
            return ""
        if abs_u not in seen and len(images) < max_images:
            seen.add(abs_u)
            idx = len(images) + 1
            tag = f"[图{idx}]"
            images.append({"tag": tag, "url": abs_u, "alt": alt})
            return f"\n{tag}" + (f" ({alt})" if alt else "") + "\n"
        return ""

    cleaned = re.sub(r"!\[([^\]]*)\]\(([^)\s]+)(?:\s+\"[^\"]*\")?\)", _repl, md_text or "")
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned).strip()
    return cleaned, images


def _format_num_cn(n: Any) -> str:
    try:
        val = max(0, int(n or 0))
    except Exception:
        return "0"
    if val >= 10000:
        w = val / 10000.0
        return f"{int(w)}万" if abs(w - round(w)) < 0.05 else f"{w:.1f}万"
    return str(val)


def _build_success_result(
    *,
    url: str,
    final_url: str = "",
    title: str = "",
    author: str = "",
    published_at: str = "",
    content: str = "",
    images: Optional[List[Dict[str, str]]] = None,
    extractor: str = "local:web",
    max_chars: int = DEFAULT_MAX_CHARS,
    partial: bool = False,
    warnings: Optional[List[str]] = None,
) -> Dict[str, Any]:
    text = (content or "").strip()
    total_chars = len(text)
    cut_by_limit = total_chars > max_chars
    final_content = text[:max_chars] if cut_by_limit else text
    truncated = cut_by_limit or bool(partial)

    res: Dict[str, Any] = {
        "url": url,
        "content": final_content,
        "total_chars": total_chars,
        "truncated": truncated,
        "extractor": extractor,
        "success": True,
    }
    if partial:
        res["partial"] = True
    if warnings:
        res["warnings"] = list(warnings)
    if final_url and final_url != url:
        res["final_url"] = final_url
    if title:
        res["title"] = title[:200]
    if author:
        res["author"] = author[:120]
    if published_at:
        res["published_at"] = published_at[:64]
    if images:
        res["images"] = images[:DEFAULT_MAX_IMAGES]
    return res


def _build_error_result(
    url: str,
    error: str,
    *,
    extractor: str = "local",
    failure_kind: str = "",
) -> Dict[str, Any]:
    res: Dict[str, Any] = {
        "url": url,
        "error": error,
        "extractor": extractor,
        "success": False,
    }
    if failure_kind:
        res["failure_kind"] = failure_kind
    return res


# ============================================================================
# 4. L1 专属适配器：微信公众号 / GitHub / X / B站 / 小红书
# ============================================================================

class _WeChatContentParser(HTMLParser):
    """提取微信公众号 js_content 正文区域，保留段落、标题、代码块与懒加载图片位置。"""

    def __init__(self, max_images: int = DEFAULT_MAX_IMAGES) -> None:
        super().__init__()
        self.in_js_content = False
        self.div_depth = 0
        self.skip_depth = 0
        self.in_pre = False
        self.max_images = max_images
        self.chunks: List[str] = []
        self.images: List[Dict[str, str]] = []
        self._seen_img_urls: set[str] = set()

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        t = tag.lower()
        if not self.in_js_content:
            if attr_map.get("id") == "js_content":
                self.in_js_content = True
                self.div_depth = 1 if t == "div" else 0
            return

        if t == "div":
            self.div_depth += 1
        if t in ("script", "style", "noscript", "svg"):
            self.skip_depth += 1
            return
        if self.skip_depth > 0:
            return

        if t == "pre":
            self.in_pre = True
            self.chunks.append("\n```\n")
        elif t == "img":
            raw_url = (attr_map.get("data-src") or attr_map.get("src") or "").strip()
            if raw_url.startswith("//"):
                raw_url = "https:" + raw_url
            if (
                raw_url.startswith(("http://", "https://"))
                and not _NOISE_IMG_RE.search(raw_url)
                and raw_url not in self._seen_img_urls
                and len(self.images) < self.max_images
            ):
                self._seen_img_urls.add(raw_url)
                idx = len(self.images) + 1
                tag_str = f"[图{idx}]"
                alt = (attr_map.get("alt") or "").strip()
                self.images.append({"tag": tag_str, "url": raw_url, "alt": alt})
                self.chunks.append(f"\n{tag_str}\n")
        elif t in ("h1", "h2", "h3", "h4"):
            level = min(int(t[1]), 4)
            self.chunks.append(f"\n{'#' * level} ")
        elif t == "li":
            self.chunks.append("\n- ")
        elif t == "blockquote":
            self.chunks.append("\n> ")
        elif t in ("p", "br", "section", "tr"):
            self.chunks.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if not self.in_js_content:
            return
        t = tag.lower()
        if t in ("script", "style", "noscript", "svg") and self.skip_depth > 0:
            self.skip_depth -= 1
            return
        if t == "pre" and self.in_pre:
            self.in_pre = False
            self.chunks.append("\n```\n")
        elif t in ("p", "h1", "h2", "h3", "h4", "section", "blockquote", "li", "tr"):
            self.chunks.append("\n")
        if t == "div":
            self.div_depth -= 1
            if self.div_depth <= 0:
                self.in_js_content = False

    def handle_data(self, data: str) -> None:
        if not self.in_js_content or self.skip_depth > 0:
            return
        if self.in_pre:
            self.chunks.append(data)
        else:
            s = re.sub(r"[ \t\r\f\v]+", " ", data)
            if s.strip():
                self.chunks.append(s)


def _extract_wechat(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    try:
        resp, final_url, raw_bytes = safe_http_get(
            url,
            headers=_BROWSER_HEADERS,
            timeout=timeout,
            max_bytes=DEFAULT_MAX_BYTES,
            get_fn=get_fn,
        )
    except (UnsafeUrlError, ResponseTooLargeError) as e:
        fk = "security" if isinstance(e, UnsafeUrlError) else "binary"
        return _build_error_result(url, str(e), extractor="local:wechat", failure_kind=fk)
    except Exception as e:
        return _build_error_result(url, f"抓取公众号失败：{e}", extractor="local:wechat", failure_kind="network")

    status = int(getattr(resp, "status_code", 0) or 0)
    if status in (404, 410):
        return _build_error_result(url, f"公众号页面返回 HTTP {status}", extractor="local:wechat", failure_kind="http_404")
    if status != 200:
        fk = "antibot" if status in (401, 403, 429, 503) else "http_5xx"
        return _build_error_result(url, f"公众号页面返回 HTTP {status}", extractor="local:wechat", failure_kind=fk)

    raw_html = _decode_response_text(resp, raw_bytes)

    if _WECHAT_DELETED_RE.search(raw_html):
        return _build_error_result(url, "该公众号文章已被删除或因违规无法查看", extractor="local:wechat", failure_kind="deleted")
    if ("环境异常" in raw_html and "js_content" not in raw_html) or "wappoc_appmsgcaptcha" in raw_html:
        return _build_error_result(url, "微信公众号当前触发了环境安全验证，未能读取正文", extractor="local:wechat", failure_kind="antibot")

    title = _extract_html_title(raw_html)
    author = ""
    for pat in (
        r'<meta[^>]+property=["\']og:article:author["\'][^>]+content=["\']([^"\']+)["\']',
        r'<a[^>]*id=["\']js_name["\'][^>]*>(.*?)</a>',
        r'var\s+nickname\s*=\s*htmlDecode\("([^"]+)"\)',
    ):
        m = re.search(pat, raw_html, flags=re.S | re.I)
        if m:
            author = html_lib.unescape(re.sub(r"<[^>]+>", "", m.group(1))).strip()
            if author:
                break

    published_at = ""
    m_ct = re.search(r'\bvar\s+ct\s*=\s*["\']?(\d{10})["\']?', raw_html)
    if m_ct:
        try:
            dt = datetime.datetime.fromtimestamp(int(m_ct.group(1)))
            published_at = dt.strftime("%Y-%m-%d %H:%M")
        except Exception:
            pass

    parser = _WeChatContentParser()
    try:
        parser.feed(raw_html)
        parser.close()
    except Exception:
        pass

    _BARE_PREFIXES = {"#", "##", "###", "####", "-", ">"}
    raw_body = "".join(parser.chunks)
    lines: List[str] = []
    in_code = False
    for ln in raw_body.splitlines():
        if ln.strip() == "```":
            in_code = not in_code
            lines.append("```")
            continue
        if in_code:
            lines.append(ln.rstrip())
        else:
            s = re.sub(r"[ \t]+", " ", ln).strip()
            if not s:
                continue
            if lines and lines[-1] in _BARE_PREFIXES and s not in _BARE_PREFIXES:
                lines[-1] = f"{lines[-1]} {s}"
            else:
                lines.append(s)
    lines = [ln for ln in lines if ln not in _BARE_PREFIXES]
    body = "\n\n".join(lines) if not in_code else "\n".join(lines)
    # 整理多余空行（代码块内部除外：简单收敛 3 个以上换行）
    body = re.sub(r"\n{3,}", "\n\n", body).strip()

    if len(body) < 40 and not parser.images:
        body = _extract_html_fallback(raw_html, max_chars=max_chars)

    ok, reason, fk = classify_validation_failure(
        url,
        body,
        title=title,
        adapter="wechat",
        has_images=bool(parser.images),
    )
    if not ok:
        return _build_error_result(url, reason, extractor="local:wechat", failure_kind=fk)

    return _build_success_result(
        url=url,
        final_url=final_url,
        title=title,
        author=author,
        published_at=published_at,
        content=body,
        images=parser.images,
        extractor="local:wechat",
        max_chars=max_chars,
    )


def _github_headers() -> Dict[str, str]:
    headers = {
        "User-Agent": _UA,
        "Accept": "application/vnd.github+json",
    }
    tok = (os.environ.get("GITHUB_TOKEN") or "").strip()
    if tok:
        headers["Authorization"] = f"Bearer {tok}"
    return headers


def _extract_github(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Optional[Dict[str, Any]]:
    """命中 GitHub Repo / Issue / PR / Blob 时走 API/Raw 提取；其他路径或限流返回 None 降级通用网页。"""
    parsed = urlparse(url)
    segs = [s for s in parsed.path.split("/") if s]
    if len(segs) < 2:
        return None
    owner, repo = segs[0], segs[1]
    if owner.lower() in (
        "explore", "trending", "topics", "collections", "sponsors",
        "features", "pricing", "marketplace", "orgs", "settings", "search",
    ):
        return None
    if repo.endswith(".git"):
        repo = repo[:-4]

    gh_headers = _github_headers()

    # Case A: Issue / PR
    if len(segs) >= 4 and segs[2] in ("issues", "pull") and segs[3].isdigit():
        num = segs[3]
        kind_lbl = "PR" if segs[2] == "pull" else "Issue"
        try:
            r, _, raw_b = safe_http_get(
                f"https://api.github.com/repos/{owner}/{repo}/issues/{num}",
                headers=gh_headers,
                timeout=min(timeout, 12),
                max_bytes=4 * 1024 * 1024,
                get_fn=get_fn,
            )
            if int(getattr(r, "status_code", 0) or 0) != 200:
                return None
            issue = json.loads(_decode_response_text(r, raw_b))
            if not isinstance(issue, dict) or not issue.get("title"):
                return None
            author = str((issue.get("user") or {}).get("login") or "")
            state = str(issue.get("state") or "")
            declared_comments = int(issue.get("comments") or 0)
            labels = [
                str(lb.get("name") or "")
                for lb in (issue.get("labels") or [])
                if isinstance(lb, dict) and lb.get("name")
            ]
            parts = [
                f"仓库：{owner}/{repo} · {kind_lbl} #{num}（状态：{state}）"
                + (f" · 评论数：{declared_comments}" if declared_comments > 0 else "")
                + (f" · 标签：{', '.join(labels[:6])}" if labels else ""),
                str(issue.get("body") or "").strip(),
            ]

            partial = False
            warnings: List[str] = []
            try:
                rc, _, raw_cb = safe_http_get(
                    f"https://api.github.com/repos/{owner}/{repo}/issues/{num}/comments?per_page={_MAX_GITHUB_ISSUE_COMMENTS}",
                    headers=gh_headers,
                    timeout=min(timeout, 10),
                    max_bytes=4 * 1024 * 1024,
                    get_fn=get_fn,
                )
                c_status = int(getattr(rc, "status_code", 0) or 0)
                if c_status == 200:
                    comments = json.loads(_decode_response_text(rc, raw_cb))
                    if isinstance(comments, list):
                        shown = comments[:_MAX_GITHUB_ISSUE_COMMENTS]
                        if shown:
                            parts.append("## 讨论回复")
                        long_truncated_count = 0
                        for c in shown:
                            if not isinstance(c, dict):
                                continue
                            cu = str((c.get("user") or {}).get("login") or "anonymous")
                            cb = str(c.get("body") or "").strip()
                            if not cb:
                                continue
                            if len(cb) > _MAX_GITHUB_COMMENT_CHARS:
                                long_truncated_count += 1
                                cb = (
                                    cb[:_MAX_GITHUB_COMMENT_CHARS]
                                    + f"\n\n[...该条评论共 {len(cb)} 字符，已截断前 {_MAX_GITHUB_COMMENT_CHARS} 字符...]"
                                )
                            parts.append(f"### @{cu}\n{cb}")
                        total_c = max(declared_comments, len(comments))
                        if total_c > len(shown):
                            partial = True
                            warnings.append(
                                f"该 {kind_lbl} 共 {total_c} 条评论，当前仅提取前 {len(shown)} 条"
                            )
                        if long_truncated_count > 0:
                            partial = True
                            warnings.append(
                                f"其中 {long_truncated_count} 条超长评论已按单条 {_MAX_GITHUB_COMMENT_CHARS} 字符截断"
                            )
                elif declared_comments > 0:
                    partial = True
                    warnings.append(
                        f"{kind_lbl} 评论列表获取失败（HTTP {c_status}），当前仅包含主楼正文（共 {declared_comments} 条评论未拉取）"
                    )
            except Exception as ce:
                if declared_comments > 0:
                    partial = True
                    warnings.append(f"{kind_lbl} 评论列表获取异常（{ce}），当前仅包含主楼正文")

            if warnings:
                parts.append("> ⚠️ 内容不完整提示：" + "；".join(warnings))
            raw_md = "\n\n".join(p for p in parts if p)
            clean_md, images = _extract_markdown_images(raw_md, url)
            return _build_success_result(
                url=url,
                title=f"[{owner}/{repo} #{num}] {issue['title']}",
                author=author,
                published_at=str(issue.get("created_at") or ""),
                content=clean_md,
                images=images,
                extractor="local:github_issue",
                max_chars=max_chars,
                partial=partial,
                warnings=warnings or None,
            )
        except Exception:
            return None

    # Case B: Blob 单文件
    if len(segs) >= 5 and segs[2] == "blob":
        ref = segs[3]
        file_path = "/".join(segs[4:])
        raw_url = f"https://raw.githubusercontent.com/{owner}/{repo}/{ref}/{file_path}"
        try:
            r, _, raw_b = safe_http_get(
                raw_url,
                headers={"User-Agent": _UA},
                timeout=min(timeout, 12),
                max_bytes=4 * 1024 * 1024,
                get_fn=get_fn,
            )
            if int(getattr(r, "status_code", 0) or 0) == 200:
                txt = _decode_response_text(r, raw_b)
                if txt:
                    raw_base = raw_url.rsplit("/", 1)[0] + "/"
                    if file_path.lower().endswith((".md", ".markdown")):
                        txt, images = _extract_markdown_images(txt, raw_base)
                    else:
                        images = []
                    return _build_success_result(
                        url=url,
                        title=f"{owner}/{repo} · {segs[-1]}",
                        author=owner,
                        content=txt,
                        images=images,
                        extractor="local:github_blob",
                        max_chars=max_chars,
                    )
        except Exception:
            return None

    # Case C: 分支目录 / 子目录（/owner/repo/tree/<ref>[/<subpath...>]）
    if len(segs) >= 4 and segs[2] == "tree":
        try:
            # 优先支持普通单段分支名，若遇到含斜杠分支名（如 feat/v2/src）则做有限次切分探测
            split_candidates: List[Tuple[str, str]] = []
            if len(segs) == 4:
                split_candidates.append((segs[3], ""))
            else:
                max_split = min(len(segs), 7)
                for k in range(4, max_split):
                    split_candidates.append(("/".join(segs[3:k]), "/".join(segs[k:])))
                split_candidates.append(("/".join(segs[3:]), ""))

            matched_ref = ""
            matched_subpath = ""
            contents_payload: Any = None
            for cand_ref, cand_sub in split_candidates:
                api_path = f"/{cand_sub}" if cand_sub else ""
                r_dir, _, raw_dir = safe_http_get(
                    f"https://api.github.com/repos/{owner}/{repo}/contents{api_path}?ref={cand_ref}",
                    headers=gh_headers,
                    timeout=min(timeout, 12),
                    max_bytes=4 * 1024 * 1024,
                    get_fn=get_fn,
                )
                d_status = int(getattr(r_dir, "status_code", 0) or 0)
                if d_status == 200:
                    contents_payload = json.loads(_decode_response_text(r_dir, raw_dir))
                    matched_ref = cand_ref
                    matched_subpath = cand_sub
                    break
                if d_status != 404:
                    # 限流/5xx 时不伪造默认分支 README，交给通用网页抓取兜底
                    return None

            if contents_payload is None:
                return None

            # 目标路径指向单文件
            if isinstance(contents_payload, dict) and contents_payload.get("type") == "file":
                b64_c = str(contents_payload.get("content") or "")
                file_txt = base64.b64decode(b64_c).decode("utf-8", errors="replace").strip() if b64_c else ""
                if not file_txt and contents_payload.get("download_url"):
                    rf, _, raw_fb = safe_http_get(
                        str(contents_payload["download_url"]),
                        headers={"User-Agent": _UA},
                        timeout=min(timeout, 12),
                        max_bytes=4 * 1024 * 1024,
                        get_fn=get_fn,
                    )
                    if int(getattr(rf, "status_code", 0) or 0) == 200:
                        file_txt = _decode_response_text(rf, raw_fb)
                if file_txt:
                    return _build_success_result(
                        url=url,
                        title=f"{owner}/{repo} · {matched_subpath or matched_ref} ({matched_ref})",
                        author=owner,
                        content=file_txt,
                        extractor="local:github_tree",
                        max_chars=max_chars,
                    )
                return None

            if not isinstance(contents_payload, list):
                return None

            dirs_list = [e for e in contents_payload if isinstance(e, dict) and e.get("type") == "dir"]
            files_list = [e for e in contents_payload if isinstance(e, dict) and e.get("type") != "dir"]
            dirs_list.sort(key=lambda x: str(x.get("name") or "").lower())
            files_list.sort(key=lambda x: str(x.get("name") or "").lower())

            loc_desc = f"仓库：{owner}/{repo} · 分支：{matched_ref}" + (
                f" · 目录：{matched_subpath}" if matched_subpath else " · 根目录"
            )
            listing_lines = [loc_desc, "", "## 目录结构"]
            for d in dirs_list[:100]:
                listing_lines.append(f"- 📁 `{d.get('name')}/`")
            for f in files_list[:150]:
                sz = int(f.get("size") or 0)
                sz_str = f" ({sz:,} B)" if sz > 0 else ""
                listing_lines.append(f"- 📄 `{f.get('name')}`{sz_str}")

            partial = False
            warnings: List[str] = []
            if len(dirs_list) > 100 or len(files_list) > 150:
                partial = True
                warnings.append(f"目录包含 {len(dirs_list) + len(files_list)} 项，列表已省略尾部条目")

            # 若该目录（对应 matched_ref + matched_subpath）下本身存在 README，则拉取该目录的 README
            readme_entry = next(
                (
                    f for f in files_list
                    if str(f.get("name") or "").lower() in ("readme.md", "readme.markdown", "readme.rst", "readme.txt", "readme")
                ),
                None,
            )
            subdir_readme = ""
            if readme_entry:
                rm_url = str(readme_entry.get("download_url") or "").strip()
                rm_path = str(readme_entry.get("path") or "").strip()
                try:
                    if rm_url:
                        r_rm, _, raw_rm = safe_http_get(
                            rm_url,
                            headers={"User-Agent": _UA},
                            timeout=min(timeout, 12),
                            max_bytes=4 * 1024 * 1024,
                            get_fn=get_fn,
                        )
                        rm_status = int(getattr(r_rm, "status_code", 0) or 0)
                        if rm_status == 200:
                            subdir_readme = _decode_response_text(r_rm, raw_rm).strip()
                        else:
                            partial = True
                            warnings.append(f"该目录 README 获取失败（HTTP {rm_status}）")
                    elif rm_path:
                        r_rm, _, raw_rm = safe_http_get(
                            f"https://api.github.com/repos/{owner}/{repo}/contents/{rm_path}?ref={matched_ref}",
                            headers=gh_headers,
                            timeout=min(timeout, 12),
                            max_bytes=4 * 1024 * 1024,
                            get_fn=get_fn,
                        )
                        rm_status = int(getattr(r_rm, "status_code", 0) or 0)
                        if rm_status == 200:
                            rm_obj = json.loads(_decode_response_text(r_rm, raw_rm))
                            b64_c = str(rm_obj.get("content") or "")
                            if b64_c:
                                subdir_readme = base64.b64decode(b64_c).decode("utf-8", errors="replace").strip()
                        else:
                            partial = True
                            warnings.append(f"该目录 README 获取失败（HTTP {rm_status}）")
                except Exception as rme:
                    partial = True
                    warnings.append(f"该目录 README 获取异常（{rme}）")

            body_parts = ["\n".join(listing_lines)]
            if subdir_readme:
                body_parts.append(f"---\n\n{subdir_readme}")
            if warnings:
                body_parts.append("> ⚠️ 内容不完整提示：" + "；".join(warnings))

            raw_base = (
                f"https://raw.githubusercontent.com/{owner}/{repo}/{matched_ref}/{matched_subpath}/"
                if matched_subpath
                else f"https://raw.githubusercontent.com/{owner}/{repo}/{matched_ref}/"
            )
            clean_md, images = _extract_markdown_images("\n\n".join(body_parts), raw_base)
            title = (
                f"{owner}/{repo} · {matched_subpath} ({matched_ref})"
                if matched_subpath
                else f"{owner}/{repo} ({matched_ref})"
            )
            return _build_success_result(
                url=url,
                title=title,
                author=owner,
                content=clean_md,
                images=images,
                extractor="local:github_tree",
                max_chars=max_chars,
                partial=partial,
                warnings=warnings or None,
            )
        except Exception:
            return None

    # Case D: 仓库首页（/owner/repo）
    if len(segs) == 2:
        try:
            r_repo, _, raw_rb = safe_http_get(
                f"https://api.github.com/repos/{owner}/{repo}",
                headers=gh_headers,
                timeout=min(timeout, 12),
                max_bytes=2 * 1024 * 1024,
                get_fn=get_fn,
            )
            if int(getattr(r_repo, "status_code", 0) or 0) != 200:
                return None
            meta = json.loads(_decode_response_text(r_repo, raw_rb))
            if not isinstance(meta, dict) or not meta.get("full_name"):
                return None
            full_name = str(meta.get("full_name") or f"{owner}/{repo}")
            desc = str(meta.get("description") or "").strip()
            stars = int(meta.get("stargazers_count") or 0)
            forks = int(meta.get("forks_count") or 0)
            lang = str(meta.get("language") or "").strip()
            homepage = str(meta.get("homepage") or "").strip()
            default_branch = str(meta.get("default_branch") or "main").strip()
            topics = [str(t) for t in (meta.get("topics") or []) if str(t).strip()][:8]

            header_lines = [
                f"项目：{full_name}",
                f"数据：⭐ {stars:,} Stars · 🍴 {forks:,} Forks" + (f" · 语言：{lang}" if lang else ""),
                f"默认分支：{default_branch}",
            ]
            if desc:
                header_lines.append(f"简介：{desc}")
            if homepage:
                header_lines.append(f"官网：{homepage}")
            if topics:
                header_lines.append(f"主题：{', '.join(topics)}")

            readme_md = ""
            partial = False
            warnings: List[str] = []
            try:
                r_rm, _, raw_rm = safe_http_get(
                    f"https://api.github.com/repos/{owner}/{repo}/readme",
                    headers=gh_headers,
                    timeout=min(timeout, 12),
                    max_bytes=4 * 1024 * 1024,
                    get_fn=get_fn,
                )
                rm_status = int(getattr(r_rm, "status_code", 0) or 0)
                if rm_status == 200:
                    rm_obj = json.loads(_decode_response_text(r_rm, raw_rm))
                    b64_content = str(rm_obj.get("content") or "")
                    if b64_content:
                        readme_md = base64.b64decode(b64_content).decode("utf-8", errors="replace").strip()
                elif rm_status == 404:
                    header_lines.append("说明：该仓库未包含 README 文件。")
                else:
                    partial = True
                    warnings.append(f"仓库 README 获取失败（HTTP {rm_status}），当前仅返回仓库基础元信息")
            except Exception as rme:
                partial = True
                warnings.append(f"仓库 README 获取异常（{rme}），当前仅返回仓库基础元信息")

            raw_base = f"https://raw.githubusercontent.com/{owner}/{repo}/{default_branch}/"
            body_parts = ["\n".join(header_lines)]
            if readme_md:
                body_parts.append(f"---\n\n{readme_md}")
            if warnings:
                body_parts.append("> ⚠️ 内容不完整提示：" + "；".join(warnings))
            body_md = "\n\n".join(body_parts)
            clean_md, images = _extract_markdown_images(body_md, raw_base)
            title = f"{full_name}：{desc[:80]}" if desc else full_name
            return _build_success_result(
                url=url,
                title=title,
                author=owner,
                content=clean_md,
                images=images,
                extractor="local:github_repo",
                max_chars=max_chars,
                partial=partial,
                warnings=warnings or None,
            )
        except Exception:
            return None

    return None


_X_STATUS_RE = re.compile(
    r"https?://(?:(?:www|mobile)\.)?(?:x|twitter|fxtwitter|vxtwitter)\.com/([^/]+)/status/(\d+)",
    re.I,
)


def _extract_x_article_text(article: Dict[str, Any]) -> Tuple[str, str]:
    art_title = str(article.get("title") or "").strip()
    content_obj = article.get("content")
    blocks: List[str] = []
    if isinstance(content_obj, dict):
        for blk in (content_obj.get("blocks") or []):
            if not isinstance(blk, dict):
                continue
            txt = str(blk.get("text") or "").strip()
            if not txt:
                continue
            btype = str(blk.get("type") or "")
            if btype.startswith("header-"):
                blocks.append(f"## {txt}")
            elif btype in ("unordered-list-item", "ordered-list-item"):
                blocks.append(f"- {txt}")
            elif btype == "blockquote":
                blocks.append(f"> {txt}")
            else:
                blocks.append(txt)
    elif isinstance(content_obj, str):
        blocks.append(content_obj.strip())
    return art_title, "\n\n".join(blocks).strip()


def _extract_x(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    m = _X_STATUS_RE.match(url.strip())
    if not m:
        return _build_error_result(
            url,
            "暂仅支持直抓单条 X/Twitter 推文链接（含 /status/ID）",
            extractor="local:x",
        )
    user_seg = m.group(1)
    tweet_id = m.group(2)
    screen_for_api = "i" if user_seg.lower() == "i" else user_seg

    # 1. fxtwitter 公开 JSON
    tweet: Optional[Dict[str, Any]] = None
    try:
        r, _, raw_b = safe_http_get(
            f"https://api.fxtwitter.com/{screen_for_api}/status/{tweet_id}",
            headers={"User-Agent": _UA, "Accept": "application/json"},
            timeout=min(timeout, 12),
            max_bytes=4 * 1024 * 1024,
            get_fn=get_fn,
        )
        if int(getattr(r, "status_code", 0) or 0) == 200:
            data = json.loads(_decode_response_text(r, raw_b))
            if isinstance(data, dict) and isinstance(data.get("tweet"), dict):
                tweet = data["tweet"]
    except (UnsafeUrlError, ResponseTooLargeError) as e:
        return _build_error_result(url, str(e), extractor="local:x")
    except Exception:
        tweet = None

    if tweet:
        author_obj = tweet.get("author") or {}
        name = str(author_obj.get("name") or "").strip()
        screen = str(author_obj.get("screen_name") or user_seg).strip()
        author = f"{name} (@{screen})" if name and screen else (name or screen)
        text = str(tweet.get("text") or "").strip()

        article_title = ""
        article_body = ""
        if isinstance(tweet.get("article"), dict):
            article_title, article_body = _extract_x_article_text(tweet["article"])

        parts: List[str] = []
        if article_body:
            parts.append(article_body)
            if text and text not in article_body:
                parts.insert(0, text)
        elif text:
            parts.append(text)

        images: List[Dict[str, str]] = []

        def _collect_fx_media(media_obj: Any, target_parts: List[str]) -> None:
            if not isinstance(media_obj, dict):
                return
            for ph in (media_obj.get("photos") or []):
                if not isinstance(ph, dict):
                    continue
                img_u = str(ph.get("url") or "").strip()
                if img_u.startswith("http") and len(images) < DEFAULT_MAX_IMAGES:
                    idx = len(images) + 1
                    tag = f"[图{idx}]"
                    images.append({"tag": tag, "url": img_u, "alt": str(ph.get("altText") or "").strip()})
                    target_parts.append(tag)
            if not (media_obj.get("photos") or []):
                for vd in (media_obj.get("videos") or []):
                    if not isinstance(vd, dict):
                        continue
                    thumb = str(vd.get("thumbnail_url") or "").strip()
                    if thumb.startswith("http") and len(images) < DEFAULT_MAX_IMAGES:
                        idx = len(images) + 1
                        tag = f"[图{idx}]"
                        images.append({"tag": tag, "url": thumb, "alt": "视频封面"})
                        target_parts.append(tag)

        _collect_fx_media(tweet.get("media"), parts)

        quote = tweet.get("quote")
        if isinstance(quote, dict) and (quote.get("text") or quote.get("media")):
            qa = quote.get("author") or {}
            qname = str(qa.get("name") or qa.get("screen_name") or "").strip()
            qscreen = str(qa.get("screen_name") or "").strip()
            qhead = f"引用推文 · {qname}" + (f" (@{qscreen})" if qscreen else "")
            qtext = str(quote.get("text") or "").strip()
            qblock = [f"### {qhead}"]
            if qtext:
                qblock.append(qtext)
            _collect_fx_media(quote.get("media"), qblock)
            parts.append("\n\n".join(qblock))

        stat_bits = []
        for field, icon in (("likes", "👍"), ("retweets", "🔁"), ("replies", "💬"), ("views", "👁")):
            val = int(tweet.get(field) or 0)
            if val:
                stat_bits.append(f"{icon} {_format_num_cn(val)}")
        stat_line = " · ".join(stat_bits)
        created_at = str(tweet.get("created_at") or "").strip()

        first_line = next((ln.strip() for ln in (article_title or text).splitlines() if ln.strip()), "")
        title = article_title or (f"@{screen}：{first_line[:72]}" if first_line else f"X 推文 @{screen}")
        body = "\n\n".join(p for p in parts if p)
        if stat_line:
            body = f"【X 互动】{stat_line}\n\n{body}".strip()

        return _build_success_result(
            url=url,
            title=title,
            author=author,
            published_at=created_at,
            content=body,
            images=images,
            extractor="local:x",
            max_chars=max_chars,
        )

    # 2. vxtwitter 备选
    try:
        r2, _, raw_b2 = safe_http_get(
            f"https://api.vxtwitter.com/{screen_for_api}/status/{tweet_id}",
            headers={"User-Agent": _UA, "Accept": "application/json"},
            timeout=min(timeout, 10),
            max_bytes=4 * 1024 * 1024,
            get_fn=get_fn,
        )
        if int(getattr(r2, "status_code", 0) or 0) == 200:
            vd = json.loads(_decode_response_text(r2, raw_b2))
            if isinstance(vd, dict) and (vd.get("text") or vd.get("mediaURLs")):
                screen = str(vd.get("user_screen_name") or user_seg).strip()
                name = str(vd.get("user_name") or "").strip()
                author = f"{name} (@{screen})" if name and screen else (name or screen)
                text = str(vd.get("text") or "").strip()
                parts = [text] if text else []
                images = []
                for mu in (vd.get("mediaURLs") or []):
                    u_m = str(mu or "").strip()
                    if u_m.startswith("http") and not u_m.lower().endswith((".mp4", ".m3u8")) and len(images) < DEFAULT_MAX_IMAGES:
                        idx = len(images) + 1
                        tag = f"[图{idx}]"
                        images.append({"tag": tag, "url": u_m, "alt": ""})
                        parts.append(tag)
                first_line = next((ln.strip() for ln in text.splitlines() if ln.strip()), "")
                title = f"@{screen}：{first_line[:72]}" if first_line else f"X 推文 @{screen}"
                return _build_success_result(
                    url=url,
                    title=title,
                    author=author,
                    content="\n\n".join(parts),
                    images=images,
                    extractor="local:x",
                    max_chars=max_chars,
                )
    except Exception:
        pass

    return _build_error_result(url, "X/Twitter 推文抓取失败（可能受网络或访问限制）", extractor="local:x")


def _resolve_short_url(url: str, timeout: float = 8, get_fn: Optional[Callable[..., Any]] = None) -> str:
    try:
        _, final_url, _ = safe_http_get(
            url,
            headers={"User-Agent": _UA},
            timeout=min(timeout, 10),
            max_bytes=512 * 1024,
            get_fn=get_fn,
        )
        if final_url.startswith(("http://", "https://")):
            return final_url
    except Exception:
        pass
    return url


_BILI_BV_RE = re.compile(r"/(BV[0-9A-Za-z]{8,14})", re.I)
_BILI_AV_RE = re.compile(r"/av(\d+)", re.I)


def _extract_bilibili(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Optional[Dict[str, Any]]:
    target_url = url.strip()
    if _match_host(urlparse(target_url).hostname or "", "b23.tv"):
        target_url = _resolve_short_url(target_url, timeout=timeout, get_fn=get_fn)

    bvid = ""
    aid = ""
    m_bv = _BILI_BV_RE.search(target_url)
    if m_bv:
        bvid = m_bv.group(1)
    else:
        m_av = _BILI_AV_RE.search(target_url)
        if m_av:
            aid = m_av.group(1)
    if not bvid and not aid:
        return None  # 如 B 站专栏，交给通用网页抓取

    qs = f"bvid={bvid}" if bvid else f"aid={aid}"
    headers = {
        "User-Agent": _UA,
        "Referer": "https://www.bilibili.com/",
        "Accept": "application/json",
        "Cookie": f"buvid3={uuid.uuid4()}infoc",
    }
    try:
        r, _, raw_b = safe_http_get(
            f"https://api.bilibili.com/x/web-interface/view?{qs}",
            headers=headers,
            timeout=min(timeout, 12),
            max_bytes=2 * 1024 * 1024,
            get_fn=get_fn,
        )
        if int(getattr(r, "status_code", 0) or 0) != 200:
            return None
        payload = json.loads(_decode_response_text(r, raw_b))
        if payload.get("code") != 0 or not isinstance(payload.get("data"), dict):
            return None
        data = payload["data"]
    except (UnsafeUrlError, ResponseTooLargeError) as e:
        return _build_error_result(url, str(e), extractor="local:bilibili")
    except Exception:
        return None

    title = str(data.get("title") or "").strip()
    owner = data.get("owner") or {}
    author = str(owner.get("name") or "").strip()
    desc = str(data.get("desc") or "").strip()
    tname = str(data.get("tname") or "").strip()
    duration = int(data.get("duration") or 0)
    pubdate = int(data.get("pubdate") or 0)
    stat = data.get("stat") or {}
    dur_txt = f"{duration // 60}分{duration % 60:02d}秒" if duration > 0 else ""
    pub_txt = ""
    if pubdate > 0:
        try:
            pub_txt = datetime.datetime.fromtimestamp(pubdate).strftime("%Y-%m-%d")
        except Exception:
            pass
    stat_txt = (
        f"播放 {_format_num_cn(stat.get('view'))} · 点赞 {_format_num_cn(stat.get('like'))} · "
        f"投币 {_format_num_cn(stat.get('coin'))} · 收藏 {_format_num_cn(stat.get('favorite'))} · "
        f"评论 {_format_num_cn(stat.get('reply'))}"
    )

    parts = [
        f"UP主：{author}"
        + (f" · 分区：{tname}" if tname else "")
        + (f" · 时长：{dur_txt}" if dur_txt else "")
        + (f" · 发布：{pub_txt}" if pub_txt else ""),
        f"互动数据：{stat_txt}",
    ]
    images: List[Dict[str, str]] = []
    pic = str(data.get("pic") or "").strip()
    if pic.startswith("//"):
        pic = "https:" + pic
    elif pic.startswith("http://"):
        pic = "https://" + pic[len("http://"):]
    if pic.startswith("https://"):
        images.append({"tag": "[图1]", "url": pic, "alt": f"{title} 封面"})
        parts.append("[图1]")

    if desc and desc != "-":
        parts.append(f"## 视频简介\n{desc}")

    pages = data.get("pages") or []
    if isinstance(pages, list) and len(pages) > 1:
        p_lines = [
            f"- P{p.get('page')}: {p.get('part')} ({int(p.get('duration') or 0) // 60}m{int(p.get('duration') or 0) % 60:02d}s)"
            for p in pages[:30]
            if isinstance(p, dict) and p.get("part")
        ]
        if p_lines:
            parts.append("## 分 P 目录\n" + "\n".join(p_lines))

    return _build_success_result(
        url=url,
        final_url=target_url,
        title=title or f"B站视频 {bvid or aid}",
        author=author,
        published_at=pub_txt,
        content="\n\n".join(parts),
        images=images,
        extractor="local:bilibili",
        max_chars=max_chars,
    )


def _extract_xhs_initial_state(raw_html: str) -> Dict[str, Any]:
    m = re.search(r"window\.__INITIAL_STATE__\s*=\s*(\{.*?\})\s*</script>", raw_html, flags=re.S)
    if not m:
        return {}
    raw_js = m.group(1).replace(":undefined", ":null").replace(",undefined", ",null")
    try:
        state = json.loads(raw_js)
    except Exception:
        return {}
    note_map = ((state.get("note") or {}).get("noteDetailMap") or {})
    if not isinstance(note_map, dict):
        return {}
    for entry in note_map.values():
        note = (entry or {}).get("note") if isinstance(entry, dict) else None
        if not isinstance(note, dict):
            continue
        title = str(note.get("title") or "").strip()
        desc = str(note.get("desc") or "").strip()
        if not title and not desc:
            continue
        user = note.get("user") or {}
        author = str(user.get("nickname") or "").strip()
        imgs: List[str] = []
        for im in (note.get("imageList") or []):
            if not isinstance(im, dict):
                continue
            cand = str(im.get("urlDefault") or im.get("urlPre") or im.get("url") or "").strip()
            if cand.startswith("//"):
                cand = "https:" + cand
            elif cand.startswith("http://"):
                cand = "https://" + cand[len("http://"):]
            if cand.startswith("https://") and cand not in imgs:
                imgs.append(cand)
        return {"title": title, "author": author, "content": desc, "images": imgs}
    return {}


def _extract_xiaohongshu(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    target_url = url.strip()
    if _match_host(urlparse(target_url).hostname or "", "xhslink.com"):
        target_url = _resolve_short_url(target_url, timeout=timeout, get_fn=get_fn)

    try:
        r, final_url, raw_b = safe_http_get(
            target_url,
            headers=_BROWSER_HEADERS,
            timeout=min(timeout, 12),
            max_bytes=4 * 1024 * 1024,
            get_fn=get_fn,
        )
        if int(getattr(r, "status_code", 0) or 0) != 200:
            return _build_error_result(
                url,
                f"小红书页面返回 HTTP {getattr(r, 'status_code', 0)}（通常需要登录态）",
                extractor="local:xiaohongshu",
            )
        detail = _extract_xhs_initial_state(_decode_response_text(r, raw_b))
    except (UnsafeUrlError, ResponseTooLargeError) as e:
        return _build_error_result(url, str(e), extractor="local:xiaohongshu")
    except Exception as e:
        return _build_error_result(url, f"抓取小红书失败：{e}", extractor="local:xiaohongshu")

    if not detail.get("title") and not detail.get("content") and not detail.get("images"):
        return _build_error_result(
            url,
            "小红书笔记受登录墙限制，未能在公开页提取正文与图集",
            extractor="local:xiaohongshu",
        )

    title = str(detail.get("title") or "").strip()
    author = str(detail.get("author") or "").strip()
    desc = str(detail.get("content") or "").strip()
    parts = [desc] if desc else []
    images: List[Dict[str, str]] = []
    for idx, img_u in enumerate((detail.get("images") or [])[:DEFAULT_MAX_IMAGES], 1):
        tag = f"[图{idx}]"
        images.append({"tag": tag, "url": img_u, "alt": f"小红书配图{idx}"})
        parts.append(tag)
    return _build_success_result(
        url=url,
        final_url=final_url,
        title=title or "小红书笔记",
        author=author,
        content="\n\n".join(parts),
        images=images,
        extractor="local:xiaohongshu",
        max_chars=max_chars,
    )


# ============================================================================
# 5. L2 通用静态网页提取（trafilatura Markdown + 结构化 HTML 兜底）
# ============================================================================

def _extract_generic_web(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    host = (urlparse(url).hostname or "").lower()
    known_wall = _login_wall_reason(host)

    try:
        resp, final_url, raw_bytes = safe_http_get(
            url,
            headers=_BROWSER_HEADERS,
            timeout=timeout,
            max_bytes=DEFAULT_MAX_BYTES,
            get_fn=get_fn,
        )
    except (UnsafeUrlError, ResponseTooLargeError) as e:
        fk = "security" if isinstance(e, UnsafeUrlError) else "binary"
        return _build_error_result(url, str(e), extractor="local:web", failure_kind=fk)
    except Exception as e:
        msg = f"{known_wall}（{e}）" if known_wall else f"请求页面失败：{e}"
        return _build_error_result(
            url,
            msg,
            extractor="local:web",
            failure_kind=("login_wall" if known_wall else "network"),
        )

    status = int(getattr(resp, "status_code", 0) or 0)
    if status in (404, 410):
        return _build_error_result(url, f"HTTP {status}", extractor="local:web", failure_kind="http_404")
    if status in (401, 403, 429, 503):
        reason = known_wall or f"目标站点拦截了直接抓取（HTTP {status}）"
        return _build_error_result(
            url,
            reason,
            extractor="local:web",
            failure_kind=("login_wall" if known_wall else "antibot"),
        )
    if status != 200:
        fk = "http_5xx" if status >= 500 else "http_404"
        return _build_error_result(url, f"HTTP {status}", extractor="local:web", failure_kind=fk)

    headers = getattr(resp, "headers", None) or {}
    raw_ctype = str(headers.get("Content-Type") or headers.get("content-type") or "")
    mime = raw_ctype.split(";", 1)[0].strip().lower()
    if mime in _RASTER_IMAGE_MIMES:
        return _build_direct_image_result_from_bytes(url, final_url, raw_bytes, content_type=mime)
    if mime and (
        mime in _BINARY_MIMES
        or mime.startswith("image/")
        or any(mime.startswith(p) for p in _BINARY_MIME_PREFIXES)
    ):
        return _build_error_result(
            url,
            f"目标 URL 返回非网页二进制资源（Content-Type: {mime}），不支持按网页正文提取",
            extractor="local:web",
            failure_kind="binary",
        )

    raw_text = _decode_response_text(resp, raw_bytes)
    if mime in _PLAIN_TEXT_MIMES:
        ok, reason, fk = classify_validation_failure(url, raw_text, adapter="plain_text")
        if not ok:
            return _build_error_result(url, reason, extractor="local:plain_text", failure_kind=fk)
        return _build_success_result(
            url=url,
            final_url=final_url,
            content=raw_text,
            extractor="local:plain_text",
            max_chars=max_chars,
        )

    # 原始 HTML 阶段的强反爬检测（拦截短验证页 / Cloudflare JS 质询页）
    if len(raw_text) < 45_000 and _STRONG_CHALLENGE_RE.search(raw_text[:5000]):
        reason = known_wall or "目标网页返回了反爬或安全验证页"
        fk = "login_wall" if known_wall else "antibot"
        if "javascript" in raw_text[:5000].lower() and "cloudflare" not in raw_text[:5000].lower() and not known_wall:
            fk = "spa_shell"
        return _build_error_result(url, reason, extractor="local:web", failure_kind=fk)

    title = _extract_html_title(raw_text)
    author = _extract_meta_author(raw_text)
    base_url = _effective_base_url(raw_text, final_url)

    global _TRAFILATURA_IMPORT_WARNED
    extracted = ""
    extractor_name = "local:trafilatura"
    try:
        import trafilatura

        # 注意：不向 trafilatura 传 url=，避免其将相对链接错误解析到站点根目录（丢失中间目录段）；
        # 统一交由下方 _resolve_markdown_links 用 RFC 3986 urljoin(base_url, href) 准确补全。
        extracted = (
            trafilatura.extract(
                raw_text,
                output_format="markdown",
                include_comments=False,
                include_tables=True,
                include_links=True,
                include_images=True,
                favor_recall=True,
            )
            or ""
        ).strip()
        if extracted:
            extracted = _resolve_markdown_links(extracted, base_url)
    except ImportError as e:
        if not _TRAFILATURA_IMPORT_WARNED:
            _TRAFILATURA_IMPORT_WARNED = True
            logger.warning(
                "trafilatura 不可用，已降级为内置 HTML 兜底解析（请确认已安装 trafilatura 与 lxml_html_clean）: %s",
                e,
            )
        extracted = ""
    except Exception as e:
        logger.debug("trafilatura extract failed for %s: %s", url[:80], e)
        extracted = ""

    # 技术文档保真守卫：若主正文容器含实质性 <pre> 代码块但 trafilatura 丢失了其中任意代码块，
    # 改用 lxml 结构化主容器提取器，完整保留代码块、表格、定义列表与准确相对链接。
    main_node = _find_main_content_node(raw_text)
    if main_node is not None and _trafilatura_dropped_code_blocks(main_node, extracted):
        structured = _extract_structured_main_markdown(main_node, base_url)
        if len(structured) >= max(80, int(len(extracted) * 0.6)):
            extracted = structured
            extractor_name = "local:structured_doc"

    if len(extracted) < 80:
        fallback_text = _extract_html_fallback(raw_text, max_chars=max_chars + 1)
        if len(fallback_text) > len(extracted):
            extracted = fallback_text
            extractor_name = "local:html_fallback"

    clean_md, images = _extract_markdown_images(extracted, base_url)

    # 区分「真正很短的静态网页」（如 "Open on Monday."）与「JS/SPA 动态空壳」
    adapter_hint = "web"
    if len(clean_md) < 40 and not images and not known_wall:
        if not _looks_like_js_spa_shell(raw_text, clean_md):
            adapter_hint = "static_short"

    ok, reason, fk = classify_validation_failure(
        url,
        clean_md,
        title=title,
        adapter=adapter_hint,
        has_images=bool(images),
    )
    if not ok:
        return _build_error_result(url, reason, extractor=extractor_name, failure_kind=fk)

    return _build_success_result(
        url=url,
        final_url=final_url,
        title=title,
        author=author,
        content=clean_md,
        images=images,
        extractor=extractor_name,
        max_chars=max_chars,
    )


# ============================================================================
# 5.5 网页配图与直链图片安全下载 + 视觉规范化（防盗链 Referer + SSRF + 缩放）
# ============================================================================

def _detect_image_magic(data: bytes) -> Tuple[str, str]:
    """根据魔数识别常见光栅图片格式，返回 (ext, media_type)；非图片返回 ('', '')。"""
    if not data or len(data) < 8:
        return "", ""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png", "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg", "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return ".gif", "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return ".webp", "image/webp"
    if data.startswith(b"BM"):
        return ".bmp", "image/bmp"
    return "", ""


def _pick_referer_for_image(img_url: str, page_url: str = "") -> str:
    host = (urlparse(img_url).hostname or "").lower()
    for domains, ref in _PLATFORM_REFERER_RULES:
        if any(d in host for d in domains):
            return ref
    if page_url and page_url.startswith(("http://", "https://")):
        return page_url
    return ""


def _is_direct_image_url(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except Exception:
        return False
    host = (parsed.hostname or "").lower().rstrip(".")
    path = (parsed.path or "").strip()
    if host in _KNOWN_IMAGE_CDN_HOSTS:
        return True
    if _DIRECT_IMAGE_EXT_RE.search(path):
        # GitHub blob 页面（/owner/repo/blob/.../foo.png）是 HTML 页，不是图片直链
        if host == "github.com" and "/blob/" in path:
            return False
        return True
    return False


def _normalize_image_for_vision(
    raw_bytes: bytes,
    *,
    max_long_edge: int = MAX_INLINE_IMAGE_LONG_EDGE,
    max_bytes: int = MAX_INLINE_IMAGE_BYTES,
) -> Tuple[bytes, str, int, int]:
    """将图片规范化为全视觉模型兼容格式（JPEG/PNG），并控制长边与体积避免爆 Token。"""
    _, magic_mime = _detect_image_magic(raw_bytes)
    if not magic_mime:
        raise ValueError("响应内容不是有效的光栅图片（可能是防盗链 HTML 或 SVG）")

    try:
        from PIL import Image
    except ImportError:
        if magic_mime not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
            raise ValueError(f"当前环境缺少 Pillow，无法转换 {magic_mime} 图片")
        if len(raw_bytes) > max_bytes:
            raise ValueError(f"图片体积过大（{len(raw_bytes):,} 字节 > {max_bytes:,} 字节上限）")
        return raw_bytes, magic_mime, 0, 0

    with Image.open(io.BytesIO(raw_bytes)) as im:
        im.load()
        width, height = int(im.width), int(im.height)
        if width <= 0 or height <= 0:
            raise ValueError("无效图片尺寸")

        needs_resize = max(width, height) > max_long_edge
        # 优先保留中小体积清晰 PNG（图表/文字截图锐利），其余（WEBP/BMP/GIF/超大 PNG/JPEG）统一转 JPEG 保证跨模型兼容
        keep_png = (magic_mime == "image/png" and not needs_resize and len(raw_bytes) <= min(max_bytes, 1_200_000))
        if keep_png:
            return raw_bytes, "image/png", width, height
        if magic_mime == "image/jpeg" and not needs_resize and len(raw_bytes) <= max_bytes:
            return raw_bytes, "image/jpeg", width, height

        work = im
        if needs_resize:
            scale = max_long_edge / float(max(width, height))
            new_w = max(1, int(round(width * scale)))
            new_h = max(1, int(round(height * scale)))
            work = work.resize((new_w, new_h), Image.Resampling.LANCZOS)
            width, height = new_w, new_h

        # 若为原 PNG 且缩放后体积可控，保持 PNG 清晰度；否则铺白底转 RGB JPEG
        if magic_mime == "image/png":
            buf_png = io.BytesIO()
            work.save(buf_png, format="PNG", optimize=True)
            png_bytes = buf_png.getvalue()
            if len(png_bytes) <= min(max_bytes, 1_200_000):
                return png_bytes, "image/png", width, height

        if work.mode in ("RGBA", "LA") or (work.mode == "P" and "transparency" in work.info):
            rgba = work.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.split()[-1])
            rgb = bg
        else:
            rgb = work.convert("RGB")

        for quality in (85, 72, 58):
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=quality, optimize=True)
            out_bytes = buf.getvalue()
            if len(out_bytes) <= max_bytes:
                return out_bytes, "image/jpeg", width, height

        # 极端高分辨率/高噪声图：再降一次分辨率兜底
        scale2 = 0.7
        rgb2 = rgb.resize((max(1, int(width * scale2)), max(1, int(height * scale2))), Image.Resampling.LANCZOS)
        buf2 = io.BytesIO()
        rgb2.save(buf2, format="JPEG", quality=68, optimize=True)
        out2 = buf2.getvalue()
        if len(out2) > max_bytes:
            raise ValueError(f"图片压缩后仍超过上限（{len(out2):,} 字节）")
        return out2, "image/jpeg", rgb2.width, rgb2.height


def fetch_web_image_sync(
    img_url: str,
    *,
    page_url: str = "",
    tag: str = "",
    alt: str = "",
    timeout: float = 12,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    """带 SSRF 防护与多平台防盗链 Referer 适配的安全网页图片拉取与视觉规范化。"""
    u = (img_url or "").strip()
    if u.startswith("//"):
        u = "https:" + u
    ok_pub, err_pub = validate_public_http_url(u)
    if not ok_pub:
        return {"success": False, "url": u, "tag": tag, "error": err_pub, "failure_kind": "security"}

    parsed = urlparse(u)
    origin = f"{parsed.scheme}://{parsed.netloc}/" if parsed.scheme and parsed.netloc else ""
    ref1 = _pick_referer_for_image(u, page_url)

    referer_attempts: List[str] = [ref1]
    if ref1:
        referer_attempts.append("")
    if origin and origin not in referer_attempts:
        referer_attempts.append(origin)

    last_status = 0
    last_err = ""
    raw_bytes = b""
    final_url = u

    for ref in referer_attempts:
        headers = {
            "User-Agent": _UA,
            "Accept": "image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        }
        if ref:
            headers["Referer"] = ref
        try:
            resp, f_url, data = safe_http_get(
                u,
                headers=headers,
                timeout=timeout,
                max_bytes=DEFAULT_MAX_BYTES,
                get_fn=get_fn,
            )
            status = int(getattr(resp, "status_code", 0) or 0)
            last_status = status
            if status == 200 and data:
                ctype = str((getattr(resp, "headers", None) or {}).get("Content-Type") or "").lower()
                if "svg" in ctype:
                    return {
                        "success": False,
                        "url": u,
                        "tag": tag,
                        "error": "不支持将 SVG 矢量图按光栅图像内联读取",
                        "failure_kind": "binary",
                    }
                raw_bytes = data
                final_url = f_url
                break
            if status not in (401, 403):
                last_err = f"HTTP {status}"
                break
            last_err = f"HTTP {status}"
        except UnsafeUrlError as e:
            return {"success": False, "url": u, "tag": tag, "error": str(e), "failure_kind": "security"}
        except ResponseTooLargeError as e:
            return {"success": False, "url": u, "tag": tag, "error": str(e), "failure_kind": "binary"}
        except Exception as e:
            last_err = str(e)
            break

    if not raw_bytes:
        fk = "http_404" if last_status in (404, 410) else ("antibot" if last_status in (401, 403, 429) else "network")
        return {
            "success": False,
            "url": u,
            "tag": tag,
            "error": f"图片下载失败（{last_err or '空响应'}）",
            "failure_kind": fk,
        }

    try:
        norm_bytes, media_type, width, height = _normalize_image_for_vision(raw_bytes)
    except Exception as e:
        return {
            "success": False,
            "url": u,
            "tag": tag,
            "error": f"图片解码失败：{e}",
            "failure_kind": "binary",
        }

    return {
        "success": True,
        "url": u,
        "final_url": final_url,
        "tag": tag,
        "alt": alt,
        "media_type": media_type,
        "width": width,
        "height": height,
        "size_bytes": len(norm_bytes),
        "base64": base64.b64encode(norm_bytes).decode("ascii"),
    }


async def fetch_web_images(
    items: List[Dict[str, str]],
    *,
    page_url: str = "",
    max_images: int = MAX_INLINE_IMAGES,
    timeout: float = 12,
) -> List[Dict[str, Any]]:
    """并行安全拉取多张网页配图（上限 max_images 张）。"""
    picked = list(items)[:max(1, min(int(max_images or MAX_INLINE_IMAGES), MAX_INLINE_IMAGES))]
    return list(
        await asyncio.gather(
            *(
                asyncio.to_thread(
                    fetch_web_image_sync,
                    str(it.get("url") or ""),
                    page_url=page_url,
                    tag=str(it.get("tag") or ""),
                    alt=str(it.get("alt") or ""),
                    timeout=timeout,
                )
                for it in picked
            )
        )
    )


def _build_direct_image_result_from_bytes(
    url: str,
    final_url: str,
    raw_bytes: bytes,
    *,
    content_type: str = "",
) -> Dict[str, Any]:
    try:
        norm_bytes, media_type, width, height = _normalize_image_for_vision(raw_bytes)
    except Exception as e:
        return _build_error_result(
            url,
            f"图片直链解析失败（{content_type or 'unknown'}）：{e}",
            extractor="local:image",
            failure_kind="binary",
        )
    dims = f"{width}x{height}, " if width and height else ""
    summary = f"Direct web image attachment: {url} ({dims}{media_type}, {len(norm_bytes)} bytes)."
    res = _build_success_result(
        url=url,
        final_url=final_url,
        content=summary,
        extractor="local:image",
        max_chars=DEFAULT_MAX_CHARS,
    )
    res["direct_image"] = {
        "success": True,
        "url": url,
        "final_url": final_url,
        "tag": "[图1]",
        "alt": "",
        "media_type": media_type,
        "width": width,
        "height": height,
        "size_bytes": len(norm_bytes),
        "base64": base64.b64encode(norm_bytes).decode("ascii"),
    }
    return res


def _extract_direct_image(
    url: str,
    *,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    img = fetch_web_image_sync(url, tag="[图1]", timeout=min(timeout, 15), get_fn=get_fn)
    if not img.get("success"):
        fk = str(img.get("failure_kind") or "image_fetch")
        if fk not in ("security", "http_404", "binary"):
            fk = "image_fetch"
        return _build_error_result(
            url,
            str(img.get("error") or "图片下载失败"),
            extractor="local:image",
            failure_kind=fk,
        )
    w, h = int(img.get("width") or 0), int(img.get("height") or 0)
    dims = f"{w}x{h}, " if w and h else ""
    summary = (
        f"Direct web image attachment: {url} "
        f"({dims}{img.get('media_type')}, {img.get('size_bytes')} bytes)."
    )
    res = _build_success_result(
        url=url,
        final_url=str(img.get("final_url") or url),
        content=summary,
        extractor="local:image",
        max_chars=DEFAULT_MAX_CHARS,
    )
    res["direct_image"] = img
    return res


# ============================================================================
# 6. L3 Jina Reader 兜底（针对无登录墙的 JS/SPA 动态渲染页面）
# ============================================================================

def extract_url_jina_sync(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = 12,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    """使用 Jina Reader（r.jina.ai）提取 JS/SPA 动态渲染网页的 Markdown 正文。"""
    u = (url or "").strip()
    ok_pub, err_pub = validate_public_http_url(u)
    if not ok_pub:
        return _build_error_result(u, err_pub, extractor="jina")

    meta = detect_url_source(u)
    if meta.get("login_wall_likely") or meta.get("adapter") in ("wechat", "xiaohongshu"):
        return _build_error_result(
            u,
            f"跳过 Jina 兜底：{meta.get('label') or '目标站点'} 存在登录墙或强反爬限制",
            extractor="jina",
        )

    jina_url = f"https://r.jina.ai/{u}"
    try:
        r, _, raw_b = safe_http_get(
            jina_url,
            headers={
                "User-Agent": _UA,
                "Accept": "text/plain",
                "X-Return-Format": "markdown",
            },
            timeout=timeout,
            max_bytes=4 * 1024 * 1024,
            get_fn=get_fn,
        )
    except Exception as e:
        return _build_error_result(u, f"Jina Reader 请求失败：{e}", extractor="jina")

    status = int(getattr(r, "status_code", 0) or 0)
    if status != 200:
        return _build_error_result(u, f"Jina Reader 返回 HTTP {status}", extractor="jina")

    txt = _decode_response_text(r, raw_b).strip()
    if not txt or txt.lstrip().startswith("<"):
        return _build_error_result(u, "Jina Reader 未返回有效 Markdown", extractor="jina")

    title = ""
    m_t = re.search(r"^Title:\s*(.+)$", txt, re.M)
    if m_t:
        title = m_t.group(1).strip()
    m_body = re.search(r"Markdown Content:\s*\n([\s\S]+)$", txt)
    md_body = m_body.group(1).strip() if m_body else txt

    clean_md, images = _extract_markdown_images(md_body, u)
    ok, reason = validate_extracted_content(
        u,
        clean_md,
        title=title,
        adapter="web",
        has_images=bool(images),
    )
    if not ok:
        return _build_error_result(u, f"Jina Reader 兜底未通过内容校验：{reason}", extractor="jina")

    return _build_success_result(
        url=u,
        title=title,
        content=clean_md,
        images=images,
        extractor="jina",
        max_chars=max_chars,
    )


async def extract_urls_jina(
    urls: List[str],
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = 12,
) -> List[Dict[str, Any]]:
    """多 URL 并行调用 Jina Reader 兜底提取。"""
    return list(
        await asyncio.gather(
            *(
                asyncio.to_thread(extract_url_jina_sync, u, max_chars=max_chars, timeout=timeout)
                for u in list(urls)[:5]
            )
        )
    )


# ============================================================================
# 7. 本地路由总入口（同步 + 异步批量）
# ============================================================================

def extract_url_local_sync(
    url: str,
    *,
    max_chars: int = DEFAULT_MAX_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
    get_fn: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    """按域名自动路由至 L1 专属适配器或 L2 通用静态网页提取器。"""
    u = (url or "").strip()
    if not u.startswith(("http://", "https://")):
        return _build_error_result(u, "无效 URL，请以 http:// 或 https:// 开头", extractor="local")

    ok_pub, err_pub = validate_public_http_url(u)
    if not ok_pub:
        return _build_error_result(u, err_pub, extractor="local", failure_kind="security")

    if _is_direct_image_url(u):
        return _extract_direct_image(u, timeout=timeout, get_fn=get_fn)

    meta = detect_url_source(u)
    adapter = meta["adapter"]

    if adapter == "wechat":
        return _extract_wechat(u, max_chars=max_chars, timeout=timeout, get_fn=get_fn)
    if adapter == "x":
        return _extract_x(u, max_chars=max_chars, timeout=timeout, get_fn=get_fn)
    if adapter == "xiaohongshu":
        return _extract_xiaohongshu(u, max_chars=max_chars, timeout=timeout, get_fn=get_fn)
    if adapter == "github":
        gh = _extract_github(u, max_chars=max_chars, timeout=timeout, get_fn=get_fn)
        if gh is not None:
            return gh
    if adapter == "bilibili":
        bili = _extract_bilibili(u, max_chars=max_chars, timeout=timeout, get_fn=get_fn)
        if bili is not None:
            return bili

    return _extract_generic_web(u, max_chars=max_chars, timeout=timeout, get_fn=get_fn)


async def extract_urls_local(
    urls: List[str],
    *,
    max_chars: int = MAX_EXTRACT_CHARS,
    timeout: float = DEFAULT_TIMEOUT,
) -> List[Dict[str, Any]]:
    """多 URL 并行执行本地多源网页提取（保留最大 500K 字符原文以支持真分页续读）。"""
    return list(
        await asyncio.gather(
            *(
                asyncio.to_thread(extract_url_local_sync, u, max_chars=max_chars, timeout=timeout)
                for u in list(urls)[:5]
            )
        )
    )
