import { useMemo, useState } from 'react'
import {
  AlertCircle,
  Check,
  Copy,
} from 'lucide-react'
import { highlightCodeLines, inferCodeLangFromPath } from './chatMarkdown'
import { useI18n } from '../i18n'

/**
 * ReadFileCard — read_file 的结构化代码预览。
 *
 * 后端 read_file 返回 JSON：path + cat -n 格式 content（"行号\\t代码"）。
 * 本卡片作为 RuntimeToolBlock 的 customResult 嵌入，外层已有语义图标头 +
 * 工具名 + 路径摘要 + 状态徽章 + 折叠控制，所以这里直接无缝承接代码展示，
 * 并在信息栏提供完整路径、语言/行范围元信息、按需展开入参抽屉与一键复制路径。
 */

export interface ReadFileLine {
  lineno: number
  text: string
}

export interface ReadFileCardPayload {
  path: string
  lines: ReadFileLine[]
  totalLines?: number
  showingLines?: string
  truncated?: boolean
  hint?: string
  error?: string
  lang?: string
}

const LANG_DISPLAY_NAMES: Record<string, string> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  python: 'Python',
  rust: 'Rust',
  go: 'Go',
  c: 'C/C++',
  css: 'CSS',
  xml: 'HTML/XML',
  json: 'JSON',
  markdown: 'Markdown',
  yaml: 'YAML',
  ini: 'TOML/INI',
  bash: 'Shell',
  powershell: 'PowerShell',
  sql: 'SQL',
  diff: 'Diff',
}

function formatLangDisplay(lang?: string): string | undefined {
  if (!lang) return undefined
  return LANG_DISPLAY_NAMES[lang.toLowerCase()] || lang
}

function shortTailPath(path: string): string {
  if (!path) return ''
  const parts = path.split(/[\\/]/).filter(Boolean)
  if (parts.length <= 3) return parts.join('/')
  return parts.slice(-3).join('/')
}

/** 解析 backend cat -n 文本："123\\tcode line" */
export function parseCatNContent(content: string): ReadFileLine[] {
  if (!content) return []
  return content.split('\n').map((line) => {
    const tab = line.indexOf('\t')
    if (tab === -1) return { lineno: 0, text: line }
    const no = Number.parseInt(line.slice(0, tab), 10)
    return {
      lineno: Number.isFinite(no) ? no : 0,
      text: line.slice(tab + 1),
    }
  })
}

export function tryParseReadFilePayload(
  raw: string | undefined | null,
  toolName?: string,
): ReadFileCardPayload | null {
  if (!raw || typeof raw !== 'string') return null
  if (toolName !== 'read_file') return null
  if (!raw.trim().startsWith('{')) return null

  let obj: Record<string, unknown>
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    obj = parsed as Record<string, unknown>
  } catch {
    return null
  }

  const path = typeof obj.path === 'string' ? obj.path : ''
  const error = typeof obj.error === 'string' ? obj.error : undefined
  const content = typeof obj.content === 'string' ? obj.content : undefined

  if (!path && !error) return null

  const inferredLang = inferCodeLangFromPath(path)

  if (error && !content) {
    return {
      path: path || '(unknown)',
      lines: [],
      error,
      lang: inferredLang,
    }
  }

  if (typeof content !== 'string') return null

  return {
    path,
    lines: parseCatNContent(content),
    totalLines: typeof obj.total_lines === 'number' ? obj.total_lines : undefined,
    showingLines: typeof obj.showing_lines === 'string' ? obj.showing_lines : undefined,
    truncated: obj.truncated === true,
    hint: typeof obj.hint === 'string' ? obj.hint : undefined,
    lang: inferredLang,
  }
}

function formatArgVal(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (v === null || v === undefined) return String(v)
  try { return JSON.stringify(v) } catch { return String(v) }
}

export function ReadFileCard({
  payload,
  toolArgs,
}: {
  payload: ReadFileCardPayload
  /** 可选原始入参：默认折叠在信息栏「入参」微按钮后，按需展开，不干扰代码阅读 */
  toolArgs?: Record<string, unknown> | null
}) {
  const { t } = useI18n()
  const [pathCopied, setPathCopied] = useState(false)
  const [showArgs, setShowArgs] = useState(false)

  const rangeLabel = useMemo(() => {
    if (payload.showingLines) return `L${payload.showingLines.replace('-', '–')}`
    if (payload.lines.length > 0) {
      const first = payload.lines[0].lineno
      const last = payload.lines[payload.lines.length - 1].lineno
      if (first && last) return first === last ? `L${first}` : `L${first}–${last}`
    }
    return ''
  }, [payload.showingLines, payload.lines])

  const highlightedLines = useMemo(() => {
    if (payload.error || payload.lines.length === 0) return []
    return highlightCodeLines(
      payload.lines.map((l) => l.text),
      payload.lang,
    )
  }, [payload.error, payload.lines, payload.lang])

  const argEntries = useMemo(() => {
    if (!toolArgs) return []
    return Object.entries(toolArgs).filter(([, v]) => v !== null && v !== undefined && v !== '')
  }, [toolArgs])

  const onCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(payload.path)
      setPathCopied(true)
      setTimeout(() => setPathCopied(false), 1500)
    } catch {
      /* clipboard 不可用 */
    }
  }

  const langLabel = formatLangDisplay(payload.lang)
  const displayPath = shortTailPath(payload.path)
  const truncatedNote = useMemo(() => {
    if (!payload.truncated) return ''
    if (typeof payload.totalLines === 'number' && payload.lines.length > 0) {
      return t('chatx.readFile.truncatedCounts', {
        shown: payload.lines.length,
        total: payload.totalLines,
      })
    }
    return payload.hint || t('chatx.readFile.truncatedDefault')
  }, [payload.truncated, payload.totalLines, payload.lines.length, payload.hint, t])

  return (
    <div className="read-file-card" data-lang={payload.lang || undefined}>
      <div className="read-file-info-bar">
        {langLabel && (
          <span className="read-file-lang-badge">{langLabel}</span>
        )}
        {displayPath && (
          <span className="read-file-path" title={payload.path}>
            {displayPath}
          </span>
        )}
        {rangeLabel && (
          <>
            <span className="read-file-meta-dot" aria-hidden>·</span>
            <span className="read-file-range">{rangeLabel}</span>
          </>
        )}
        {typeof payload.totalLines === 'number' && (
          <>
            <span className="read-file-meta-dot" aria-hidden>·</span>
            <span className="read-file-total">{t('chatx.readFile.totalLines', { count: payload.totalLines })}</span>
          </>
        )}

        <div className="read-file-actions">
          {argEntries.length > 0 && (
            <button
              type="button"
              className={`read-file-micro-btn${showArgs ? ' is-active' : ''}`}
              onClick={() => setShowArgs((v) => !v)}
              aria-expanded={showArgs}
            >
              {t('chatx.readFile.argsBtn')}
            </button>
          )}
          {payload.path && (
            <button
              type="button"
              className={`read-file-micro-btn${pathCopied ? ' is-copied' : ''}`}
              onClick={onCopyPath}
              title={t('chatx.readFile.copyFullPath')}
            >
              {pathCopied ? <Check size={11.5} /> : <Copy size={11.5} />}
              <span>{pathCopied ? t('chatx.readFile.copied') : t('chatx.readFile.pathBtn')}</span>
            </button>
          )}
        </div>
      </div>

      {showArgs && argEntries.length > 0 && (
        <div className="read-file-args-drawer">
          <div className="tool-kv-grid">
            {argEntries.map(([k, v]) => (
              <div className="tool-kv-row" key={k}>
                <span className="tool-kv-key">{k}</span>
                <span className="tool-kv-val">{formatArgVal(v)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {payload.error && (
        <div className="read-file-error">
          <AlertCircle size={13} /> {payload.error}
        </div>
      )}

      {!payload.error && payload.lines.length > 0 && (
        <div className="read-file-scroll">
          <table className="read-file-table">
            <tbody>
              {payload.lines.map((line, i) => (
                <tr key={`${line.lineno}-${i}`} className="read-file-row">
                  <td className="read-file-lineno">{line.lineno || ''}</td>
                  <td className="read-file-code">
                    <pre
                      dangerouslySetInnerHTML={{
                        __html: highlightedLines[i] || ' ',
                      }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {payload.truncated && truncatedNote && (
        <div className="read-file-truncated-note" title={payload.hint || undefined}>
          {truncatedNote}
        </div>
      )}
    </div>
  )
}
