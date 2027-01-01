import { Code2, FileText, Globe, Image as ImageIcon, X } from 'lucide-react'
import { resolveCanvasQuoteOnBackend } from '../../api/canvas'
import { useI18n } from '../../i18n'
import {
  EMPTY_CANVAS_SCOPE,
  useCanvasStore,
  type CanvasArtifactKind,
  type CanvasComposerQuote,
} from '../../stores/canvasStore'

function QuoteKindIcon({ kind }: { kind: CanvasArtifactKind }) {
  switch (kind) {
    case 'gallery':
      return <ImageIcon size={12} />
    case 'html':
      return <Code2 size={12} />
    case 'web':
      return <Globe size={12} />
    default:
      return <FileText size={12} />
  }
}

interface CanvasQuoteChipsProps {
  scopeKey: string | null | undefined
}

/**
 * 渲染在单聊 / 议事厅输入框上方的结构化画布引用胶囊：
 * 界面上只展示简洁可读标签（如「首页设计 · 韩清雪 · v2 · 第 4 张」），
 * 实际发送时附带结构化 JSON 与后端解析后的快照/可编辑路径。
 */
export function CanvasQuoteChips({ scopeKey }: CanvasQuoteChipsProps) {
  const { t } = useI18n()
  const quotes = useCanvasStore((s) =>
    scopeKey ? (s.scopes[scopeKey]?.composerQuotes ?? EMPTY_CANVAS_SCOPE.composerQuotes) : EMPTY_CANVAS_SCOPE.composerQuotes,
  )
  const removeChip = useCanvasStore((s) => s.removeComposerQuoteChip)
  const openCanvas = useCanvasStore((s) => s.openCanvas)

  if (!scopeKey || quotes.length === 0) return null

  return (
    <div className="canvas-quote-chips" role="list" aria-label={t('canvas.quote.chipsAria')}>
      {quotes.map((q) => (
        <span key={q.key} className="canvas-quote-chip" role="listitem">
          <button
            type="button"
            className="canvas-quote-chip-main"
            onClick={() =>
              openCanvas(scopeKey, q.ref.artifactId, {
                versionId: q.ref.versionId,
                galleryIndex: q.ref.imageIndex,
              })
            }
            title={q.text}
          >
            <span className="canvas-quote-chip-icon" aria-hidden="true">
              <QuoteKindIcon kind={q.ref.kind} />
            </span>
            <span className="canvas-quote-chip-label">{q.displayLabel}</span>
          </button>
          <button
            type="button"
            className="canvas-quote-chip-remove"
            onClick={() => removeChip(scopeKey, q.key)}
            aria-label={t('canvas.common.remove')}
            title={t('canvas.common.remove')}
          >
            <X size={11.5} />
          </button>
        </span>
      ))}
    </div>
  )
}

/**
 * 将当前输入框挂载的结构化画布引用，结合后端解析结果封装成发送前缀（<details class="liuruyan-canvas-ref">）：
 * - 用户侧聊天泡泡自动折叠呈现为简洁胶囊「🎨 画布引用：...」
 * - 模型侧直接拿到精确的 artifact_id / version_id / producer_id / image_id / 可编辑路径与不可变快照路径
 */
export async function buildStructuredCanvasQuotePrefix(
  sessionId: string | null | undefined,
  quotes: CanvasComposerQuote[],
): Promise<string> {
  if (!quotes || quotes.length === 0) return ''

  const resolvedList = await Promise.all(
    quotes.map(async (q) => {
      const r = q.ref
      const backendResolved = sessionId
        ? await resolveCanvasQuoteOnBackend(sessionId, {
            artifact_id: r.logicalId,
            version_id: r.versionId,
            kind: r.kind,
            title: r.title,
            producer_id: r.producerId ?? undefined,
            producer_name: r.producerName,
            source_message_id: r.sourceMessageId,
            image_id: r.imageId,
            image_index: r.imageIndex,
            image_title: r.imageTitle,
            asset_path: r.assetPath,
            file_path: r.filePath,
            source_root: r.sourceRoot,
            source_rel_path: r.sourceRelPath,
            source_binding: r.sourceBinding,
            snapshot_id: r.snapshotId,
            snapshot_entry: r.snapshotEntry,
            snapshot_blob: r.snapshotBlob,
            url: r.url,
            viewport: r.viewport,
          })
        : null

      const structured: Record<string, unknown> = {
        artifact_id: r.logicalId,
        version_id: r.versionId,
        version: r.versionNumber,
        kind: r.kind,
        title: r.title,
      }
      if (r.producerId) structured.producer_id = r.producerId
      if (r.producerName) structured.producer_name = r.producerName
      if (r.sourceMessageId) structured.source_message_id = r.sourceMessageId
      if (r.imageId) structured.image_id = r.imageId
      if (typeof r.imageIndex === 'number') structured.image_index = r.imageIndex + 1
      if (r.imageTitle) structured.image_title = r.imageTitle
      if (r.sourceRoot) structured.source_root = r.sourceRoot
      if (r.sourceRelPath) structured.source_rel_path = r.sourceRelPath
      if (r.filePath || r.assetPath) structured.editable_path = r.filePath || r.assetPath
      if (backendResolved?.resolved_editable_path) {
        structured.resolved_editable_path = backendResolved.resolved_editable_path
      }
      if (backendResolved && typeof backendResolved.editable_available === 'boolean') {
        structured.editable_available = backendResolved.editable_available
        if (!backendResolved.editable_available && backendResolved.editable_unavailable_reason) {
          structured.editable_unavailable_reason = backendResolved.editable_unavailable_reason
        }
      }
      if (backendResolved?.resolved_snapshot_path) {
        structured.resolved_snapshot_path = backendResolved.resolved_snapshot_path
      } else if (r.snapshotId) {
        structured.snapshot_id = r.snapshotId
      }
      if (r.url) structured.url = r.url
      if (r.viewport && r.viewport !== 'desktop') structured.viewport = r.viewport

      return {
        label: q.displayLabel,
        structured,
      }
    }),
  )

  const summaryTitle = resolvedList.map((item) => item.label).join('；')
  const jsonLines = resolvedList.map((item) => JSON.stringify(item.structured)).join('\n')
  return `<details class="liuruyan-canvas-ref"><summary>🎨 画布引用：${summaryTitle}</summary>\n\n\`\`\`json\n${jsonLines}\n\`\`\`\n</details>\n\n`
}
