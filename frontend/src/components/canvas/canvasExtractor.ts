/**
 * 画布产出物自动提取器（单聊 Message[] + 议事厅 CollabBubble[] 通用）。
 *
 * V1.1 稳定性升级：
 * - 完整透传不可变版本快照字段（snapshot_id / snapshot_entry / snapshot_blob）
 * - 用确定性双 32-bit FNV-1a 内容指纹替代旧版「数量 + 长度」签名，彻底解决
 *   同数量换图（a.png → b.png）与等长改文（OLD → NEW）漏同步问题
 */

import type { Agent, ContentSegment, Message as ChatMessage } from '../../api/chat'
import {
  buildSessionCanvasAssetUrl,
  buildSessionOutputImageUrl,
  resolveCanvasAssetUrl,
  resolveCanvasPreviewUrl,
} from '../../api/canvas'
import { normalizeLocalPathKey, parseLocalFileHref } from '../../lib/localFileLinks'
import type { CollabBubble } from '../CollabMessageItem'
import { tryParseBrowserPreviewPayload } from '../BrowserPreviewCard'
import { tryParseGeneratedImagePayload } from '../GeneratedImageCard'
import { parseStoredRuntimeMessageContent } from '../runtimeMessageContent'
import type {
  CanvasArtifactUpsertInput,
  CanvasGalleryImage,
  CanvasSourceRoot,
  CanvasViewport,
} from '../../stores/canvasStore'

export interface CanvasArtifactPayloadImage {
  id?: string
  url: string
  asset_path?: string
  snapshot_blob?: string
  root_kind?: string
  source_root?: string
  source_rel_path?: string
  source_binding?: string
  title?: string
  caption?: string
}

export interface CanvasArtifactPayload {
  _runtime_block: 'canvas_artifact'
  canvas_id: string
  artifact_id: string
  kind: 'gallery' | 'html' | 'svg' | 'web' | 'markdown'
  title: string
  summary?: string
  viewport?: CanvasViewport | null
  ts?: number
  agent_id?: string | null
  session_id?: string | null
  instruction?: string
  // gallery
  images?: CanvasArtifactPayloadImage[]
  // html / svg / markdown
  format?: 'html' | 'svg'
  content?: string
  file_path?: string | null
  root_kind?: string | null
  source_root?: string | null
  source_rel_path?: string | null
  source_binding?: string | null
  snapshot_id?: string | null
  snapshot_entry?: string | null
  snapshot_warnings?: string[]
  preview_url?: string | null
  // web
  url?: string
  is_localhost?: boolean
  is_dev_port?: boolean
}

function normalizeSourceRoot(v: unknown): CanvasSourceRoot | undefined {
  if (v === 'outputs' || v === 'workspace' || v === 'virtual_workspace') return v
  return undefined
}

export function tryParseCanvasArtifactPayload(
  raw: string | undefined | null,
): CanvasArtifactPayload | null {
  if (!raw || typeof raw !== 'string') return null
  if (!raw.includes('"_runtime_block"') || !raw.includes('"canvas_artifact"')) return null
  try {
    const obj = JSON.parse(raw)
    if (!obj || typeof obj !== 'object') return null
    if (obj._runtime_block !== 'canvas_artifact') return null
    if (typeof obj.kind !== 'string' || !obj.kind) return null
    return obj as CanvasArtifactPayload
  } catch {
    return null
  }
}

/** 轻量确定性 64-bit（双 32-bit FNV-1a）内容指纹：避免用长度/数量代替内容一致性。 */
export function computeContentFingerprint(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5 ^ 0x9e3779b9
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (code + i) & 0xffff
    h2 = Math.imul(h2, 0x01000193)
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`
}

function buildItemSignature(entry: CanvasArtifactUpsertInput): string {
  const ver = entry.version
  const imagesDigest = ver.images
    ? ver.images
        .map(
          (img) =>
            `${img.id}\u0001${img.src}\u0001${img.rawUrl ?? ''}\u0001${img.assetPath ?? ''}\u0001${img.sourceRoot ?? ''}\u0001${img.sourceRelPath ?? ''}\u0001${img.sourceBinding ?? ''}\u0001${img.snapshotBlob ?? ''}\u0001${img.title ?? ''}\u0001${img.caption ?? ''}`,
        )
        .join('\u0002')
    : ''
  const rawBlob = [
    entry.id,
    entry.kind,
    entry.title,
    entry.sourceOrigin,
    ver.versionId,
    ver.agentId ?? '',
    ver.agentName ?? '',
    ver.summary ?? '',
    ver.viewport ?? '',
    ver.format ?? '',
    ver.filePath ?? '',
    ver.sourceRoot ?? '',
    ver.sourceRelPath ?? '',
    ver.sourceBinding ?? '',
    ver.snapshotId ?? '',
    ver.snapshotEntry ?? '',
    (ver.snapshotWarnings ?? []).join(';'),
    ver.previewUrl ?? '',
    ver.url ?? '',
    ver.isLocalhost ? '1' : '0',
    imagesDigest,
    ver.content ?? '',
  ].join('\u0000')
  return `${entry.id}:${ver.versionId}:${computeContentFingerprint(rawBlob)}`
}

function normalizeViewport(v: unknown): CanvasViewport | undefined {
  if (v === 'desktop' || v === 'tablet' || v === 'mobile' || v === 'card') return v
  return undefined
}

function parseUrlHostKey(url: string): string {
  try {
    const parsed = new URL(url)
    return `web:${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}`
  } catch {
    return `web:${url.slice(0, 48)}`
  }
}

function resolveMarkdownImageSrc(rawSrc: string, sessionId?: string | null): string {
  const trimmed = rawSrc.trim()
  if (!trimmed) return ''
  const sandboxMatch = trimmed.match(/^(?:sandbox:)?\/mnt\/user-data\/outputs\/([^?#]+)/i)
  if (sandboxMatch && sessionId) {
    try {
      const rel = decodeURIComponent(sandboxMatch[1].replace(/&amp;/g, '&'))
      return buildSessionOutputImageUrl(sessionId, rel)
    } catch {
      return buildSessionOutputImageUrl(sessionId, sandboxMatch[1])
    }
  }
  const localParsed = parseLocalFileHref(trimmed)
  if (localParsed && localParsed.isImage && sessionId) {
    return buildSessionCanvasAssetUrl(sessionId, localParsed.path)
  }
  if (/^\/sessions\/[^/]+\/(?:canvas-asset|output-image|canvas-snapshot\/blob)/i.test(trimmed)) {
    return resolveCanvasAssetUrl(trimmed)
  }
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('data:image/')) {
    return trimmed
  }
  return ''
}

function filenameFromSrc(rawSrc: string, fallback: string): string {
  const clean = rawSrc.split('?')[0].split('#')[0]
  const seg = clean.split('/').filter(Boolean).pop()
  if (!seg) return fallback
  try {
    return decodeURIComponent(seg).slice(0, 60)
  } catch {
    return seg.slice(0, 60)
  }
}

function stripMarkdownCodeForMediaScan(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '')
}

// 统一匹配 Markdown 图片 `![alt](src)` 与本地图片文件链接 `[label](file:///...ext)`（含尖括号包裹路径）
const MD_MEDIA_LINK_RE = /(!?)\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"([^"]*)")?\)/g
const FENCED_HTML_SVG_RE = /```(html|svg)\s*\r?\n([\s\S]*?)```/gi

interface ExtractionSourceMeta {
  messageId: string
  createdAt: number
  agentId?: string | null
  agentName?: string
  agentAvatar?: string
  sessionId?: string | null
}

function extractFromSegmentsAndText(
  segments: ContentSegment[],
  fallbackText: string,
  meta: ExtractionSourceMeta,
): CanvasArtifactUpsertInput[] {
  const out: CanvasArtifactUpsertInput[] = []
  const coveredImageKeys = new Set<string>()
  const textParts: string[] = []

  // 1) 扫描工具结果中的结构化 sentinel 块
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]
    if (seg.type === 'text' && typeof seg.content === 'string') {
      textParts.push(seg.content)
      continue
    }

    const rawResult =
      seg.type === 'tool_result'
        ? (typeof seg.content === 'string' ? seg.content : seg.result)
        : seg.toolCall?.result

    if (typeof rawResult !== 'string' || !rawResult) continue

    const canvasPayload = tryParseCanvasArtifactPayload(rawResult)
    if (canvasPayload) {
      const baseVersion = {
        versionId: canvasPayload.canvas_id || `${meta.messageId}-cvs-${i}`,
        createdAt: canvasPayload.ts ? Math.round(canvasPayload.ts * 1000) : meta.createdAt,
        sourceMessageId: meta.messageId,
        agentId: canvasPayload.agent_id ?? meta.agentId,
        agentName: meta.agentName,
        agentAvatar: meta.agentAvatar,
        summary: canvasPayload.summary || undefined,
        viewport: normalizeViewport(canvasPayload.viewport),
      }

      if (canvasPayload.kind === 'gallery') {
        const images: CanvasGalleryImage[] = (canvasPayload.images || [])
          .map((img, idx) => {
            const src = resolveCanvasAssetUrl(img.url)
            if (img.asset_path) coveredImageKeys.add(img.asset_path)
            if (img.url) coveredImageKeys.add(img.url)
            return {
              id: img.id || `img-${idx + 1}`,
              src,
              rawUrl: img.url,
              assetPath: img.asset_path,
              sourceRoot: normalizeSourceRoot(img.source_root ?? img.root_kind),
              sourceRelPath: img.source_rel_path || undefined,
              sourceBinding: img.source_binding || undefined,
              snapshotBlob: img.snapshot_blob,
              title: img.title || `#${idx + 1}`,
              caption: img.caption || undefined,
            }
          })
          .filter((img) => Boolean(img.src))

        if (images.length > 0) {
          out.push({
            id: `cvs:${canvasPayload.artifact_id || canvasPayload.canvas_id}`,
            kind: 'gallery',
            title: canvasPayload.title || `图集 (${images.length})`,
            sourceOrigin: 'tool',
            version: {
              ...baseVersion,
              images,
            },
          })
        }
      } else if (canvasPayload.kind === 'html' || canvasPayload.kind === 'svg') {
        out.push({
          id: `cvs:${canvasPayload.artifact_id || canvasPayload.canvas_id}`,
          kind: 'html',
          title: canvasPayload.title || (canvasPayload.kind === 'svg' ? 'SVG 预览' : 'HTML 预览'),
          sourceOrigin: 'tool',
          version: {
            ...baseVersion,
            format: canvasPayload.kind === 'svg' ? 'svg' : 'html',
            content: canvasPayload.content || '',
            filePath: canvasPayload.file_path || undefined,
            sourceRoot: normalizeSourceRoot(canvasPayload.source_root ?? canvasPayload.root_kind),
            sourceRelPath: canvasPayload.source_rel_path || undefined,
            sourceBinding: canvasPayload.source_binding || undefined,
            snapshotId: canvasPayload.snapshot_id || undefined,
            snapshotEntry: canvasPayload.snapshot_entry || undefined,
            snapshotWarnings:
              Array.isArray(canvasPayload.snapshot_warnings) && canvasPayload.snapshot_warnings.length > 0
                ? canvasPayload.snapshot_warnings
                : undefined,
            previewUrl: canvasPayload.preview_url
              ? resolveCanvasPreviewUrl(canvasPayload.preview_url)
              : undefined,
          },
        })
      } else if (canvasPayload.kind === 'web' && canvasPayload.url) {
        out.push({
          id: `cvs:${canvasPayload.artifact_id || parseUrlHostKey(canvasPayload.url)}`,
          kind: 'web',
          title: canvasPayload.title || canvasPayload.url,
          sourceOrigin: 'tool',
          version: {
            ...baseVersion,
            url: canvasPayload.url,
            isLocalhost: Boolean(canvasPayload.is_localhost),
            isDevPort: Boolean(canvasPayload.is_dev_port),
          },
        })
      } else if (canvasPayload.kind === 'markdown' && canvasPayload.content) {
        out.push({
          id: `cvs:${canvasPayload.artifact_id || canvasPayload.canvas_id}`,
          kind: 'markdown',
          title: canvasPayload.title || '文档预览',
          sourceOrigin: 'tool',
          version: {
            ...baseVersion,
            content: canvasPayload.content,
            filePath: canvasPayload.file_path || undefined,
            sourceRoot: normalizeSourceRoot(canvasPayload.source_root ?? canvasPayload.root_kind),
            sourceRelPath: canvasPayload.source_rel_path || undefined,
            sourceBinding: canvasPayload.source_binding || undefined,
          },
        })
      }
      continue
    }

    const browserPayload = tryParseBrowserPreviewPayload(rawResult)
    if (browserPayload) {
      out.push({
        id: parseUrlHostKey(browserPayload.url),
        kind: 'web',
        title: browserPayload.name || browserPayload.url,
        sourceOrigin: 'tool',
        version: {
          versionId: browserPayload.preview_id || `${meta.messageId}-web-${i}`,
          createdAt: browserPayload.ts ? Math.round(browserPayload.ts * 1000) : meta.createdAt,
          sourceMessageId: meta.messageId,
          agentId: browserPayload.agent_id ?? meta.agentId,
          agentName: meta.agentName,
          agentAvatar: meta.agentAvatar,
          url: browserPayload.url,
          isLocalhost: browserPayload.is_localhost,
          isDevPort: browserPayload.is_dev_port,
        },
      })
      continue
    }

    const genImgPayload = tryParseGeneratedImagePayload(rawResult)
    if (genImgPayload) {
      const images: CanvasGalleryImage[] = genImgPayload.images
        .map((img, idx) => {
          const src = img.data_uri || img.url || ''
          if (src) coveredImageKeys.add(src)
          return {
            id: `gen-${idx + 1}`,
            src,
            rawUrl: img.url,
            title: `#${idx + 1}`,
            caption: img.revised_prompt || genImgPayload.prompt,
          }
        })
        .filter((img) => Boolean(img.src))

      if (images.length > 0) {
        out.push({
          id: `genimg:${meta.messageId}:${i}`,
          kind: 'gallery',
          title: genImgPayload.prompt
            ? genImgPayload.prompt.slice(0, 32)
            : `AI 绘图 (${images.length})`,
          sourceOrigin: 'tool',
          version: {
            versionId: `${meta.messageId}-genimg-${i}`,
            createdAt: meta.createdAt,
            sourceMessageId: meta.messageId,
            agentId: meta.agentId,
            agentName: meta.agentName,
            agentAvatar: meta.agentAvatar,
            summary: genImgPayload.model ? `${genImgPayload.provider} · ${genImgPayload.model}` : undefined,
            images,
          },
        })
      }
    }
  }

  // 2) 扫描助手 Markdown 文本中的图片及受控文件链接：
  //    - 任意图片（![alt](...)、file:/// 图片、sandbox:/mnt/user-data/... 图片）聚合成图集；
  //    - 显式产出到 /mnt/user-data/outputs/ 的 HTML / SVG / Markdown 交付链接自动收录进画布；
  //    - 普通工作区 file:/// 代码/文档引用不强行占满画布标签（点击时可直接按需打开）。
  const combinedMarkdown = textParts.length > 0 ? textParts.join('\n') : fallbackText
  if (combinedMarkdown) {
    const mdImages: CanvasGalleryImage[] = []
    const coveredFileKeys = new Set<string>()
    for (const existing of out) {
      if (existing.version.filePath) {
        coveredFileKeys.add(normalizeLocalPathKey(existing.version.filePath))
      }
      if (existing.version.sourceRoot === 'outputs' && existing.version.sourceRelPath) {
        coveredFileKeys.add(normalizeLocalPathKey(`/mnt/user-data/outputs/${existing.version.sourceRelPath}`))
      }
    }

    const mediaScanText = stripMarkdownCodeForMediaScan(combinedMarkdown)
    MD_MEDIA_LINK_RE.lastIndex = 0
    let outputFileIdx = 0
    let m: RegExpExecArray | null
    while ((m = MD_MEDIA_LINK_RE.exec(mediaScanText)) !== null) {
      const isBang = m[1] === '!'
      const alt = (m[2] || '').trim()
      const rawSrc = (m[3] || m[4] || '').trim()
      const titleAttr = (m[5] || '').trim()
      if (!rawSrc || coveredImageKeys.has(rawSrc)) continue

      const localParsed = parseLocalFileHref(rawSrc)

      // 2a) outputs 目录下的 HTML / SVG / Markdown 交付链接（非 ![]() 嵌图语法）自动收录进画布
      if (
        !isBang
        && localParsed
        && localParsed.source === 'sandbox_outputs'
        && (localParsed.kind === 'html' || localParsed.kind === 'svg' || localParsed.kind === 'markdown')
        && meta.sessionId
      ) {
        const fileKey = normalizeLocalPathKey(localParsed.path)
        if (!fileKey || coveredFileKeys.has(fileKey)) continue
        coveredFileKeys.add(fileKey)
        outputFileIdx += 1
        const artifactTitle = alt || titleAttr || localParsed.fileName

        if (localParsed.kind === 'markdown') {
          out.push({
            id: `md-file:${fileKey}`,
            kind: 'markdown',
            title: artifactTitle,
            sourceOrigin: 'markdown',
            version: {
              versionId: `${meta.messageId}-out-md-${outputFileIdx}`,
              createdAt: meta.createdAt,
              sourceMessageId: meta.messageId,
              agentId: meta.agentId,
              agentName: meta.agentName,
              agentAvatar: meta.agentAvatar,
              filePath: localParsed.path,
              sourceRoot: 'outputs',
              sourceRelPath: localParsed.relPath,
            },
          })
        } else {
          out.push({
            id: `md-file:${fileKey}`,
            kind: 'html',
            title: artifactTitle,
            sourceOrigin: 'markdown',
            version: {
              versionId: `${meta.messageId}-out-${localParsed.kind}-${outputFileIdx}`,
              createdAt: meta.createdAt,
              sourceMessageId: meta.messageId,
              agentId: meta.agentId,
              agentName: meta.agentName,
              agentAvatar: meta.agentAvatar,
              format: localParsed.kind === 'svg' ? 'svg' : 'html',
              filePath: localParsed.path,
              sourceRoot: 'outputs',
              sourceRelPath: localParsed.relPath,
            },
          })
        }
        continue
      }

      // 普通 `[text](url)` 链接其余情况仅收录图片，避免把网页链接或工作区源码引用误当成图片
      if (!isBang && (!localParsed || !localParsed.isImage)) continue

      const localKey = localParsed ? normalizeLocalPathKey(localParsed.path) : ''
      if (localKey && coveredImageKeys.has(localKey)) continue

      const resolved = resolveMarkdownImageSrc(rawSrc, meta.sessionId)
      if (!resolved || coveredImageKeys.has(resolved)) continue

      coveredImageKeys.add(rawSrc)
      coveredImageKeys.add(resolved)
      if (localKey) coveredImageKeys.add(localKey)

      mdImages.push({
        id: `md-img-${mdImages.length + 1}`,
        src: resolved,
        rawUrl: rawSrc,
        localPath: localParsed && !localParsed.isVirtual ? localParsed.path : undefined,
        assetPath: localParsed?.path,
        sourceRoot: localParsed?.sourceRoot,
        sourceRelPath: localParsed?.relPath,
        title: alt || titleAttr || localParsed?.fileName || filenameFromSrc(rawSrc, `图片 ${mdImages.length + 1}`),
        caption: titleAttr && titleAttr !== alt ? titleAttr : undefined,
      })
    }

    if (mdImages.length > 0) {
      out.push({
        id: `md-gallery:${meta.messageId}`,
        kind: 'gallery',
        title:
          mdImages.length === 1
            ? (mdImages[0].title || '图片预览')
            : `${mdImages[0].title || '图集'} (${mdImages.length} 张)`,
        sourceOrigin: 'markdown',
        version: {
          versionId: `${meta.messageId}-md-gallery`,
          createdAt: meta.createdAt,
          sourceMessageId: meta.messageId,
          agentId: meta.agentId,
          agentName: meta.agentName,
          agentAvatar: meta.agentAvatar,
          images: mdImages,
        },
      })
    }

    // 3) 扫描完整 HTML / SVG 代码块（提高自动收录门槛，避免报告/教程里的短小示例片段误占画布标签；
    //    任意 html/svg 代码块仍保留右上角手动「画布预览」按钮可随点随看）
    FENCED_HTML_SVG_RE.lastIndex = 0
    let codeIdx = 0
    let cm: RegExpExecArray | null
    while ((cm = FENCED_HTML_SVG_RE.exec(combinedMarkdown)) !== null) {
      const fmt = cm[1].toLowerCase() === 'svg' ? 'svg' : 'html'
      const body = (cm[2] || '').trim()
      const isCompleteDoc =
        fmt === 'svg'
          ? /<svg\b[\s\S]*<\/svg>/i.test(body) && body.length >= 60
          : (body.length >= 60 && /<!doctype\s+html|<html\b|<body\b/i.test(body)) ||
            (body.length >= 160 && /<(?:div|section|main|article|table|canvas|style|form|header)\b/i.test(body))
      if (!isCompleteDoc) continue
      if (out.some((item) => item.kind === 'html' && item.version.content?.trim() === body)) {
        continue
      }
      codeIdx += 1
      const titleMatch = body.match(/<title[^>]*>([^<]{1,60})<\/title>/i)
      const derivedTitle = titleMatch?.[1]?.trim() || (fmt === 'svg' ? `SVG 代码 #${codeIdx}` : `HTML 预览 #${codeIdx}`)
      out.push({
        id: `md-code:${meta.messageId}:${fmt}:${codeIdx}`,
        kind: 'html',
        title: derivedTitle,
        sourceOrigin: 'markdown',
        version: {
          versionId: `${meta.messageId}-code-${fmt}-${codeIdx}`,
          createdAt: meta.createdAt,
          sourceMessageId: meta.messageId,
          agentId: meta.agentId,
          agentName: meta.agentName,
          agentAvatar: meta.agentAvatar,
          format: fmt,
          content: body,
        },
      })
    }
  }

  return out
}

export function extractCanvasArtifactsFromChatMessages(
  messages: ChatMessage[],
  opts: {
    sessionId?: string | null
    agents?: Agent[]
    defaultAgent?: Agent | null
  } = {},
): { items: CanvasArtifactUpsertInput[]; signature: string } {
  const items: CanvasArtifactUpsertInput[] = []
  const sigParts: string[] = []
  const agentMap = new Map<string, Agent>()
  for (const a of opts.agents || []) {
    agentMap.set(a.id, a)
  }

  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    const segments = Array.isArray(msg.segments) ? msg.segments : []
    const fallbackText = segments.length === 0
      ? parseStoredRuntimeMessageContent(msg.content || '').text
      : ''
    const agent = (msg.agent_id ? agentMap.get(msg.agent_id) : null) || opts.defaultAgent || null
    const ts = msg.timestamp ? Date.parse(msg.timestamp) || Date.now() : Date.now()

    const extracted = extractFromSegmentsAndText(segments, fallbackText, {
      messageId: String(msg.id),
      createdAt: ts,
      agentId: agent?.id ?? msg.agent_id ?? null,
      agentName: agent?.name,
      agentAvatar: agent?.avatar_url || agent?.avatar,
      sessionId: opts.sessionId,
    })

    for (const entry of extracted) {
      items.push(entry)
      sigParts.push(buildItemSignature(entry))
    }
  }

  return {
    items,
    signature: sigParts.join('|'),
  }
}

export function extractCanvasArtifactsFromCollabBubbles(
  bubbles: CollabBubble[],
  opts: { sessionId?: string | null } = {},
): { items: CanvasArtifactUpsertInput[]; signature: string } {
  const items: CanvasArtifactUpsertInput[] = []
  const sigParts: string[] = []

  for (let idx = 0; idx < bubbles.length; idx += 1) {
    const bubble = bubbles[idx]
    if (
      !bubble ||
      bubble.agentId === 'user' ||
      bubble.agentId === '__user__' ||
      bubble.agentId === 'system' ||
      bubble.agentId === '__system__'
    ) {
      continue
    }
    const segments = Array.isArray(bubble.segments) ? bubble.segments : []
    const extracted = extractFromSegmentsAndText(segments, bubble.content || '', {
      messageId: bubble.id,
      createdAt: Date.now() - (bubbles.length - idx),
      agentId: bubble.agentId,
      agentName: bubble.agentName,
      agentAvatar: bubble.avatarUrl || bubble.avatar,
      sessionId: opts.sessionId,
    })

    for (const entry of extracted) {
      items.push(entry)
      sigParts.push(buildItemSignature(entry))
    }
  }

  return {
    items,
    signature: sigParts.join('|'),
  }
}
