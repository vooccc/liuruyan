/**
 * 共创画布源文件路径解析与剪贴板工具（canvasSourcePath.ts）。
 *
 * 解决画布页面（HTML / SVG / Markdown / 图集 / 网页）在「虚拟路径 / 相对路径 / 历史快照 / 本机绝对路径」
 * 多种来源下的统一解析：
 * - 优先向后端解析为本机真实绝对路径（如 `D:\...\outputs\demo.html` 或 `D:\...\workspace\page.html`），
 *   避免把 `/mnt/user-data/outputs/...` 或裸相对路径直接复制给外部工具/AI 导致无法读取；
 * - 若当前查看的是已被后续版本覆盖的历史快照，优先返回该版本不可变快照的真实磁盘路径；
 * - 内联 `canvas_present` 产物若有 `snapshotId`，同样解析为真实快照文件磁盘路径；
 * - 纯 Markdown 代码块（无文件也无快照）明确识别为无可复制源文件，不显示失效按钮。
 */

import {
  resolveCanvasQuoteOnBackend,
  resolveSessionCanvasFile,
} from '../../api/canvas'
import { normalizeLocalPathKey, parseLocalFileHref } from '../../lib/localFileLinks'
import type {
  CanvasArtifact,
  CanvasArtifactVersion,
  CanvasGalleryImage,
} from '../../stores/canvasStore'

export interface ResolvedCanvasSourceTarget {
  /** 实际复制到剪贴板的完整路径或链接（本地文件优先为本机真实绝对路径） */
  value: string
  /** 来源分类：editable=可编辑源文件，snapshot=历史/内联快照文件，url=网页/远程链接，raw=原始路径兜底 */
  kind: 'editable' | 'snapshot' | 'url' | 'raw'
  /** 是否为本机真实磁盘路径（可用于「在文件夹中显示」） */
  isLocalFile: boolean
}

function stripArtifactPrefix(id: string): string {
  return id.startsWith('cvs:') ? id.slice(4) : id
}

function isVirtualSandboxPath(path: string): boolean {
  return /^(?:sandbox:)?\/mnt\/user-data\/(?:outputs|workspace)\//i.test(path.trim())
}

export function isLikelyAbsoluteLocalPath(path: string | undefined | null): boolean {
  const cleaned = (path || '').trim()
  if (!cleaned || isVirtualSandboxPath(cleaned)) return false
  if (/^https?:\/\//i.test(cleaned) || cleaned.startsWith('data:') || cleaned.startsWith('blob:')) {
    return false
  }
  return /^[A-Za-z]:[\\/]/.test(cleaned) || (cleaned.startsWith('/') && !cleaned.startsWith('//'))
}

/** 提取用于界面展示的简短文件名（或 URL 末段），完整路径通过 tooltip / 复制提供。 */
export function getShortFileNameFromPath(pathOrUrl: string | undefined | null): string {
  const raw = (pathOrUrl || '').trim()
  if (!raw) return ''
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw)
      const tail = u.pathname && u.pathname !== '/' ? u.pathname : ''
      return `${u.host}${tail}`.slice(0, 48)
    } catch {
      return raw.slice(0, 48)
    }
  }
  const clean = raw.split('?')[0].split('#')[0].replace(/\\/g, '/').replace(/\/+$/, '')
  const seg = clean.split('/').filter(Boolean).pop()
  if (!seg) return raw.slice(0, 48)
  try {
    return decodeURIComponent(seg)
  } catch {
    return seg
  }
}

function getGalleryActiveImage(
  version: CanvasArtifactVersion | null | undefined,
  activeImage?: CanvasGalleryImage | null,
): CanvasGalleryImage | null {
  if (activeImage) return activeImage
  return version?.images?.[0] ?? null
}

function extractRawGalleryLocalPath(img: CanvasGalleryImage | null): string | undefined {
  if (!img) return undefined
  const parsedRaw = img.rawUrl ? parseLocalFileHref(img.rawUrl) : null
  const candidate = img.localPath || parsedRaw?.path || img.assetPath
  return candidate?.trim() || undefined
}

/** 快速同步判断当前产出物/版本是否具备可复制的源文件地址或链接。 */
export function hasCopyableCanvasSource(
  artifact: CanvasArtifact | null | undefined,
  version: CanvasArtifactVersion | null | undefined,
  activeImage?: CanvasGalleryImage | null,
): boolean {
  if (!artifact || !version) return false
  if (artifact.kind === 'web') {
    return Boolean(version.url?.trim())
  }
  if (artifact.kind === 'gallery') {
    const img = getGalleryActiveImage(version, activeImage)
    if (!img) return false
    return Boolean(
      img.localPath?.trim() ||
        img.assetPath?.trim() ||
        img.sourceRelPath?.trim() ||
        img.snapshotBlob?.trim() ||
        img.rawUrl?.trim() ||
        img.src?.trim(),
    )
  }
  return Boolean(
    version.filePath?.trim() ||
      version.sourceRelPath?.trim() ||
      version.snapshotId?.trim(),
  )
}

/** 同步提取路径提示文案（用于悬停 tooltip 或异步解析前的占位展示）。 */
export function getDisplaySourcePathHint(
  artifact: CanvasArtifact | null | undefined,
  version: CanvasArtifactVersion | null | undefined,
  activeImage?: CanvasGalleryImage | null,
): string {
  if (!artifact || !version) return ''
  if (artifact.kind === 'web') {
    return (version.url || '').trim()
  }
  if (artifact.kind === 'gallery') {
    const img = getGalleryActiveImage(version, activeImage)
    if (!img) return ''
    return (
      extractRawGalleryLocalPath(img) ||
      img.sourceRelPath ||
      img.rawUrl ||
      img.src ||
      ''
    ).trim()
  }
  return (
    version.filePath ||
    version.sourceRelPath ||
    (version.snapshotId ? version.snapshotEntry || 'index.html' : '')
  ).trim()
}

function buildVersionFileIdentity(
  version: CanvasArtifactVersion,
  activeImage?: CanvasGalleryImage | null,
): string {
  if (activeImage) {
    if (activeImage.sourceRoot && activeImage.sourceRelPath) {
      return `${activeImage.sourceRoot}:${normalizeLocalPathKey(activeImage.sourceRelPath)}`
    }
    const raw = extractRawGalleryLocalPath(activeImage)
    return raw ? normalizeLocalPathKey(raw) : ''
  }
  if (version.sourceRoot && version.sourceRelPath) {
    return `${version.sourceRoot}:${normalizeLocalPathKey(version.sourceRelPath)}`
  }
  return version.filePath ? normalizeLocalPathKey(version.filePath) : ''
}

/**
 * 判断当前查看的版本是否是“被后续版本覆写了同一源文件”的历史版本。
 * 若是，则磁盘原文件已变为新版内容，优先返回该历史版本的不可变快照路径。
 */
export function isOverwrittenHistoryVersion(
  artifact: CanvasArtifact,
  version: CanvasArtifactVersion,
  activeImage?: CanvasGalleryImage | null,
): boolean {
  if (artifact.versions.length <= 1) return false
  const curIdx = artifact.versions.findIndex((v) => v.versionId === version.versionId)
  if (curIdx < 0 || curIdx >= artifact.versions.length - 1) return false

  const curId = buildVersionFileIdentity(version, activeImage)
  if (!curId) return false

  for (let i = curIdx + 1; i < artifact.versions.length; i += 1) {
    const laterVer = artifact.versions[i]
    if (artifact.kind === 'gallery' && activeImage) {
      const laterImgs = laterVer.images ?? []
      for (const laterImg of laterImgs) {
        if (buildVersionFileIdentity(laterVer, laterImg) === curId) {
          return true
        }
      }
    } else if (buildVersionFileIdentity(laterVer) === curId) {
      return true
    }
  }
  return false
}

/**
 * 解析画布页面/图片对应的真实可复制路径或链接。
 */
export async function resolveCanvasSourceTarget(params: {
  artifact: CanvasArtifact
  version: CanvasArtifactVersion
  sessionId?: string | null
  activeImage?: CanvasGalleryImage | null
}): Promise<ResolvedCanvasSourceTarget | null> {
  const { artifact, version, sessionId, activeImage } = params

  // 1) 网页视图：直接返回 URL
  if (artifact.kind === 'web') {
    const url = (version.url || '').trim()
    return url ? { value: url, kind: 'url', isLocalFile: false } : null
  }

  // 2) 多图画廊：优先解析当前图片的本机绝对路径（或不可变快照路径），远程图返回 URL
  if (artifact.kind === 'gallery') {
    const img = getGalleryActiveImage(version, activeImage)
    if (!img) return null
    const parsedRaw = img.rawUrl ? parseLocalFileHref(img.rawUrl) : null
    const rawFile = extractRawGalleryLocalPath(img)
    const hasLocalSource = Boolean(
      rawFile || img.sourceRoot || img.sourceRelPath || img.snapshotBlob,
    )

    if (!hasLocalSource) {
      const remoteUrl = (img.rawUrl || img.src || '').trim()
      return remoteUrl ? { value: remoteUrl, kind: 'url', isLocalFile: false } : null
    }

    if (sessionId) {
      const useSourceRoot =
        img.sourceRoot && (img.sourceRelPath || !isLikelyAbsoluteLocalPath(rawFile))
          ? img.sourceRoot
          : undefined
      const resolved = await resolveCanvasQuoteOnBackend(sessionId, {
        artifact_id: stripArtifactPrefix(artifact.id),
        version_id: version.versionId,
        kind: 'gallery',
        title: artifact.title,
        image_id: img.id,
        asset_path: rawFile,
        source_root: useSourceRoot,
        source_rel_path: img.sourceRelPath,
        source_binding: img.sourceBinding,
        snapshot_blob: img.snapshotBlob,
      })

      const overwritten = isOverwrittenHistoryVersion(artifact, version, img)
      if (overwritten && resolved?.snapshot_exists && resolved.resolved_snapshot_path) {
        return {
          value: resolved.resolved_snapshot_path,
          kind: 'snapshot',
          isLocalFile: true,
        }
      }
      if (resolved?.editable_available && resolved.resolved_editable_path) {
        return {
          value: resolved.resolved_editable_path,
          kind: 'editable',
          isLocalFile: true,
        }
      }
      if (!img.sourceBinding && rawFile) {
        const fileRes = await resolveSessionCanvasFile(sessionId, rawFile)
        if (fileRes?.local_path) {
          return {
            value: fileRes.local_path,
            kind: 'editable',
            isLocalFile: true,
          }
        }
      }
      if (resolved?.snapshot_exists && resolved.resolved_snapshot_path) {
        return {
          value: resolved.resolved_snapshot_path,
          kind: 'snapshot',
          isLocalFile: true,
        }
      }
    }

    if (img.localPath?.trim()) {
      return { value: img.localPath.trim(), kind: 'raw', isLocalFile: true }
    }
    if (parsedRaw && !parsedRaw.isVirtual) {
      return { value: parsedRaw.path, kind: 'raw', isLocalFile: true }
    }
    if (rawFile) {
      return {
        value: rawFile,
        kind: 'raw',
        isLocalFile: isLikelyAbsoluteLocalPath(rawFile),
      }
    }
    const fallbackUrl = (img.rawUrl || img.src || '').trim()
    return fallbackUrl ? { value: fallbackUrl, kind: 'url', isLocalFile: false } : null
  }

  // 3) HTML / SVG / Markdown 页面
  const rawFile = version.filePath?.trim() || undefined
  const hasAnyFileOrSnapshot = Boolean(
    rawFile || version.sourceRelPath?.trim() || version.snapshotId?.trim(),
  )
  if (!hasAnyFileOrSnapshot) {
    return null
  }

  if (sessionId) {
    const useSourceRoot =
      version.sourceRoot && (version.sourceRelPath || !isLikelyAbsoluteLocalPath(rawFile))
        ? version.sourceRoot
        : undefined
    const resolved = await resolveCanvasQuoteOnBackend(sessionId, {
      artifact_id: stripArtifactPrefix(artifact.id),
      version_id: version.versionId,
      kind: artifact.kind,
      title: artifact.title,
      file_path: rawFile,
      source_root: useSourceRoot,
      source_rel_path: version.sourceRelPath,
      source_binding: version.sourceBinding,
      snapshot_id: version.snapshotId,
      snapshot_entry: version.snapshotEntry,
    })

    const overwritten = isOverwrittenHistoryVersion(artifact, version)
    if (overwritten && resolved?.snapshot_exists && resolved.resolved_snapshot_path) {
      return {
        value: resolved.resolved_snapshot_path,
        kind: 'snapshot',
        isLocalFile: true,
      }
    }
    if (resolved?.editable_available && resolved.resolved_editable_path) {
      return {
        value: resolved.resolved_editable_path,
        kind: 'editable',
        isLocalFile: true,
      }
    }
    if (!version.sourceBinding && rawFile) {
      const fileRes = await resolveSessionCanvasFile(sessionId, rawFile)
      if (fileRes?.local_path) {
        return {
          value: fileRes.local_path,
          kind: 'editable',
          isLocalFile: true,
        }
      }
    }
    if (resolved?.snapshot_exists && resolved.resolved_snapshot_path) {
      return {
        value: resolved.resolved_snapshot_path,
        kind: 'snapshot',
        isLocalFile: true,
      }
    }
  }

  if (rawFile) {
    return {
      value: rawFile,
      kind: 'raw',
      isLocalFile: isLikelyAbsoluteLocalPath(rawFile),
    }
  }
  if (version.sourceRelPath?.trim()) {
    return {
      value: version.sourceRelPath.trim(),
      kind: 'raw',
      isLocalFile: false,
    }
  }
  return null
}

/**
 * 可靠写入系统剪贴板：优先 Clipboard API，若异步解析后触发浏览器用户手势限制则自动降级 textarea copy。
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 降级到传统选区复制
  }
  if (typeof document === 'undefined' || !document.body) return false
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '-9999px'
    ta.style.left = '-9999px'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    ta.setSelectionRange(0, text.length)
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}
