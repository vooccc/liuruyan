import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
} from 'lucide-react'
import { highlightCodeLines, inferCodeLangFromPath } from './chatMarkdown'
import { useI18n } from '../i18n'

/**
 * FileDiffCard — 在 chat / collab 里展示 edit / multi_edit / write_to_file 工具的 diff。
 *
 * 协议：后端工具返回 result JSON 含 `_runtime_block: 'file_diff'` sentinel +
 * path / stats / hunks 字段。runtimeBlocks 识别后渲染本卡片，取代默认 tool_result。
 *
 * 视觉语言与普通工具卡统一：10px 单壳圆角、1px 发丝边框、极淡暖灰顶栏、
 * 右侧统一旋转 ChevronRight，代码行复用全局 highlight.js 高亮并叠加柔和红/绿行底色。
 */

export type FileDiffLineType = 'context' | 'add' | 'remove'

export interface FileDiffLine {
  type: FileDiffLineType
  content: string
  old_no: number | null
  new_no: number | null
}

export interface FileDiffHunk {
  old_start: number
  old_count: number
  new_start: number
  new_count: number
  lines: FileDiffLine[]
}

export interface FileDiffSyntaxErrorItem {
  line: number
  column?: number
  message: string
  snippet?: string
}

export interface FileDiffSyntaxWarning {
  language?: string
  error_count: number
  errors: FileDiffSyntaxErrorItem[]
  hint?: string
}

export interface FileDiffPayload {
  _runtime_block: 'file_diff'
  path: string
  stats: { added: number; removed: number }
  hunks: FileDiffHunk[]
  truncated: boolean
  is_create: boolean
  is_delete: boolean
  // 透传字段（不参与渲染，但 LLM 兼容）
  success?: boolean
  replacements?: number
  applied?: number
  lines_written?: number
  match_strategy?: string
  syntax_warning?: FileDiffSyntaxWarning
}

function shortPath(path: string): string {
  // Windows / Unix 都按 / 或 \ 切，取末尾两段。绝对路径 d:\foo\bar\baz.txt → bar/baz.txt
  if (!path) return ''
  const parts = path.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 2) return path
  return parts.slice(-2).join('/')
}

export function FileDiffCard({ payload }: { payload: FileDiffPayload }) {
  const { t } = useI18n()
  // 默认展开；用户点击头栏折叠。大 diff 默认折叠以免炸聊天屏
  const totalLines = useMemo(
    () => payload.hunks.reduce((acc, h) => acc + h.lines.length, 0),
    [payload.hunks],
  )
  const [collapsed, setCollapsed] = useState(totalLines > 80)
  const [pathCopied, setPathCopied] = useState(false)

  const inferredLang = useMemo(() => inferCodeLangFromPath(payload.path), [payload.path])

  const highlightedHunks = useMemo(() => {
    if (collapsed || payload.hunks.length === 0) return []
    return payload.hunks.map((hunk) =>
      highlightCodeLines(
        hunk.lines.map((line) => line.content),
        inferredLang,
      ),
    )
  }, [collapsed, payload.hunks, inferredLang])

  const onCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(payload.path)
      setPathCopied(true)
      setTimeout(() => setPathCopied(false), 1500)
    } catch {
      // 剪贴板权限失败：兜底没动作
    }
  }

  let opLabel = t('chatx.fileDiff.opEdit')
  let opClass = 'edit'
  if (payload.is_create) {
    opLabel = t('chatx.fileDiff.opCreate')
    opClass = 'create'
  } else if (payload.is_delete) {
    opLabel = t('chatx.fileDiff.opDelete')
    opClass = 'delete'
  }

  const hasChanges = payload.hunks.length > 0
  const added = payload.stats?.added ?? 0
  const removed = payload.stats?.removed ?? 0

  return (
    <div className={`file-diff-card${collapsed ? ' is-collapsed' : ''}`} data-op={opClass}>
      <div className="file-diff-toolbar">
        <button
          type="button"
          className="file-diff-toolbar-main"
          onClick={() => setCollapsed((c) => !c)}
          aria-expanded={!collapsed}
        >
          <span className={`file-diff-op-badge file-diff-op-${opClass}`} title={opLabel}>
            {opLabel}
          </span>
          <span className="file-diff-path" title={payload.path}>
            {shortPath(payload.path)}
          </span>
          <span className="file-diff-stats">
            {added > 0 && <span className="file-diff-stat-add">+{added}</span>}
            {removed > 0 && <span className="file-diff-stat-remove">-{removed}</span>}
            {!hasChanges && <span className="file-diff-stat-noop">{t('chatx.fileDiff.noChanges')}</span>}
          </span>
        </button>

        <button
          type="button"
          className={`file-diff-copy-btn${pathCopied ? ' is-copied' : ''}`}
          onClick={onCopyPath}
          title={pathCopied ? t('chatx.fileDiff.copiedPath') : t('chatx.fileDiff.copyFullPath')}
          aria-label={t('chatx.fileDiff.copyFullPath')}
        >
          {pathCopied ? <Check size={12} /> : <Copy size={12} />}
        </button>

        <button
          type="button"
          className="file-diff-collapse-btn"
          onClick={() => setCollapsed((c) => !c)}
          title={collapsed ? t('chatx.fileDiff.expand') : t('chatx.fileDiff.collapse')}
          aria-label={collapsed ? t('chatx.fileDiff.expandDiffAria') : t('chatx.fileDiff.collapseDiffAria')}
          aria-expanded={!collapsed}
        >
          <ChevronRight
            size={13.5}
            strokeWidth={1.9}
            className={`chain-tool-chevron${!collapsed ? ' is-open' : ''}`}
          />
        </button>
      </div>

      {payload.syntax_warning && payload.syntax_warning.errors?.length > 0 && (
        <div className="file-diff-syntax-warning">
          <AlertTriangle size={13} className="file-diff-syntax-icon" />
          <div className="file-diff-syntax-body">
            <span>
              {t('chatx.fileDiff.syntaxErrors', {
                count: payload.syntax_warning.error_count,
                langPart: payload.syntax_warning.language
                  ? t('chatx.fileDiff.syntaxLangPart', { lang: payload.syntax_warning.language })
                  : '',
              })}
            </span>
            {payload.syntax_warning.errors.slice(0, 3).map((err, idx) => (
              <div key={idx} className="file-diff-syntax-item">
                <code>L{err.line}{err.column ? `:${err.column}` : ''}</code> {err.message}
              </div>
            ))}
          </div>
        </div>
      )}

      {!collapsed && hasChanges && (
        <div className="file-diff-hunks">
          {payload.hunks.map((hunk, hi) => {
            const hunkHtml = highlightedHunks[hi] || []
            return (
              <div key={hi} className="file-diff-hunk">
                <div className="file-diff-hunk-header">
                  @@ -{hunk.old_start},{hunk.old_count} +{hunk.new_start},{hunk.new_count} @@
                </div>
                <table className="file-diff-table">
                  <tbody>
                    {hunk.lines.map((line, li) => (
                      <tr
                        key={li}
                        className={`file-diff-row file-diff-row-${line.type}`}
                      >
                        <td className="file-diff-lineno file-diff-lineno-old">
                          {line.old_no ?? ''}
                        </td>
                        <td className="file-diff-lineno file-diff-lineno-new">
                          {line.new_no ?? ''}
                        </td>
                        <td className="file-diff-sign">
                          {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
                        </td>
                        <td className="file-diff-content">
                          <pre
                            dangerouslySetInnerHTML={{
                              __html: hunkHtml[li] || ' ',
                            }}
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })}
          {payload.truncated && (
            <div className="file-diff-truncated-note">
              {t('chatx.fileDiff.truncatedNote')}
            </div>
          )}
        </div>
      )}

      {!collapsed && !hasChanges && (
        <div className="file-diff-noop-note">
          {t('chatx.fileDiff.noopNote')}
        </div>
      )}
    </div>
  )
}

/** 尝试把 tool_result 解析成 FileDiff payload；不是则返 null。
 *
 * 协议：后端返 JSON 字符串含 `_runtime_block: 'file_diff'` sentinel。
 * 跟 BrowserPreviewCard / AskUserQuestionCard 同款。
 */
export function tryParseFileDiffPayload(
  raw: string | undefined | null,
): FileDiffPayload | null {
  if (!raw || typeof raw !== 'string') return null
  // 快速排除：不含 sentinel
  if (!raw.includes('"_runtime_block"') || !raw.includes('"file_diff"')) {
    return null
  }
  try {
    const obj = JSON.parse(raw)
    if (!obj || typeof obj !== 'object') return null
    if (obj._runtime_block !== 'file_diff') return null
    if (typeof obj.path !== 'string') return null
    if (!Array.isArray(obj.hunks)) return null
    return obj as FileDiffPayload
  } catch {
    return null
  }
}
