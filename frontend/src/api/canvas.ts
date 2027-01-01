/**
 * 共创画布后端 API 封装（frontend/src/api/canvas.ts）
 *
 * 对应后端 backend/routes/canvas_routes.py：
 * - POST /canvas/ephemeral：写入内联 HTML/SVG，返回 256-bit 能力令牌沙盒 URL
 * - POST /sessions/{session_id}/canvas-token：为不可变快照或 outputs/workspace 文件签发能力令牌预览 URL
 * - POST /sessions/{session_id}/canvas-resolve-quote：解析结构化画布引用对应的快照与可编辑路径
 * - resolveCanvasPreviewUrl / resolveCanvasAssetUrl：统一兼容动态端口与鉴权令牌
 */

import { API_BASE, appendAuthToken, resolveApiUrl } from './base'

export interface EphemeralPreviewResponse {
  token: string
  preview_url: string
}

export interface SessionCanvasTokenResponse {
  token: string
  root_kind: 'outputs' | 'workspace' | 'virtual_workspace' | 'snapshot'
  snapshot_id?: string
  base_url: string
  entry_url?: string
  rel_path?: string
}

export interface ResolvedCanvasQuoteResponse {
  artifact_id: string
  version_id: string
  kind: 'gallery' | 'html' | 'web' | 'markdown'
  title?: string | null
  producer_id?: string | null
  producer_name?: string | null
  source_message_id?: string | null
  image_id?: string | null
  image_index?: number | null
  image_title?: string | null
  source_root?: 'outputs' | 'workspace' | 'virtual_workspace' | null
  source_rel_path?: string | null
  source_binding?: string | null
  editable_path?: string | null
  resolved_editable_path?: string | null
  editable_available?: boolean
  editable_unavailable_reason?: string | null
  snapshot_id?: string | null
  snapshot_blob?: string | null
  resolved_snapshot_path?: string | null
  snapshot_exists: boolean
  url?: string | null
  viewport?: string | null
}

/** 将后端返回的相对预览路径（如 /canvas/ephemeral/... 或 /canvas/files/...）解析为完整绝对 URL。 */
export function resolveCanvasPreviewUrl(rawUrl?: string | null): string {
  const cleaned = (rawUrl || '').trim()
  if (!cleaned) return ''
  if (/^https?:\/\//i.test(cleaned) || cleaned.startsWith('data:') || cleaned.startsWith('blob:')) {
    return cleaned
  }
  const joined = cleaned.startsWith('/') ? `${API_BASE}${cleaned}` : `${API_BASE}/${cleaned}`
  return resolveApiUrl(joined)
}

/** 将需要常规鉴权的会话资产路径（如 /sessions/{id}/canvas-asset 或 /canvas-snapshot/blob/...）补齐动态基址与访问令牌。 */
export function resolveCanvasAssetUrl(rawUrl?: string | null): string {
  const cleaned = (rawUrl || '').trim()
  if (!cleaned) return ''
  if (/^https?:\/\//i.test(cleaned) || cleaned.startsWith('data:') || cleaned.startsWith('blob:')) {
    return cleaned
  }
  const joined = cleaned.startsWith('/') ? `${API_BASE}${cleaned}` : `${API_BASE}/${cleaned}`
  return appendAuthToken(resolveApiUrl(joined))
}

/** 构造 /mnt/user-data/outputs/<rel> 的鉴权图片 URL（兼容单聊与议事厅）。 */
export function buildSessionOutputImageUrl(sessionId: string, virtualOrRelPath: string): string {
  const cleaned = virtualOrRelPath
    .replace(/^sandbox:/i, '')
    .replace(/^\/mnt\/user-data\/outputs\//, '')
    .replace(/^\/+/, '')
  const endpoint = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/output-image?path=${encodeURIComponent(cleaned)}`
  return appendAuthToken(resolveApiUrl(endpoint))
}

export interface ResolvedCanvasFileResponse {
  exists: boolean
  local_path: string
  root_kind: 'outputs' | 'workspace' | 'virtual_workspace' | 'acp_artifact'
  rel_path: string
  file_name: string
  mime_type: string
  size_bytes: number
  inline_safe: boolean
  can_canvas_preview: boolean
  download_url: string
  inline_url?: string | null
}

/** 构造会话受控交付文件（PDF / Office / ZIP 等）的鉴权访问或下载 URL。 */
export function buildSessionCanvasFileUrl(
  sessionId: string,
  filePath: string,
  opts?: { download?: boolean },
): string {
  const params = new URLSearchParams({ path: filePath })
  if (opts?.download) params.set('download', '1')
  const endpoint = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/canvas-file?${params.toString()}`
  return appendAuthToken(resolveApiUrl(endpoint))
}

/** 校验并解析会话交付文件（兼容虚拟路径 /mnt/user-data/... 与本地路径），返回真实路径与下载地址。 */
export async function resolveSessionCanvasFile(
  sessionId: string,
  filePath: string,
): Promise<ResolvedCanvasFileResponse | null> {
  if (!sessionId || !filePath) return null
  try {
    const res = await fetch(
      `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/canvas-resolve-file`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: filePath }),
      },
    )
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

/** 读取会话受控文本资产内容（用于画布 Markdown / HTML / SVG 源码懒加载）。 */
export async function fetchSessionCanvasText(
  sessionId: string,
  filePath: string,
): Promise<string | null> {
  if (!sessionId || !filePath) return null
  try {
    const url = buildSessionCanvasAssetUrl(sessionId, filePath)
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return null
    return await res.text()
  } catch {
    return null
  }
}

/** 构造会话受控本地资产（绑定工作区 / outputs / ACP 图片产物）的鉴权访问 URL。 */
export function buildSessionCanvasAssetUrl(sessionId: string, filePath: string): string {
  const endpoint = `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/canvas-asset?path=${encodeURIComponent(filePath)}`
  return appendAuthToken(resolveApiUrl(endpoint))
}

export async function createEphemeralPreview(params: {
  content: string
  format: 'html' | 'svg'
  title?: string
  sessionId?: string | null
}): Promise<EphemeralPreviewResponse> {
  const res = await fetch(`${API_BASE}/canvas/ephemeral`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: params.content,
      format: params.format,
      title: params.title || undefined,
      session_id: params.sessionId || undefined,
    }),
  })
  if (!res.ok) {
    let detail = `创建预览失败（HTTP ${res.status}）`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch {
      /* ignore */
    }
    throw new Error(detail)
  }
  return res.json()
}

export async function createSessionCanvasToken(
  sessionId: string,
  params: {
    filePath?: string
    root?: 'outputs' | 'workspace' | 'virtual_workspace'
    snapshotId?: string
    snapshotEntry?: string
  },
): Promise<SessionCanvasTokenResponse> {
  const res = await fetch(`${API_BASE}/sessions/${encodeURIComponent(sessionId)}/canvas-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file_path: params.filePath || undefined,
      root: params.root || undefined,
      snapshot_id: params.snapshotId || undefined,
      snapshot_entry: params.snapshotEntry || undefined,
    }),
  })
  if (!res.ok) {
    let detail = `获取画布预览令牌失败（HTTP ${res.status}）`
    try {
      const data = await res.json()
      if (data?.detail) detail = String(data.detail)
    } catch {
      /* ignore */
    }
    throw new Error(detail)
  }
  return res.json()
}

/** 轻量 HEAD 探活：验证后端缓存中的预览 URL 是否仍然有效（用于重启后自动无感恢复）。 */
export async function probeCanvasPreviewUrl(url: string): Promise<boolean> {
  if (!url) return false
  try {
    const res = await fetch(url, { method: 'HEAD', cache: 'no-store' })
    return res.ok
  } catch {
    return false
  }
}

export async function resolveCanvasQuoteOnBackend(
  sessionId: string,
  payload: {
    artifact_id: string
    version_id: string
    kind: 'gallery' | 'html' | 'web' | 'markdown'
    title?: string
    producer_id?: string | null
    producer_name?: string
    source_message_id?: string
    image_id?: string
    image_index?: number
    image_title?: string
    asset_path?: string
    file_path?: string
    source_root?: 'outputs' | 'workspace' | 'virtual_workspace'
    source_rel_path?: string
    source_binding?: string
    snapshot_id?: string
    snapshot_entry?: string
    snapshot_blob?: string
    url?: string
    viewport?: string
  },
): Promise<ResolvedCanvasQuoteResponse | null> {
  try {
    const res = await fetch(
      `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/canvas-resolve-quote`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    )
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}
