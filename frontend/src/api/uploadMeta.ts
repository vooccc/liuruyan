import { API_BASE, getEffectiveApiBase } from './base'

export interface UploadedFileMeta {
  size: number
  mime?: string
}

const MAX_CACHE_ENTRIES = 200
const _metaCache = new Map<string, UploadedFileMeta>()
const _inflightProbes = new Map<string, Promise<UploadedFileMeta | null>>()
let _cacheEpoch = 0

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function normalizeMime(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const cleaned = raw.split(';')[0].trim().toLowerCase()
  if (!cleaned || cleaned === 'application/octet-stream') return undefined
  return cleaned
}

function normalizeCacheKey(raw: string): string {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const isUrl = /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')
  if (!isUrl) return `path:${trimmed}`
  try {
    const parsed = new URL(trimmed, 'http://local.invalid')
    if (parsed.pathname === '/chat/upload/file') {
      const filePath = parsed.searchParams.get('path')
      if (filePath) return `path:${filePath}`
    }
    parsed.searchParams.delete('token')
    return parsed.origin === 'http://local.invalid'
      ? `${parsed.pathname}${parsed.search}`
      : `${parsed.origin}${parsed.pathname}${parsed.search}`
  } catch {
    return `path:${trimmed}`
  }
}

function setCacheEntry(key: string, meta: UploadedFileMeta): void {
  if (!key) return
  if (_metaCache.has(key)) _metaCache.delete(key)
  _metaCache.set(key, meta)
  if (_metaCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = _metaCache.keys().next().value
    if (oldestKey !== undefined) _metaCache.delete(oldestKey)
  }
}

/** 记住某个本地上传路径或 URL 对应的大小与 MIME，供已发送附件预览瞬时展示。 */
export function rememberUploadedFileMeta(pathOrUrl: string, meta: UploadedFileMeta): void {
  if (!pathOrUrl || !Number.isFinite(meta.size) || meta.size < 0) return
  const normalized: UploadedFileMeta = {
    size: meta.size,
    mime: normalizeMime(meta.mime),
  }
  const key = normalizeCacheKey(pathOrUrl)
  setCacheEntry(key, normalized)
}

export function getCachedUploadedFileMeta(pathOrUrl: string): UploadedFileMeta | null {
  const key = normalizeCacheKey(pathOrUrl)
  if (!key) return null
  return _metaCache.get(key) ?? null
}

export function clearUploadedFileMetaCache(): void {
  _cacheEpoch += 1
  _metaCache.clear()
  _inflightProbes.clear()
}

function isLocalBackendFileUrl(src: string): boolean {
  if (!src) return false
  if (src.startsWith('blob:') || src.startsWith('data:')) return false
  const effectiveBase = getEffectiveApiBase()
  if (src.startsWith(effectiveBase) || src.startsWith(API_BASE)) return true
  if (src.startsWith('/') && !src.startsWith('//')) return true
  return false
}

/**
 * 为已发送的本地后端附件探测文件大小与 MIME：
 * 1) 先查内存缓存（同会话刚上传的文件零网络开销）
 * 2) 再发零响应体 HEAD 请求读 Content-Length / Content-Type
 * 3) 若旧后端尚未支持 HEAD 或未暴露 Content-Length，自动回退一次 GET 读取 Blob 大小
 *
 * 注意必须显式传 `cache: 'no-store'`：页面里 `<img src>` 会以 no-cors 模式把同 URL
 * 写入 Chromium HTTP 缓存（不含 Access-Control-Allow-Origin），若 fetch 命中该缓存会
 * 直接触发 TypeError: Failed to fetch。
 */
export async function probeLocalFileMeta(
  src: string,
): Promise<UploadedFileMeta | null> {
  const cached = getCachedUploadedFileMeta(src)
  if (cached) return cached
  if (!isLocalBackendFileUrl(src)) return null

  const cacheKey = normalizeCacheKey(src)
  const existing = cacheKey ? _inflightProbes.get(cacheKey) : undefined
  if (existing) return existing

  const epoch = _cacheEpoch
  const task = (async (): Promise<UploadedFileMeta | null> => {
    try {
      const headRes = await fetch(src, { method: 'HEAD', cache: 'no-store' })
      if (epoch !== _cacheEpoch) return null
      if (headRes.ok) {
        const lenRaw = headRes.headers.get('content-length')
        const size = lenRaw !== null ? Number(lenRaw) : NaN
        if (Number.isFinite(size) && size >= 0) {
          const meta: UploadedFileMeta = {
            size,
            mime: normalizeMime(headRes.headers.get('content-type')),
          }
          rememberUploadedFileMeta(src, meta)
          return meta
        }
      }
    } catch {
      // HEAD 在未重启的旧后端上可能触发 CORS / 405，继续走 GET 兜底
    }

    if (epoch !== _cacheEpoch) return null
    try {
      const getRes = await fetch(src, { method: 'GET', cache: 'no-store' })
      if (epoch !== _cacheEpoch || !getRes.ok) return null
      const lenRaw = getRes.headers.get('content-length')
      const headerSize = lenRaw !== null ? Number(lenRaw) : NaN
      const headerMime = normalizeMime(getRes.headers.get('content-type'))
      if (Number.isFinite(headerSize) && headerSize >= 0) {
        try { await getRes.body?.cancel() } catch { /* ignore */ }
        const meta: UploadedFileMeta = { size: headerSize, mime: headerMime }
        rememberUploadedFileMeta(src, meta)
        return meta
      }
      const blob = await getRes.blob()
      if (epoch !== _cacheEpoch) return null
      const meta: UploadedFileMeta = {
        size: blob.size,
        mime: normalizeMime(blob.type) ?? headerMime,
      }
      rememberUploadedFileMeta(src, meta)
      return meta
    } catch {
      return null
    }
  })()

  if (cacheKey) {
    _inflightProbes.set(cacheKey, task)
    void task.finally(() => {
      if (_inflightProbes.get(cacheKey) === task) {
        _inflightProbes.delete(cacheKey)
      }
    })
  }
  return task
}
