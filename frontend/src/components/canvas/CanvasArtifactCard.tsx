import { Code2, FileText, Globe, Image as ImagesIcon, PanelRightOpen, Sparkles } from 'lucide-react'
import { resolveCanvasAssetUrl } from '../../api/canvas'
import { useI18n } from '../../i18n'
import { useCanvasStore } from '../../stores/canvasStore'
import type { CanvasArtifactPayload } from './canvasExtractor'

interface CanvasArtifactCardProps {
  payload: CanvasArtifactPayload
  scopeKey?: string | null
}

function getKindMeta(kind: CanvasArtifactPayload['kind']) {
  switch (kind) {
    case 'gallery':
      return { Icon: ImagesIcon, tone: 'gallery' }
    case 'html':
    case 'svg':
      return { Icon: Code2, tone: 'html' }
    case 'web':
      return { Icon: Globe, tone: 'web' }
    default:
      return { Icon: FileText, tone: 'markdown' }
  }
}

/**
 * 聊天流内的紧凑产出卡：渲染 `_runtime_block: 'canvas_artifact'`。
 * 点击卡片任意处或按钮，立即打开右侧共创画布并聚焦至对应产出物与版本。
 */
export function CanvasArtifactCard({ payload, scopeKey }: CanvasArtifactCardProps) {
  const { t } = useI18n()
  const effectiveScope = scopeKey || payload.session_id || ''
  const targetArtifactId = `cvs:${payload.artifact_id || payload.canvas_id}`

  const versionCount = useCanvasStore((state) => {
    if (!effectiveScope) return 0
    const found = state.scopes[effectiveScope]?.artifacts.find((a) => a.id === targetArtifactId)
    return found?.versions.length ?? 0
  })

  const matchingVersionIdx = useCanvasStore((state) => {
    if (!effectiveScope) return -1
    const found = state.scopes[effectiveScope]?.artifacts.find((a) => a.id === targetArtifactId)
    if (!found) return -1
    return found.versions.findIndex((v) => v.versionId === payload.canvas_id)
  })

  const { Icon, tone } = getKindMeta(payload.kind)
  const previewImages = (payload.images || []).slice(0, 4)
  const imageCount = payload.images?.length ?? 0

  const kindLabel =
    payload.kind === 'gallery'
      ? t('canvas.kind.galleryCount', { count: imageCount })
      : payload.kind === 'svg'
        ? 'SVG'
        : payload.kind === 'html'
          ? 'HTML'
          : payload.kind === 'web'
            ? (payload.is_localhost ? 'localhost' : 'web')
            : t('canvas.kind.markdown')

  const handleOpen = () => {
    if (!effectiveScope) return
    const store = useCanvasStore.getState()
    const existing = store.scopes[effectiveScope]?.artifacts.find((a) => a.id === targetArtifactId)
    if (existing) {
      store.openCanvas(effectiveScope, targetArtifactId, {
        versionIndex: matchingVersionIdx >= 0 ? matchingVersionIdx : undefined,
      })
      return
    }
    // 兜底：若尚未被 extractor 水合，直接写入后打开
    const normalizedKind = payload.kind === 'svg' ? 'html' : payload.kind
    store.upsertArtifact(
      effectiveScope,
      {
        id: targetArtifactId,
        kind: normalizedKind,
        title: payload.title || kindLabel,
        sourceOrigin: 'tool',
        version: {
          versionId: payload.canvas_id,
          createdAt: payload.ts ? Math.round(payload.ts * 1000) : Date.now(),
          agentId: payload.agent_id,
          summary: payload.summary,
          viewport: payload.viewport || undefined,
          format: payload.kind === 'svg' ? 'svg' : payload.kind === 'html' ? 'html' : undefined,
          content: payload.content,
          filePath: payload.file_path || undefined,
          sourceRoot:
            payload.source_root === 'outputs' ||
            payload.source_root === 'workspace' ||
            payload.source_root === 'virtual_workspace'
              ? payload.source_root
              : payload.root_kind === 'outputs' ||
                  payload.root_kind === 'workspace' ||
                  payload.root_kind === 'virtual_workspace'
                ? payload.root_kind
                : undefined,
          sourceRelPath: payload.source_rel_path || undefined,
          sourceBinding: payload.source_binding || undefined,
          snapshotId: payload.snapshot_id || undefined,
          snapshotEntry: payload.snapshot_entry || undefined,
          snapshotWarnings:
            Array.isArray(payload.snapshot_warnings) && payload.snapshot_warnings.length > 0
              ? payload.snapshot_warnings
              : undefined,
          previewUrl: payload.preview_url || undefined,
          url: payload.url,
          isLocalhost: payload.is_localhost,
          isDevPort: payload.is_dev_port,
          images: (payload.images || []).map((img, idx) => ({
            id: img.id || `img-${idx + 1}`,
            src: resolveCanvasAssetUrl(img.url),
            rawUrl: img.url,
            assetPath: img.asset_path,
            sourceRoot:
              img.source_root === 'outputs' ||
              img.source_root === 'workspace' ||
              img.source_root === 'virtual_workspace'
                ? img.source_root
                : img.root_kind === 'outputs' ||
                    img.root_kind === 'workspace' ||
                    img.root_kind === 'virtual_workspace'
                  ? img.root_kind
                  : undefined,
            sourceRelPath: img.source_rel_path || undefined,
            sourceBinding: img.source_binding || undefined,
            snapshotBlob: img.snapshot_blob,
            title: img.title,
            caption: img.caption,
          })),
        },
      },
      { open: true, focus: true },
    )
  }

  return (
    <div
      className={`canvas-chat-card is-${tone}`}
      role="button"
      tabIndex={0}
      onClick={handleOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          handleOpen()
        }
      }}
    >
      <div className="canvas-chat-card-head">
        <span className={`canvas-chat-card-icon is-${tone}`} aria-hidden="true">
          <Icon size={15} />
        </span>
        <div className="canvas-chat-card-info">
          <div className="canvas-chat-card-title-row">
            <span className="canvas-chat-card-title">{payload.title || kindLabel}</span>
            <span className="canvas-chat-card-badge">{kindLabel}</span>
            {versionCount > 1 && matchingVersionIdx >= 0 && (
              <span className="canvas-chat-card-ver">v{matchingVersionIdx + 1}</span>
            )}
          </div>
          {(payload.summary || payload.url || payload.file_path) && (
            <div className="canvas-chat-card-sub">
              {payload.summary || payload.url || payload.file_path}
            </div>
          )}
        </div>
        <button
          type="button"
          className="canvas-chat-card-open"
          onClick={(e) => {
            e.stopPropagation()
            handleOpen()
          }}
        >
          <PanelRightOpen size={13.5} />
          <span>{t('canvas.card.openInCanvas')}</span>
        </button>
      </div>

      {payload.kind === 'gallery' && previewImages.length > 0 && (
        <div className="canvas-chat-card-thumbs">
          {previewImages.map((img, idx) => (
            <div key={img.id || idx} className="canvas-chat-card-thumb">
              <img
                src={resolveCanvasAssetUrl(img.url)}
                alt={img.title || `#${idx + 1}`}
                loading="lazy"
              />
            </div>
          ))}
          {imageCount > 4 && (
            <div className="canvas-chat-card-more">
              <Sparkles size={12} />
              <span>+{imageCount - 4}</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
