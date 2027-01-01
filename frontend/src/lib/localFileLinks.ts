/**
 * 统一文件链接解析与交付类型分类工具。
 *
 * 支持三类模型常见交付链接格式：
 * - `file:///...` / `file://localhost/...`（本机工作区 / ACP 产物链接）
 * - `sandbox:/mnt/user-data/outputs/...` 与 `/mnt/user-data/outputs/...`（会话产出物虚拟路径）
 * - `sandbox:/mnt/user-data/workspace/...` 与 `/mnt/user-data/workspace/...`（会话虚拟工作区路径）
 *
 * 统一服务于：
 * - chatMarkdown.ts（将 Markdown 文件链接安全转换为受控 `data-local-file` 属性并按类型点击分流）
 * - canvasExtractor.ts（自动提取助手消息里的图片与 outputs HTML/SVG/Markdown 交付物到右侧共创画布）
 * - CanvasGalleryStage / CanvasHtmlStage / CanvasMarkdownStage（预览与系统打开兜底）
 */

export const LOCAL_RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|ico|avif)$/i
export const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|ico|avif)$/i
export const LOCAL_SVG_EXT_RE = /\.svg$/i
export const LOCAL_HTML_EXT_RE = /\.html?$/i
export const LOCAL_MARKDOWN_EXT_RE = /\.(?:md|markdown|mdx)$/i
export const LOCAL_PDF_EXT_RE = /\.pdf$/i

export type DeliverableFileKind = 'image' | 'svg' | 'html' | 'markdown' | 'pdf' | 'file'
export type LocalFileLinkSource = 'file_uri' | 'sandbox_outputs' | 'sandbox_workspace'

export interface ParsedLocalFileLink {
  /** 规范化后的目标路径：本机绝对路径（如 `.`）或虚拟路径（如 `/mnt/user-data/outputs/demo.html`） */
  path: string
  /** 原始链接来源分类 */
  source: LocalFileLinkSource
  /** 是否为会话虚拟路径（`/mnt/user-data/...`），桌面端系统打开前需先由后端解析为真实本机路径 */
  isVirtual: boolean
  /** 对应后端受控根目录类型（仅虚拟路径自带） */
  sourceRoot?: 'outputs' | 'virtual_workspace'
  /** 相对虚拟根目录的路径（不含前导斜杠） */
  relPath?: string
  /** 交付类型（决定画布预览 / 系统打开 / 下载分流策略） */
  kind: DeliverableFileKind
  /** 可选起始行号（1-based，例如来自 `#L10` 或 `#L10-L20`） */
  line?: number
  /** 可选结束行号（1-based） */
  endLine?: number
  /** 是否为受支持的图片扩展名（含 SVG，兼容既有 `<img>` 与画布图集逻辑） */
  isImage: boolean
  /** 路径末段文件名 */
  fileName: string
}

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function parseLineFragment(fragment: string): { line?: number; endLine?: number } {
  const m = fragment.match(/^#?L(\d+)(?:-L?(\d+))?$/i)
  if (!m) return {}
  const line = Number.parseInt(m[1], 10)
  if (!Number.isFinite(line) || line <= 0) return {}
  const endLine = m[2] ? Number.parseInt(m[2], 10) : undefined
  return {
    line,
    endLine: endLine && Number.isFinite(endLine) && endLine >= line ? endLine : undefined,
  }
}

/** 按文件扩展名归类交付类型。 */
export function classifyDeliverableFileKind(pathOrName: string | null | undefined): DeliverableFileKind {
  const clean = (pathOrName || '').split('?')[0].split('#')[0].replace(/\\/g, '/').replace(/\/+$/, '')
  if (!clean) return 'file'
  if (LOCAL_SVG_EXT_RE.test(clean)) return 'svg'
  if (LOCAL_RASTER_IMAGE_EXT_RE.test(clean)) return 'image'
  if (LOCAL_HTML_EXT_RE.test(clean)) return 'html'
  if (LOCAL_MARKDOWN_EXT_RE.test(clean)) return 'markdown'
  if (LOCAL_PDF_EXT_RE.test(clean)) return 'pdf'
  return 'file'
}

function splitUrlParts(raw: string): { pathPart: string; fragment: string } {
  const hashIdx = raw.indexOf('#')
  const fragment = hashIdx >= 0 ? raw.slice(hashIdx) : ''
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
  const queryIdx = withoutHash.indexOf('?')
  const pathPart = queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash
  return { pathPart, fragment }
}

/**
 * 解析本机 `file:///` URI 或会话虚拟路径（`sandbox:/mnt/user-data/...`、`/mnt/user-data/...`）。
 * 严格拒绝远端主机（`file://remote-host/...`）、UNC 路径、路径穿越（`..`）与控制字符。
 */
export function parseLocalFileHref(rawHref: string | null | undefined): ParsedLocalFileLink | null {
  const trimmed = (rawHref || '').trim()
  if (!trimmed || /[\x00-\x1f]/.test(trimmed)) return null

  // 1) 会话虚拟路径：sandbox:/mnt/user-data/(outputs|workspace)/... 或 /mnt/user-data/(outputs|workspace)/...
  const virtualMatch = trimmed.match(/^(?:sandbox:)?\/mnt\/user-data\/(outputs|workspace)\/(.+)$/i)
  if (virtualMatch) {
    const bucket = virtualMatch[1].toLowerCase() === 'outputs' ? 'outputs' : 'workspace'
    const { pathPart, fragment } = splitUrlParts(virtualMatch[2])
    const decodedRel = safeDecodeURIComponent(pathPart).replace(/^\/+/, '')
    if (!decodedRel || /[\x00-\x1f\\:]/.test(decodedRel)) return null
    const segments = decodedRel.split('/')
    if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return null

    const virtualPath = `/mnt/user-data/${bucket}/${decodedRel}`
    const { line, endLine } = parseLineFragment(fragment)
    const fileName = segments[segments.length - 1] || virtualPath
    const kind = classifyDeliverableFileKind(fileName)

    return {
      path: virtualPath,
      source: bucket === 'outputs' ? 'sandbox_outputs' : 'sandbox_workspace',
      isVirtual: true,
      sourceRoot: bucket === 'outputs' ? 'outputs' : 'virtual_workspace',
      relPath: decodedRel,
      kind,
      line,
      endLine,
      isImage: LOCAL_IMAGE_EXT_RE.test(fileName),
      fileName,
    }
  }

  // 2) 本机 file:/// 或 file://localhost/...
  if (!/^file:\/\//i.test(trimmed)) return null

  const rest = trimmed.slice(7)
  let afterHost = ''
  if (rest.startsWith('/')) {
    afterHost = rest
  } else if (/^localhost\//i.test(rest)) {
    afterHost = rest.slice('localhost'.length)
  } else {
    // 拒绝 UNC / 远端主机 file://host/path
    return null
  }

  const { pathPart, fragment } = splitUrlParts(afterHost)
  let decoded = safeDecodeURIComponent(pathPart)
  if (!decoded || /[\x00-\x1f]/.test(decoded)) return null

  // Windows 盘符路径：`/.` → `.`
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) {
    decoded = decoded.slice(1)
  }

  // 拒绝 UNC 共享路径
  if (/^(?:\/\/|\\\\)/.test(decoded)) return null

  const { line, endLine } = parseLineFragment(fragment)
  const cleanForName = decoded.replace(/\\/g, '/').replace(/\/+$/, '')
  const fileName = cleanForName.split('/').filter(Boolean).pop() || decoded
  const kind = classifyDeliverableFileKind(cleanForName)

  return {
    path: decoded,
    source: 'file_uri',
    isVirtual: false,
    kind,
    line,
    endLine,
    isImage: LOCAL_IMAGE_EXT_RE.test(cleanForName),
    fileName,
  }
}

/**
 * 归一化本地/虚拟文件路径用于前端去重/匹配（统一正斜杠；Windows 盘符路径忽略大小写）。
 */
export function normalizeLocalPathKey(path: string | null | undefined): string {
  const cleaned = (path || '')
    .trim()
    .replace(/^sandbox:/i, '')
    .replace(/\\/g, '/')
  if (!cleaned) return ''
  return /^[A-Za-z]:\//.test(cleaned) ? cleaned.toLowerCase() : cleaned
}
