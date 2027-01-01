import { useState } from 'react'
import { Copy, Download, ExternalLink, ImageIcon, PanelRightOpen, Sparkles } from 'lucide-react'
import { useI18n } from '../i18n'
import { useCanvasStore } from '../stores/canvasStore'

/**
 * GeneratedImageCard — 在 chat 中渲染 generate_image 工具生成的图片。
 *
 * 协议：后端 generate_image 工具返回 result JSON 含 `_runtime_block: 'generated_image'`
 * sentinel + images[]（每项含 url 或 data_uri）+ prompt/model/provider 等元数据；
 * runtimeBlocks 识别后渲染本卡片（取代默认 ChainTool 的 tool_result UI）。
 *
 * 设计：
 * - 单图占满宽度；多图网格排列
 * - 每张图下方工具栏：新窗口打开 / 下载 / 复制链接
 * - 图加载失败（URL 过期 / 跨源）显示占位 + 提示
 * - 顶部显示 prompt + model 元信息
 */

export interface GeneratedImageItem {
  url?: string
  data_uri?: string
  display_type?: 'url' | 'b64'
  revised_prompt?: string
}

export interface GeneratedImagePayload {
  _runtime_block: 'generated_image'
  images: GeneratedImageItem[]
  prompt: string
  model: string
  provider: string
  size?: string
  count?: number
}

function imageSrc(item: GeneratedImageItem): string {
  return item.data_uri || item.url || ''
}

function SingleImage({
  item,
  index,
  prompt,
  onOpenInCanvas,
}: {
  item: GeneratedImageItem
  index: number
  prompt: string
  onOpenInCanvas?: (idx: number) => void
}) {
  const { t } = useI18n()
  const [loadError, setLoadError] = useState(false)
  const [copied, setCopied] = useState(false)
  const src = imageSrc(item)
  const isUrl = !!item.url && !item.data_uri

  const onCopy = async () => {
    if (!item.url) return
    try {
      await navigator.clipboard.writeText(item.url)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // 剪贴板失败：兜底无动作
    }
  }

  const onDownload = () => {
    const a = document.createElement('a')
    a.href = src
    a.download = `generated-${Date.now()}-${index}.png`
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  }

  return (
    <div className="gen-image-item">
      {loadError ? (
        <div className="gen-image-error">
          <ImageIcon size={20} />
          <div className="gen-image-error-text">
            {t('chatx.genImage.loadFailed')}
            {isUrl && t('chatx.genImage.loadFailedUrlHint')}
          </div>
        </div>
      ) : (
        <img
          className="gen-image-img"
          src={src}
          alt={item.revised_prompt || prompt}
          loading="lazy"
          referrerPolicy="no-referrer"
          style={onOpenInCanvas ? { cursor: 'zoom-in' } : undefined}
          onClick={onOpenInCanvas ? () => onOpenInCanvas(index) : undefined}
          onError={() => setLoadError(true)}
        />
      )}
      <div className="gen-image-actions">
        {onOpenInCanvas && (
          <button
            type="button"
            className="gen-image-btn"
            onClick={() => onOpenInCanvas(index)}
            title={t('canvas.card.openInCanvas')}
          >
            <PanelRightOpen size={13} />
          </button>
        )}
        <button
          type="button"
          className="gen-image-btn"
          onClick={() => window.open(src, '_blank', 'noopener,noreferrer')}
          title={t('chatx.genImage.openNewWindowTitle')}
        >
          <ExternalLink size={13} />
        </button>
        <button
          type="button"
          className="gen-image-btn"
          onClick={onDownload}
          title={t('chatx.genImage.downloadTitle')}
        >
          <Download size={13} />
        </button>
        {item.url && (
          <button
            type="button"
            className="gen-image-btn"
            onClick={onCopy}
            title={t('chatx.genImage.copyUrlTitle')}
          >
            <Copy size={13} />
            {copied && <span className="gen-image-copied">{t('chatx.genImage.copied')}</span>}
          </button>
        )}
      </div>
    </div>
  )
}

export function GeneratedImageCard({
  payload,
  scopeKey,
}: {
  payload: GeneratedImagePayload
  scopeKey?: string | null
}) {
  const { t } = useI18n()
  const images = Array.isArray(payload.images) ? payload.images : []
  const multi = images.length > 1

  const openInCanvas = scopeKey
    ? (startIdx: number) => {
        const store = useCanvasStore.getState()
        const resolvedImages = images
          .map((img, idx) => ({
            id: `gen-${idx + 1}`,
            src: imageSrc(img),
            rawUrl: img.url,
            title: `#${idx + 1}`,
            caption: img.revised_prompt || payload.prompt,
          }))
          .filter((x) => Boolean(x.src))
        if (resolvedImages.length === 0) return

        // 优先匹配历史已水合的同图集，否则新建 manual/tool 图集
        const existing = store.scopes[scopeKey]?.artifacts.find(
          (a) =>
            a.kind === 'gallery' &&
            a.versions.some((v) => v.images?.some((im) => im.src === resolvedImages[0].src)),
        )
        if (existing) {
          store.openCanvas(scopeKey, existing.id, { galleryIndex: startIdx })
          return
        }
        store.upsertArtifact(
          scopeKey,
          {
            id: `genimg-manual:${Date.now()}`,
            kind: 'gallery',
            title: payload.prompt ? payload.prompt.slice(0, 32) : `AI 绘图 (${resolvedImages.length})`,
            sourceOrigin: 'manual',
            version: {
              versionId: `genimg-manual-${Date.now()}`,
              createdAt: Date.now(),
              summary: payload.model ? `${payload.provider} · ${payload.model}` : undefined,
              images: resolvedImages,
            },
          },
          { open: true, focus: true, galleryIndex: startIdx },
        )
      }
    : undefined

  return (
    <div className="gen-image-card">
      <div className="gen-image-header">
        <span className="gen-image-badge" title={t('chatx.genImage.badgeTitle')}>
          <Sparkles size={11} />
          <span>{t('chatx.genImage.badgeLabel')}</span>
        </span>
        <span className="gen-image-model" title={`${payload.provider} · ${payload.model}`}>
          {payload.model}
        </span>
        {payload.size && <span className="gen-image-size">{payload.size}</span>}
        {openInCanvas && (
          <button
            type="button"
            className="gen-image-btn"
            style={{ marginLeft: 'auto' }}
            onClick={() => openInCanvas(0)}
            title={t('canvas.card.openInCanvas')}
          >
            <PanelRightOpen size={13} />
          </button>
        )}
      </div>
      {payload.prompt && (
        <div className="gen-image-prompt" title={payload.prompt}>
          {payload.prompt}
        </div>
      )}
      <div className={`gen-image-grid ${multi ? 'multi' : 'single'}`}>
        {images.map((item, idx) => (
          <SingleImage
            key={`gen-img-${idx}-${imageSrc(item).slice(-24)}`}
            item={item}
            index={idx}
            prompt={payload.prompt}
            onOpenInCanvas={openInCanvas}
          />
        ))}
      </div>
    </div>
  )
}

/** 尝试把 tool_result 解析成 GeneratedImage payload；不是则返 null。
 *
 * 协议：后端返 JSON 字符串含 `_runtime_block: 'generated_image'` sentinel。
 * 跟 BrowserPreviewCard 同款"工具结果 sentinel"模式。
 */
export function tryParseGeneratedImagePayload(raw: string | undefined | null):
  | GeneratedImagePayload
  | null {
  if (!raw || typeof raw !== 'string') return null
  // 快速排除：不含 sentinel
  if (!raw.includes('"_runtime_block"') || !raw.includes('"generated_image"')) return null
  try {
    const obj = JSON.parse(raw)
    if (!obj || typeof obj !== 'object') return null
    if (obj._runtime_block !== 'generated_image') return null
    if (!Array.isArray(obj.images) || obj.images.length === 0) return null
    return obj as GeneratedImagePayload
  } catch {
    return null
  }
}
