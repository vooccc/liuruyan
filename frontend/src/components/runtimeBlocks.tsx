import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type WheelEvent as ReactWheelEvent } from 'react'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  FileEdit,
  GitBranch,
  Globe,
  Info,
  Languages,
  Layers,
  ListChecks,
  Loader2,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react'
import type { Agent, ContentSegment } from '../api/chat'
import { t as translate, useI18n, type Locale } from '../i18n'
import { isToolChunkNotice } from './chatStreamMessage'
import { openExternal } from '../lib/externalLinks'
import { highlightCodeHtml } from './chatMarkdown'
import {
  extractThinkingPreviewLine,
  formatThinkingPlainText,
  normalizeThinkingContent,
  prepareThinkingMarkdown,
} from './thinkingFormat'
import { translateText } from '../api/utility'
import SubAgentCard from './SubAgentCard'
import ArchivedTasksBadge, { type ArchivedTaskBatch } from './ArchivedTasksBadge'
import AskUserQuestionCard, {
  type AskExecutionState,
  type AskUserAnswer,
  type AskUserQuestionPayload,
} from './AskUserQuestionCard'
import {
  BrowserPreviewCard,
  tryParseBrowserPreviewPayload,
} from './BrowserPreviewCard'
import {
  CanvasArtifactCard,
} from './canvas/CanvasArtifactCard'
import {
  tryParseCanvasArtifactPayload,
} from './canvas/canvasExtractor'
import {
  GeneratedImageCard,
  tryParseGeneratedImagePayload,
} from './GeneratedImageCard'
import {
  FileDiffCard,
  tryParseFileDiffPayload,
} from './FileDiffCard'
import {
  ReadFileCard,
  tryParseReadFilePayload,
} from './ReadFileCard'
import {
  CommandStreamCard,
  buildSyntheticChunksFromToolResult,
  findLiveChunksForToolCall,
} from './CommandStreamCard'
import {
  FastContextCard,
  buildSyntheticChunksForFastContext,
  findLiveChunksForFastContext,
} from './FastContextCard'
import { getToolDisplaySummary } from './toolDisplayLabel'
import {
  buildExecutionStagesFromMetadata,
  computeGroupWallDurationMs,
  computeStageWallDurationMs,
  extractToolResultMetric,
  formatToolDuration,
  getStageCaption,
  isToolResultError,
  resolveSegmentToolName,
  resolveToolDurationMs,
  summarizeToolGroupAction,
  type ExecutionStage,
  type ToolExecStatus,
} from './toolBatchPresentation'

// 后端 ToolResultBudget（backend/tools/defense/budget.py）超 50000 字符会截断 +
// 追加这段中文 note 到末尾，导致前端看到的不再是合法 JSON。识别出来后剥离掉，
// 再对前段做"修复式 parse"。匹配前缀 \n\n[system] Tool result truncated...
const BUDGET_NOTE_RE = /\n*\[system\] Tool result truncated due to budget\.[\s\S]*$/

function getRuntimeNoticeTitle(kind?: string, locale?: Locale) {
  switch (kind) {
    case 'llm_provider_error': return translate('chatx.notice.llm_provider_error', undefined, locale)
    case 'llm_quota_exhausted': return translate('chatx.notice.llm_quota_exhausted', undefined, locale)
    case 'llm_auth_failed': return translate('chatx.notice.llm_auth_failed', undefined, locale)
    case 'llm_rate_limited': return translate('chatx.notice.llm_rate_limited', undefined, locale)
    case 'llm_timeout': return translate('chatx.notice.llm_timeout', undefined, locale)
    case 'llm_context_overflow': return translate('chatx.notice.llm_context_overflow', undefined, locale)
    case 'llm_schema_error': return translate('chatx.notice.llm_schema_error', undefined, locale)
    case 'llm_tool_unsupported': return translate('chatx.notice.llm_tool_unsupported', undefined, locale)
    case 'llm_upstream_busy': return translate('chatx.notice.llm_upstream_busy', undefined, locale)
    case 'llm_exception': return translate('chatx.notice.llm_exception', undefined, locale)
    case 'llm_upstream_retry': return translate('chatx.notice.llm_upstream_retry', undefined, locale)
    case 'max_tool_rounds': return translate('chatx.notice.max_tool_rounds', undefined, locale)
    case 'repeated_identical_rounds': return translate('chatx.notice.repeated_identical_rounds', undefined, locale)
    case 'aggregate_budget_warning': return translate('chatx.notice.aggregate_budget_warning', undefined, locale)
    case 'aggregate_tool_calls_exhausted': return translate('chatx.notice.aggregate_tool_calls_exhausted', undefined, locale)
    case 'aggregate_tool_output_exhausted': return translate('chatx.notice.aggregate_tool_output_exhausted', undefined, locale)
    case 'aggregate_wall_clock_exhausted': return translate('chatx.notice.aggregate_wall_clock_exhausted', undefined, locale)
    case 'acp_steer': return translate('chatx.notice.acp_steer', undefined, locale)
    case 'acp_steer_error': return translate('chatx.notice.acp_steer_error', undefined, locale)
    case 'acp_plan': return translate('chatx.notice.acp_plan', undefined, locale)
    case 'acp_auth_required': return translate('chatx.notice.acp_auth_required', undefined, locale)
    case 'acp_verification_required': return translate('chatx.notice.acp_verification_required', undefined, locale)
    default: return translate('chatx.notice.default', undefined, locale)
  }
}

function getRuntimeNoticeTone(kind?: string) {
  switch (kind) {
    case 'aggregate_tool_calls_exhausted':
    case 'aggregate_tool_output_exhausted':
    case 'aggregate_wall_clock_exhausted':
      return 'danger'
    case 'aggregate_budget_warning':
    case 'llm_upstream_retry':
    case 'acp_steer_error':
    case 'acp_auth_required':
    case 'acp_verification_required':
      return 'retry'
    default:
      return 'default'
  }
}

function normalizeRuntimeNoticeText(content?: string | null) {
  return String(content || '').trim()
}

function isContextCompactionNotice(kind?: string) {
  return kind === 'context_compaction_started' || kind === 'context_compaction_completed'
}

function ContextCompactionNotice({
  completed,
  content,
}: {
  completed: boolean
  content: string
}) {
  const { t } = useI18n()
  return (
    <div
      className={`context-compaction-status ${completed ? 'is-complete' : 'is-active'}`}
      role="status"
      aria-live="polite"
    >
      <span className="context-compaction-status__icon" aria-hidden>
        {completed
          ? <CheckCircle2 size={14} strokeWidth={2} />
          : <Loader2 size={14} strokeWidth={2} />}
      </span>
      <span className="context-compaction-status__label">
        {completed ? t('chatx.runtime.compactionDone') : t('chatx.runtime.compactionActive')}
      </span>
      <span className="context-compaction-status__detail">{content}</span>
    </div>
  )
}

// 工具结果常见两种形态：纯文本（read_file 文本内容）/ JSON 编码 string
// （grep 返回 '[{...},...]'）。后者直接 pre 渲染会挤成一行，可读性极差。
// 这里做三层尝试：(1) 直接 parse；(2) 剥离 budget note 再 parse；(3) 修复半截 array/object
// 然后再 parse。任何步骤成功就 pretty 输出 + 把 note 追加回末尾。
// ── 结构化键值渲染（2026-07-26）：工具参数/结果不再直接转录 JSON ──────────
// 生 JSON（大括号、引号转义、null 平铺、蛇形键名）是传输格式不是信息设计：
// command_status 一次展开 14 个字段，其中 5 个是空值，command 里还带 \" 转义。
// 这里把"对象"拆成键值对：键弱化、值等宽且字符串按原文显示（不再有引号转义）；
// 空值字段（null/undefined/''/[]/{}）折进一行"空字段 ×N"按需展开。
// 数组与非 JSON 文本保持原来的 pretty 文本——列表自有结构，别硬拆。
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
function isEmptyValue(v: unknown): boolean {
  if (v === null || v === undefined || v === '') return true
  if (Array.isArray(v) && v.length === 0) return true
  if (isPlainObject(v) && Object.keys(v).length === 0) return true
  return false
}
function formatKVValue(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (v === null) return 'null'
  try { return JSON.stringify(v, null, 2) } catch { return String(v) }
}
type ToolIconTone = 'gold' | 'blue' | 'green' | 'neutral'

interface ToolVisualMeta {
  Icon: LucideIcon
  tone: ToolIconTone
}

function getToolVisualMeta(toolName?: string): ToolVisualMeta {
  const name = (toolName || '').toLowerCase()
  if (
    name === 'read_file'
    || name === 'outline_file'
    || name === 'list_dir'
    || name === 'view_file'
    || name === 'read_logs'
    || name === 'read_frontend_events'
  ) {
    return { Icon: FileCode2, tone: 'blue' }
  }
  if (
    name === 'write_file'
    || name === 'edit'
    || name === 'multi_edit'
    || name === 'notebook_edit'
    || name === 'archive_lry_file'
    || name === 'restore_lry_file'
    || name === 'update_project_notes'
    || name === 'add_project_rule'
    || name === 'add_project_workflow'
  ) {
    return { Icon: FileEdit, tone: 'blue' }
  }
  if (
    name === 'execute_command'
    || name === 'command_status'
    || name === 'ide_run_command_in_terminal'
    || name === 'python'
    || name === 'typescript'
  ) {
    return { Icon: Terminal, tone: 'gold' }
  }
  if (
    name === 'grep'
    || name === 'glob_search'
    || name === 'fast_context_search'
    || name === 'code_intelligence'
    || name === 'session_search'
    || name === 'recall_memory'
    || name === 'recall_project_memory'
  ) {
    return { Icon: Search, tone: 'gold' }
  }
  if (
    name === 'todo_write'
    || name.startsWith('task_')
    || name.startsWith('cron_')
  ) {
    return { Icon: ListChecks, tone: 'gold' }
  }
  if (
    name === 'check_typescript'
    || name === 'get_diagnostics'
    || name === 'ide_get_diagnostics'
    || name === 'memory_audit'
  ) {
    return { Icon: ShieldCheck, tone: 'green' }
  }
  if (
    name === 'web_search'
    || name === 'web_extract'
    || name === 'browser_preview'
  ) {
    return { Icon: Globe, tone: 'blue' }
  }
  if (name.startsWith('git_')) {
    return { Icon: GitBranch, tone: 'neutral' }
  }
  if (
    name === 'spawn_subagent'
    || name === 'spawn_worker'
    || name === 'save_project_memory'
    || name === 'create_memory'
  ) {
    return { Icon: Sparkles, tone: 'gold' }
  }
  return { Icon: Wrench, tone: 'neutral' }
}

function getStatusPillTone(key: string, value: string): 'amber' | 'green' | 'red' | 'neutral' | null {
  const k = key.toLowerCase()
  if (k !== 'status' && k !== 'state') return null
  const v = value.toLowerCase()
  if (v === 'in_progress' || v === 'running' || v === 'calling' || v === 'active') return 'amber'
  if (v === 'completed' || v === 'done' || v === 'success' || v === 'ok' || v === 'passed') return 'green'
  if (v === 'failed' || v === 'error' || v === 'cancelled' || v === 'rejected') return 'red'
  if (v === 'pending' || v === 'queued' || v === 'idle') return 'neutral'
  return null
}

function renderKVValueNode(key: string, v: unknown): ReactNode {
  if (typeof v === 'boolean') {
    return (
      <span className={`tool-kv-pill ${v ? 'is-true' : 'is-false'}`}>
        {String(v)}
      </span>
    )
  }
  if (typeof v === 'number') {
    return <span className="tool-kv-num">{String(v)}</span>
  }
  if (typeof v === 'string') {
    const statusTone = getStatusPillTone(key, v)
    if (statusTone) {
      return (
        <span className={`tool-kv-status is-${statusTone}`}>
          <span className="tool-kv-status-dot" aria-hidden />
          {v}
        </span>
      )
    }
    return v
  }
  if (v === null) return <span className="tool-kv-pill is-false">null</span>
  if (typeof v === 'object') {
    let jsonText = ''
    try {
      jsonText = JSON.stringify(v, null, 2)
    } catch {
      jsonText = String(v)
    }
    if (jsonText.length <= 24_000) {
      return (
        <pre
          className="tool-kv-json"
          dangerouslySetInnerHTML={{ __html: highlightCodeHtml(jsonText, 'json') }}
        />
      )
    }
    return <pre className="tool-kv-json">{jsonText}</pre>
  }
  return formatKVValue(v)
}

function StructuredKV({
  data,
  className,
  sectionLabel,
}: {
  data: Record<string, unknown>
  className: string
  sectionLabel?: string
}) {
  const { t } = useI18n()
  const [showEmpty, setShowEmpty] = useState(false)
  const entries = Object.entries(data)
  const primary = entries.filter(([, v]) => !isEmptyValue(v))
  const empty = entries.filter(([, v]) => isEmptyValue(v))
  return (
    <div className={`tool-kv ${className}${sectionLabel ? ' has-section-head' : ''}`}>
      {sectionLabel && (
        <div className="chain-tool-section-head">
          <span className="chain-tool-section-label">{sectionLabel}</span>
          {empty.length > 0 && (
            <button
              type="button"
              className="tool-kv-more"
              onClick={(e) => { e.stopPropagation(); setShowEmpty((s) => !s) }}
            >
              {showEmpty
                ? t('chatx.runtime.kvCollapseEmpty')
                : t('chatx.runtime.kvExpandEmptyPlus', { count: empty.length })}
            </button>
          )}
        </div>
      )}
      <div className="tool-kv-grid">
        {primary.map(([k, v]) => (
          <div className="tool-kv-row" key={k}>
            <span className="tool-kv-key">{k}</span>
            <span className="tool-kv-val">{renderKVValueNode(k, v)}</span>
          </div>
        ))}
        {!sectionLabel && empty.length > 0 && (
          <button
            type="button"
            className="tool-kv-more"
            onClick={(e) => { e.stopPropagation(); setShowEmpty((s) => !s) }}
          >
            {showEmpty
              ? t('chatx.runtime.kvCollapseEmpty')
              : t('chatx.runtime.kvExpandEmptyTimes', { count: empty.length })}
          </button>
        )}
        {showEmpty && empty.map(([k, v]) => (
          <div className="tool-kv-row is-empty" key={k}>
            <span className="tool-kv-key">{k}</span>
            <span className="tool-kv-val">{v === '' ? '""' : formatKVValue(v)}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

function tryPrettyJSON(text: string): string {
  if (!text) return text
  const trimmed = text.trim()
  if (trimmed.length > 65_536) return text
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text

  // 剥离尾部 budget note（如果有），后面 pretty 完再贴回
  const noteMatch = trimmed.match(BUDGET_NOTE_RE)
  const note = noteMatch ? noteMatch[0] : ''
  const body = note ? trimmed.slice(0, -note.length).trim() : trimmed

  const pretty = (obj: unknown) => JSON.stringify(obj, null, 2) + (note ? `\n${note.trim()}` : '')

  // 第一层：完整 JSON
  try {
    const parsed = JSON.parse(body)
    if (parsed !== null && typeof parsed === 'object') return pretty(parsed)
  } catch { /* 继续下一层 */ }

  // 第二层：被截断的 array → 找最后一个完整 }，闭合
  if (body.startsWith('[')) {
    const lastClose = body.lastIndexOf('}')
    if (lastClose > 0) {
      try {
        const parsed = JSON.parse(body.slice(0, lastClose + 1) + ']')
        if (Array.isArray(parsed)) return pretty(parsed)
      } catch { /* fall through */ }
    }
  }

  // 第三层：被截断的 object → 找最后一个完整 "key": value，闭合 }
  if (body.startsWith('{')) {
    // 简单策略：找最后一个 `,`，截掉它和后面，补 }
    const lastComma = body.lastIndexOf(',')
    if (lastComma > 0) {
      try {
        const parsed = JSON.parse(body.slice(0, lastComma) + '}')
        if (parsed !== null && typeof parsed === 'object') return pretty(parsed)
      } catch { /* fall through */ }
    }
  }

  // 全部失败：保持原样（含 note）
  return text
}

// ── 工具卡视觉时长锁（真流式 + 视觉残留版）─────────────────────────────
//   • TOOL_CALL_MIN_CALLING_DISPLAY_MS (140ms)：防极快工具瞬闪，基准为真正开跑
//     时刻 execStartedAt ?? firstSeenAt。
//   • TOOL_CALL_AUTO_COLLAPSE_DELAY_MS (700ms)：基准为 tool_result 实际到达时刻
//     completedAt——整批最后一个工具变绿后，全组保持清晰完成态停顿 ~0.7s（视觉残留），
//     再齐刷刷用 CSS Grid 1fr→0fr 利落收起。
// 历史回放路径：持久化消息无 firstSeenAt / completedAt → 两个锁都不触发 → 直接终态。
const TOOL_CALL_MIN_CALLING_DISPLAY_MS = 140
const TOOL_CALL_AUTO_COLLAPSE_DELAY_MS = 700

function formatThinkingDuration(durationMs?: number, locale?: Locale): string | null {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) return null
  if (durationMs < 1000) return translate('chatx.runtime.thinkingSubSec', undefined, locale)
  const seconds = Math.round(durationMs / 1000)
  if (seconds < 60) return translate('chatx.runtime.thinkingSeconds', { seconds }, locale)
  const minutes = Math.floor(seconds / 60)
  const restSeconds = seconds % 60
  return restSeconds > 0
    ? translate('chatx.runtime.thinkingMinSec', { minutes, seconds: restSeconds }, locale)
    : translate('chatx.runtime.thinkingMinutes', { minutes }, locale)
}

// 是否仍处于"显示 calling badge"窗口（用于 RuntimeToolBlock 的 status 字段）
function isToolCallInDisplayLock(
  segment: ContentSegment,
  hasResult: boolean,
  nowMs: number,
): boolean {
  if (!hasResult) return true
  const startAnchor = typeof segment.execStartedAt === 'number'
    ? segment.execStartedAt
    : segment.firstSeenAt
  if (typeof startAnchor !== 'number') return false
  return nowMs < startAnchor + TOOL_CALL_MIN_CALLING_DISPLAY_MS
}

// 是否仍阻止自动折叠（用于 group / 单 tool 的 naturalExpanded 决策）。
// 以 completedAt（tool_result 真实到达时间）为准，确保不论工具跑了 20ms 还是 20s，
// 完成后都能稳稳停留 ~450ms 再平滑折叠；历史消息无时间戳 → 立即返回 false。
export function isToolCallBlockingAutoCollapse(
  segment: ContentSegment,
  hasResult: boolean,
  nowMs: number,
): boolean {
  if (!hasResult) return true
  const anchor = typeof segment.completedAt === 'number'
    ? segment.completedAt
    : segment.firstSeenAt
  if (typeof anchor !== 'number') return false
  return nowMs < anchor + TOOL_CALL_AUTO_COLLAPSE_DELAY_MS
}

// 锁过期后强制重渲染：扫描 calling 锁与 collapse 锁的所有 expiry，取最早未过期者排定时器。
// deps 仅追踪 tool_call 的时间戳指纹，思考字符流式 flush 不会反复重排定时器。
export function useToolCallDisplayLockTick(segments: ContentSegment[]): void {
  const [, forceTick] = useReducer((x: number) => x + 1, 0)
  const lockKey = useMemo(() => {
    const keys: string[] = []
    for (const seg of segments) {
      if (seg.type !== 'tool_call') continue
      const f = typeof seg.firstSeenAt === 'number' ? seg.firstSeenAt : ''
      const e = typeof seg.execStartedAt === 'number' ? seg.execStartedAt : ''
      const c = typeof seg.completedAt === 'number' ? seg.completedAt : ''
      if (f === '' && e === '' && c === '') continue
      keys.push(`${f}:${e}:${c}`)
    }
    return keys.join(',')
  }, [segments])
  useEffect(() => {
    let cancelled = false
    let timerId: ReturnType<typeof setTimeout> | null = null
    const scheduleNext = () => {
      if (cancelled) return
      const now = Date.now()
      let earliestExpiry = Infinity
      for (const seg of segments) {
        if (seg.type !== 'tool_call') continue
        const startAnchor = typeof seg.execStartedAt === 'number'
          ? seg.execStartedAt
          : seg.firstSeenAt
        if (typeof startAnchor === 'number') {
          const callingExpiry = startAnchor + TOOL_CALL_MIN_CALLING_DISPLAY_MS
          if (callingExpiry > now && callingExpiry < earliestExpiry) {
            earliestExpiry = callingExpiry
          }
        }
        const collapseAnchor = typeof seg.completedAt === 'number'
          ? seg.completedAt
          : seg.firstSeenAt
        if (typeof collapseAnchor === 'number') {
          const collapseExpiry = collapseAnchor + TOOL_CALL_AUTO_COLLAPSE_DELAY_MS
          if (collapseExpiry > now && collapseExpiry < earliestExpiry) {
            earliestExpiry = collapseExpiry
          }
        }
      }
      if (earliestExpiry === Infinity) return
      const delay = Math.max(0, earliestExpiry - now) + 16
      timerId = setTimeout(() => {
        if (cancelled) return
        forceTick()
        scheduleNext()
      }, delay)
    }
    scheduleNext()
    return () => {
      cancelled = true
      if (timerId !== null) clearTimeout(timerId)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 依赖稳定的时间戳指纹 lockKey，避免文本/思考流式更新频繁打断定时器。
  }, [lockKey])
}

// 尝试把 tool_result 解析成 AskUserQuestion 载荷；不是则返回 null。
// 四种形态：awaiting_user_choice（提问待答）/ answered_user_choice（阻塞等待
// 终态回写）/ ask_user_cancelled（跳过、改用下方回复或中断）/ ask_user_timeout（超时）。
// 2026-09-29 P1：议事厅内联 ask 卡（CollabMessageItem）也要识别 ask 载荷，
// 从私有改导出——识别逻辑仍只有这一份，两端共享。
export function tryParseAskPayload(seg: ContentSegment | undefined): AskUserQuestionPayload | null {
  if (!seg) return null
  const raw = seg.result ?? seg.content ?? ''
  const text = typeof raw === 'string' ? raw : (() => {
    try { return JSON.stringify(raw) } catch { return '' }
  })()
  if (
    !text
    || (
      !text.includes('awaiting_user_choice')
      && !text.includes('answered_user_choice')
      && !text.includes('ask_user_cancelled')
      && !text.includes('ask_user_timeout')
    )
  ) {
    return null
  }
  try {
    const parsed = JSON.parse(text)
    if (
      parsed &&
      parsed.status === 'awaiting_user_choice' &&
      typeof parsed.ask_id === 'string' &&
      Array.isArray(parsed.questions)
    ) {
      return { ...parsed, resolvedAnswers: null } as AskUserQuestionPayload
    }
    if (
      parsed &&
      parsed.status === 'answered_user_choice' &&
      typeof parsed.ask_id === 'string' &&
      Array.isArray(parsed.questions) &&
      Array.isArray(parsed.answers)
    ) {
      return { ...parsed, resolvedAnswers: parsed.answers } as AskUserQuestionPayload
    }
    if (
      parsed &&
      (parsed.status === 'ask_user_cancelled' || parsed.status === 'ask_user_timeout') &&
      typeof parsed.ask_id === 'string'
    ) {
      return {
        ...parsed,
        questions: Array.isArray(parsed.questions) ? parsed.questions : [],
        resolvedAnswers: null,
      } as AskUserQuestionPayload
    }
  } catch {
    // 不是合法 JSON 或结构不符，走老路径
  }
  return null
}

export interface AskStateEntry {
  state: AskExecutionState
  error?: string | null
  reason?: string | null
}
export type AskStatesByAskId = Record<string, AskStateEntry>

export function resolveAskCardDisplayState(
  payload: AskUserQuestionPayload,
  askState: AskStateEntry | undefined,
  options?: {
    streaming?: boolean
    segments?: ContentSegment[]
    afterIndex?: number
  },
): { executionState: AskExecutionState | undefined; cancelReason: string | null } {
  if (payload.status === 'answered_user_choice' || payload.resolvedAnswers?.length) {
    return { executionState: 'submitted', cancelReason: null }
  }
  if (payload.status === 'ask_user_cancelled') {
    return { executionState: 'cancelled', cancelReason: payload.reason ?? null }
  }
  if (payload.status === 'ask_user_timeout') {
    return { executionState: 'timeout', cancelReason: null }
  }
  if (askState?.state) {
    return { executionState: askState.state, cancelReason: askState.reason ?? null }
  }
  // 兼容旧历史已落盘的中断消息：awaiting_user_choice 后面紧跟「本轮被中断」时，
  // 直接收口为已中断态，避免历史卡片保持可点击误导用户。
  if (options && !options.streaming && Array.isArray(options.segments)) {
    const start = typeof options.afterIndex === 'number' ? options.afterIndex + 1 : 0
    const interruptedAfter = options.segments.slice(start).some(
      (seg) => seg?.type === 'text' && String(seg.content || '').includes('本轮被中断'),
    )
    if (interruptedAfter) {
      return { executionState: 'cancelled', cancelReason: 'interrupted' }
    }
  }
  return { executionState: undefined, cancelReason: null }
}

type RuntimeVariant = 'chat' | 'collab'

function hasFollowingRuntimeDetail(segments: ContentSegment[], segmentIndex: number) {
  return segments.slice(segmentIndex + 1).some((nextSegment) => (
    ['thinking', 'tool_call', 'tool_result', 'text'].includes(nextSegment.type)
  ))
}

function hasVisibleSegmentAfter(segments: ContentSegment[], segmentIndex: number) {
  for (let index = segmentIndex + 1; index < segments.length; index += 1) {
    if (!isToolChunkNotice(segments[index])) return true
  }
  return false
}

export function findMatchingToolResult(
  segments: ContentSegment[],
  toolCallSegment: ContentSegment,
  toolCallIndex: number,
) {
  return segments.find((segment, segmentIndex) => (
    segmentIndex > toolCallIndex &&
    segment.type === 'tool_result' &&
    (
      !segment.tool_use_id ||
      !toolCallSegment.tool_use_id ||
      segment.tool_use_id === toolCallSegment.tool_use_id
    )
  ))
}

// 2026-04-29 已弃用：原本想"只渲染最后一个 thinking 段并把前面的合并进来"，
// 但 isLastThinkingSegment 的逻辑写错（把"下一个非 thinking"当成"最后一个"），
// 导致每个 thinking 段都被认为是最后一个、各自带着累积的合并内容渲染，引发重复显示和共用 key 全展开 bug。
// 现在每个 thinking 段独立渲染（runtimeBlocks 主体里直接用 segment.content + segIndex key），
// 这两个 helper 不再被任何地方使用，仅保留作为"不要再这样写"的活体警示。
export function isLastThinkingSegment(segments: ContentSegment[], thinkingIndex: number) {
  return (
    segments[thinkingIndex]?.type === 'thinking' &&
    segments[thinkingIndex + 1]?.type !== 'thinking'
  )
}

export function mergeThinkingSegments(segments: ContentSegment[], thinkingIndex: number) {
  let mergedContent = segments[thinkingIndex]?.content || ''

  for (let index = thinkingIndex - 1; index >= 0; index -= 1) {
    if (segments[index]?.type !== 'thinking') break
    mergedContent = `${segments[index]?.content || ''}${mergedContent}`
  }

  return mergedContent
}

export function RuntimeThinkingBlock({
  blockKey,
  content,
  variant,
  expanded = true,
  streaming = false,
  onToggle,
  htmlContent,
  sessionId,
  agentId,
  renderMarkdown,
  durationMs,
}: {
  blockKey: string | number
  content: string
  variant: RuntimeVariant
  expanded?: boolean
  streaming?: boolean
  onToggle?: () => void
  htmlContent?: string
  /** chat variant 下，用于「翻译思考块」按钮——把 sessionId/agentId 传给 /utility/translate，
   *  让翻译复用当前会话的 model，不引第二个 model 选择器。 */
  sessionId?: string | null
  agentId?: string | null
  /** chat variant 下，可选：把翻译后的文本也走 markdown 渲染（跟原文一致风格）。
   *  没传时 fallback 纯文本展示。 */
  renderMarkdown?: (text: string) => string
  durationMs?: number
}) {
  const { t, locale } = useI18n()
  // 2026-05-25 翻译开关：LLM 偶尔用英文思考时，中文用户点「译」按钮把思考块翻译成中文。
  // - 仅 chat variant + 非 streaming + 有内容时显示按钮（worker/collab 不需要）
  // - 翻译结果缓存在组件本地，再次点击切到「原文」不重新调 LLM
  // - 翻译走 /utility/translate，沿用当前 session/agent model（详见 utility_routes.py）
  const [translation, setTranslation] = useState<string | null>(null)
  const [translating, setTranslating] = useState(false)
  const [showTranslation, setShowTranslation] = useState(false)
  const [translateError, setTranslateError] = useState<string | null>(null)
  const [thinkingBodyMinHeight, setThinkingBodyMinHeight] = useState<number | null>(null)
  // 懒渲染优化：历史会话默认折叠的思考块在首次展开前不构建 Markdown/大段文本 DOM。
  // 一旦展开过即保留已挂载内容，再收起时仍平滑走 CSS max-height 过渡。
  // 注意：避免在 render 期间同步 setState 导致双倍渲染。
  const [everExpandedState, setEverExpanded] = useState(Boolean(expanded))
  const everExpanded = everExpandedState || Boolean(expanded)
  useEffect(() => {
    if (expanded && !everExpandedState) {
      setEverExpanded(true)
    }
  }, [expanded, everExpandedState])

  // 流式思考体验（对齐单聊与 Cascade）：思考过程中的 body 加 max-height +
  // 内部滚动 + 自动滚到底，让"思考区域"保持克制高度、实时跟底，避免把整页顶乱。
  // hooks 统一置于早退 return 之前，保持 chat 与 collab 两条分支共用同一贴底逻辑。
  const thinkingBodyRef = useRef<HTMLDivElement | null>(null)
  const userScrolledUpInThinkingRef = useRef(false)
  const savedThinkingScrollTopRef = useRef(0)

  const preparedChatMarkdown = useMemo(
    () => (everExpanded && variant === 'chat' ? prepareThinkingMarkdown(content, { streaming }) : ''),
    [everExpanded, variant, content, streaming],
  )
  const resolvedChatHtml = useMemo(() => {
    if (!everExpanded || variant !== 'chat') return undefined
    if (htmlContent !== undefined) return htmlContent
    if (!renderMarkdown || !preparedChatMarkdown.trim()) return undefined
    return renderMarkdown(preparedChatMarkdown)
  }, [everExpanded, variant, htmlContent, renderMarkdown, preparedChatMarkdown])

  // 绘制前同步贴底（或恢复用户主动上滑的阅读位），让流式 Markdown HTML 更新零闪跳。
  useLayoutEffect(() => {
    const el = thinkingBodyRef.current
    if (!el) return
    if (!streaming) {
      userScrolledUpInThinkingRef.current = false
      return
    }
    if (!expanded) return
    if (userScrolledUpInThinkingRef.current) {
      el.scrollTop = savedThinkingScrollTopRef.current
    } else {
      el.scrollTop = el.scrollHeight
      savedThinkingScrollTopRef.current = el.scrollTop
    }
  }, [streaming, expanded, content, resolvedChatHtml])

  const handleThinkingScroll = () => {
    const el = thinkingBodyRef.current
    if (!el || !streaming) return
    const prevTop = savedThinkingScrollTopRef.current
    const currentTop = el.scrollTop
    savedThinkingScrollTopRef.current = currentTop
    const distanceFromBottom = el.scrollHeight - el.clientHeight - currentTop
    if (distanceFromBottom <= 24) {
      userScrolledUpInThinkingRef.current = false
    } else if (currentTop < prevTop - 2) {
      userScrolledUpInThinkingRef.current = true
    }
  }

  const handleThinkingWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    const el = thinkingBodyRef.current
    if (!el) return
    if (streaming && event.deltaY < -3) {
      userScrolledUpInThinkingRef.current = true
      savedThinkingScrollTopRef.current = el.scrollTop
    }
  }

  if (!content.trim()) return null

  if (variant === 'collab') {
    // 议事厅思绪竖轨内思考段：去掉旧版冰蓝圆角框与粗重脑图标，改为轻盈无框编排 prose；
    // 折叠态附带一行首句预览，流式展开态限高自滚贴底，进入工具调用时自动折起不叠罗汉。
    const firstLinePreview = !expanded ? extractThinkingPreviewLine(content) : ''
    const previewSnippet = firstLinePreview.length > 52
      ? `${firstLinePreview.slice(0, 52)}…`
      : firstLinePreview
    return (
      <div key={blockKey} className="collab-chain-segment thinking">
        <button
          type="button"
          className="collab-chain-segment-head is-toggle"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className="collab-chain-segment-badge">
            <span className={`collab-thought-step-dot${streaming ? ' is-live' : ''}`} aria-hidden="true" />
            <span className="collab-chain-segment-name">
              {streaming ? t('chatx.runtime.collabThinking') : t('chatx.runtime.thinkingProcess')}
            </span>
            {previewSnippet && (
              <span className="collab-chain-thinking-preview">{previewSnippet}</span>
            )}
          </span>
          {onToggle && (
            <ChevronDown
              size={12}
              className={`collab-chain-chevron${expanded ? '' : ' is-folded'}`}
            />
          )}
        </button>
        <div
          ref={thinkingBodyRef}
          onScroll={streaming && expanded ? handleThinkingScroll : undefined}
          onWheel={streaming && expanded ? handleThinkingWheel : undefined}
          className={`collab-chain-thinking-body${expanded ? '' : ' is-collapsed'}${streaming && expanded ? ' collab-chain-thinking-streaming' : ''}`}
          aria-hidden={!expanded}
        >
          {everExpanded ? formatThinkingPlainText(content, { streaming }) : null}
        </div>
      </div>
    )
  }

  const bodyClassName = `chain-segment-body${expanded ? '' : ' collapsed'}${streaming && expanded ? ' chain-thinking-streaming' : ''}`
  const bodyStyle = thinkingBodyMinHeight && expanded ? { minHeight: `${thinkingBodyMinHeight}px` } : undefined
  const durationLabel = !streaming ? formatThinkingDuration(durationMs, locale) : null

  // 翻译按钮：仅 chat variant 非流式且展开时可见
  const canShowTranslateBtn = variant === 'chat' && !streaming && expanded
  const isShowingTranslation = showTranslation && !!translation
  const lockThinkingBodyHeight = () => {
    const height = thinkingBodyRef.current?.offsetHeight
    if (!height) return
    setThinkingBodyMinHeight((prev) => Math.max(prev ?? 0, height))
  }
  const handleTranslateClick = async (e: React.MouseEvent) => {
    // 防止点按钮顺带触发外层 header 的 onToggle（不然每次点都把整块折叠/展开）
    e.stopPropagation()
    if (translating) return
    lockThinkingBodyHeight()
    // 已经翻译过 → 仅切换显示
    if (translation) {
      setShowTranslation((v) => !v)
      return
    }
    setTranslating(true)
    setTranslateError(null)
    try {
      const result = await translateText(normalizeThinkingContent(content), {
        sessionId: sessionId ?? null,
        agentId: agentId ?? null,
      })
      setTranslation(result.text)
      setShowTranslation(true)
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('chatx.runtime.translateFailed')
      setTranslateError(msg)
    } finally {
      setTranslating(false)
    }
  }

  // 决定 body 渲染的内容：未展开过的折叠块返回空壳，零 Markdown 解析/零 DOM 构建开销；
  // 展开后再走翻译态 / 原文（流式与终态统一走 Markdown HTML，配合 useLayoutEffect 贴底零跳动）。
  const renderedBody = (() => {
    if (!everExpanded) {
      return (
        <div
          ref={thinkingBodyRef}
          className={bodyClassName}
          style={bodyStyle}
        />
      )
    }
    if (isShowingTranslation && translation) {
      const normalizedTranslation = normalizeThinkingContent(translation)
      const html = renderMarkdown ? renderMarkdown(normalizedTranslation) : null
      if (html) {
        return (
          <div
            ref={thinkingBodyRef}
            className={bodyClassName}
            style={bodyStyle}
            onScroll={handleThinkingScroll}
            onWheel={handleThinkingWheel}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        )
      }
      return (
        <div
          ref={thinkingBodyRef}
          className={`${bodyClassName} is-plain-text`}
          style={bodyStyle}
          onScroll={handleThinkingScroll}
          onWheel={handleThinkingWheel}
        >
          {formatThinkingPlainText(normalizedTranslation)}
        </div>
      )
    }
    if (resolvedChatHtml) {
      return (
        <div
          ref={thinkingBodyRef}
          className={bodyClassName}
          style={bodyStyle}
          onScroll={handleThinkingScroll}
          onWheel={handleThinkingWheel}
          dangerouslySetInnerHTML={{ __html: resolvedChatHtml }}
        />
      )
    }
    return (
      <div
        ref={thinkingBodyRef}
        className={`${bodyClassName} is-plain-text`}
        style={bodyStyle}
        onScroll={handleThinkingScroll}
        onWheel={handleThinkingWheel}
      >
        {formatThinkingPlainText(content, { streaming })}
      </div>
    )
  })()

  return (
    <div key={blockKey} className={`chain-segment chain-thinking${expanded ? ' is-expanded' : ''}`}>
      <div className="chain-segment-header" onClick={onToggle}>
        <span className="chain-arrow chain-thinking-arrow">
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </span>
        <span className={`chain-label${streaming ? ' is-live-thinking' : ''}`}>
          {streaming ? (
            <span className="agent-shimmer-text">{t('chatx.runtime.thinkingLive')}</span>
          ) : (
            t('chatx.runtime.thinkingProcess')
          )}
          {durationLabel && (
            <span className="chain-thinking-duration">{durationLabel}</span>
          )}
        </span>
        {canShowTranslateBtn && (
          <button
            type="button"
            className={`chain-thinking-translate-btn${isShowingTranslation ? ' is-active' : ''}`}
            onClick={handleTranslateClick}
            disabled={translating}
            title={
              translating
                ? t('chatx.runtime.translatingEllipsis')
                : translation
                  ? (isShowingTranslation ? t('chatx.runtime.viewOriginal') : t('chatx.runtime.viewTranslation'))
                  : t('chatx.runtime.translateToZh')
            }
            aria-label={
              translating
                ? t('chatx.runtime.translating')
                : translation
                  ? (isShowingTranslation ? t('chatx.runtime.viewOriginal') : t('chatx.runtime.viewTranslation'))
                  : t('chatx.runtime.translateThinkingAria')
            }
          >
            {translating ? (
              <Loader2 size={12} className="chain-thinking-translate-spin" />
            ) : (
              <Languages size={12} />
            )}
            <span>
              {translating
                ? t('chatx.runtime.translating')
                : translation
                  ? (isShowingTranslation ? t('chatx.runtime.originalShort') : t('chatx.runtime.translatedShort'))
                  : t('chatx.runtime.translateShort')}
            </span>
          </button>
        )}
      </div>
      {translateError && expanded && (
        <div className="chain-thinking-translate-error" role="alert">
          {t('chatx.runtime.translateErrorPrefix', { error: translateError })}
        </div>
      )}
      {renderedBody}
    </div>
  )
}

function extractSafeHttpsUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'https:' ? trimmed : null
  } catch {
    return null
  }
}

export function RuntimeNoticeBlock({
  blockKey,
  kind,
  content,
  payload,
  variant,
  hasFollowingDetail = false,
}: {
  blockKey: string | number
  kind?: string
  content: string
  payload?: Record<string, any>
  variant: RuntimeVariant
  hasFollowingDetail?: boolean
}) {
  const { t, locale } = useI18n()
  const [copiedUrl, setCopiedUrl] = useState(false)

  if (!content.trim()) return null

  const normalizedContent = normalizeRuntimeNoticeText(content)
  const noticeTone = getRuntimeNoticeTone(kind)
  const compactNotice = false
  const showCompactText = !hasFollowingDetail
  const validationUrl =
    kind === 'acp_verification_required'
      ? extractSafeHttpsUrl(payload?.validation_url)
      : null

  const renderVerificationActions = () => {
    if (!validationUrl) return null
    return (
      <div className="chain-notice-actions">
        <button
          type="button"
          className="chain-notice-action-btn is-primary"
          onClick={() => void openExternal(validationUrl)}
        >
          <ExternalLink size={12} />
          <span>{t('chatx.runtime.goGoogleVerify')}</span>
        </button>
        <button
          type="button"
          className="chain-notice-action-btn"
          onClick={() => {
            navigator.clipboard?.writeText(validationUrl).catch(() => {})
            setCopiedUrl(true)
            window.setTimeout(() => setCopiedUrl(false), 1800)
          }}
          title={t('chatx.runtime.copyVerifyUrlTitle')}
        >
          {copiedUrl ? <Check size={12} /> : <Copy size={12} />}
          <span>{copiedUrl ? t('chatx.runtime.copiedLink') : t('chatx.runtime.copyVerifyUrl')}</span>
        </button>
      </div>
    )
  }

  if (variant === 'collab') {
    return (
      <div
        key={blockKey}
        className={`collab-chain-segment notice notice-${noticeTone} ${compactNotice ? 'compact' : ''}`}
      >
        <div className="collab-chain-segment-head">
          <span className="collab-chain-segment-badge">
            <Info size={14} />
            <span>{getRuntimeNoticeTitle(kind, locale)}</span>
          </span>
        </div>
        {(!compactNotice || showCompactText) && (
          <div className="collab-chain-text">{normalizedContent}</div>
        )}
        {renderVerificationActions()}
      </div>
    )
  }

  return (
    <div key={blockKey} className={`chain-segment chain-notice chain-notice-${noticeTone}`}>
      <div className="chain-segment-header">
        <Info size={14} className="chain-icon" />
        <span className="chain-label">{getRuntimeNoticeTitle(kind, locale)}</span>
      </div>
      <div className="chain-tool-body">
        <div className="chain-notice-text">{normalizedContent}</div>
        {renderVerificationActions()}
      </div>
    </div>
  )
}

export function RuntimeToolBlock({
  blockKey,
  segment,
  resultSegment,
  variant,
  expanded = true,
  onToggle,
  customResult,
  renderCustomResult,
  suppressArgsWhenCustom = false,
  compactInGroup = false,
}: {
  blockKey: string | number
  segment: ContentSegment
  resultSegment?: ContentSegment
  variant: RuntimeVariant
  expanded?: boolean
  onToggle?: () => void
  /**
   * 自定义"结果"区域 JSX。提供后会替换默认的 <pre> 渲染（用于 execute_command 场景：
   * 把 CommandStreamCard 嵌进 chain-tool 双栏的 result slot，外层依然是工具卡，内层是终端流）。
   */
  customResult?: ReactNode
  /** 懒渲染版本：仅在 everExpanded=true 时才调用，彻底避免折叠工具卡每帧做 JSON.parse / chunk 扫描。 */
  renderCustomResult?: () => ReactNode
  /** 当 customResult 自身已内聚路径与按需入参抽屉（如 ReadFileCard）时，隐藏外层冗余参数块。 */
  suppressArgsWhenCustom?: boolean
  /** 是否处于本轮调用组内：组内隐藏多余的「执行中/排队中」文字标签，仅留干净状态图标防水平跳动。 */
  compactInGroup?: boolean
}) {
  const { t, locale } = useI18n()
  // 懒渲染优化：钩子必须置于 variant === 'collab' 提前 return 之前。
  // 历史默认折叠的工具卡在首次展开前跳过 JSON.stringify / tryPrettyJSON / JSON.parse 与大节点挂载。
  const [everExpandedState, setEverExpanded] = useState(Boolean(expanded))
  const everExpanded = everExpandedState || Boolean(expanded)
  useEffect(() => {
    if (expanded && !everExpandedState) {
      setEverExpanded(true)
    }
  }, [expanded, everExpandedState])
  // collab 变体在并发流式期间常有多个 read_file / codegraph 大结果先后折叠；
  // 折叠后直接跳过大文本格式化与隐藏 DOM 挂载，杜绝每来一个 token 重算 9 份大文件导致界面卡顿。
  const shouldComputeBody = variant === 'collab' ? Boolean(expanded) : everExpanded

  const toolName = segment.tool_name || segment.toolCall?.name || segment.name || t('chatx.tool.fallbackName')
  const { Icon: ToolIcon, tone: toolTone } = getToolVisualMeta(toolName)
  const hasResult = Boolean(resultSegment)
  // Header 摘要：read_file → "backend/x.py:1-50"，让用户不展开 args 也知道在做什么。识别不出参数时返回 undefined。
  const rawArgs = (segment.input ?? segment.arguments ?? segment.toolCall?.input) as
    | Record<string, any>
    | undefined
  const toolSummary = getToolDisplaySummary(toolName, rawArgs, locale)
  // 真实四态：queued（后置阶段排队中） / calling（正在执行） / error（执行失败） / done（已完成）
  const isError = hasResult && isToolResultError(segment, resultSegment)
  const status: ToolExecStatus = !hasResult
    ? (segment.toolCall?.status === 'queued' ? 'queued' : 'calling')
    : isToolCallInDisplayLock(segment, true, Date.now())
      ? 'calling'
      : isError
        ? 'error'
        : 'done'
  const durationText = (status === 'done' || status === 'error')
    ? formatToolDuration(resolveToolDurationMs(segment, resultSegment))
    : null
  const resultMetric = status === 'done'
    ? extractToolResultMetric(toolName, resultSegment, false, locale)
    : null
  const hasArgs =
    segment.input !== undefined ||
    segment.arguments !== undefined ||
    segment.toolCall?.input !== undefined
  const toolArgs = segment.input ?? segment.arguments ?? segment.toolCall?.input ?? {}
  const argsText = shouldComputeBody ? JSON.stringify(toolArgs, null, 2) : ''
  const resultContent = shouldComputeBody ? (resultSegment?.result ?? resultSegment?.content ?? '') : ''
  // 工具结果若是 JSON 编码后的 string（grep / list_dir 等常见），
  // 尝试 parse + re-stringify pretty 后展示，避免"一行挤一坨"。非 JSON 文本原样保留。
  const resultText = !shouldComputeBody
    ? ''
    : (typeof resultContent === 'string'
      ? tryPrettyJSON(resultContent)
      : JSON.stringify(resultContent, null, 2))
  // 结构化路径（仅 chat 变体使用）：对象走键值对渲染；字符串先试 parse。
  // 注意：普通计算而非 hook——本组件在 worker/collab 分支有提前 return，
  // 在这之后加 hook 会破坏 hooks 顺序。
  const argsObj = shouldComputeBody && isPlainObject(toolArgs) && Object.keys(toolArgs).length > 0
    ? (toolArgs as Record<string, unknown>)
    : null
  let resultObj: Record<string, unknown> | null = null
  if (shouldComputeBody) {
    if (isPlainObject(resultContent)) {
      resultObj = resultContent as Record<string, unknown>
    } else if (
      typeof resultContent === 'string' &&
      resultContent.length <= 65_536 &&
      resultContent.trim().startsWith('{')
    ) {
      try {
        const parsed = JSON.parse(resultContent.trim())
        if (isPlainObject(parsed)) resultObj = parsed
      } catch { /* 非 JSON，走文本 */ }
    }
  }

  if (variant === 'collab') {
    // 2026-09-30 P1 打磨：collab 工具卡支持折叠（头部可点 + 渐进收起），
    // expanded/onToggle 由上层 expandWithUserToggle 提供；未接线时全展开纯展示。
    return (
      <div key={blockKey} className="collab-chain-segment tool">
        <button
          type="button"
          className="collab-chain-segment-head is-toggle"
          onClick={onToggle}
          aria-expanded={expanded}
        >
          <span className="collab-chain-segment-badge">
            <ToolIcon size={13} />
            <span className="collab-chain-segment-name">{toolName}</span>
            {/* 2026-09-29 P1 打磨：头部带人类可读摘要（如 read_file → IDENTITY.md），
                与 chat 变体头部信息量对齐——原先 collab 卡只有工具名 */}
            {toolSummary && (
              <span className="collab-chain-segment-summary" title={toolSummary}>
                {toolSummary}
              </span>
            )}
          </span>
          <span className="collab-chain-head-right">
            <span className={`collab-chain-status ${status}`}>
              {status === 'done'
                ? t('chatx.tool.statusDone')
                : status === 'error'
                  ? t('chatx.tool.statusError')
                  : status === 'queued'
                    ? t('chatx.tool.statusQueued')
                    : t('chatx.tool.statusCallingCollab')}
            </span>
            {onToggle && (
              <ChevronDown
                size={13}
                className={`collab-chain-chevron${expanded ? '' : ' is-folded'}`}
              />
            )}
          </span>
        </button>
        <div
          className={`collab-chain-tool-body${expanded ? '' : ' is-collapsed'}`}
          aria-hidden={!expanded}
        >
          {shouldComputeBody && (
            <>
              {/* 2026-09-29 P1 打磨：对象参数走键值行（path 显示真实路径，不再是一坨
                  带转义反斜杠的原始 JSON），与 chat 变体的 StructuredKV 同款 */}
              {hasArgs && (argsObj ? (
                <StructuredKV data={argsObj} className="collab-chain-args" />
              ) : (
                <pre className="collab-chain-pre">{argsText}</pre>
              ))}
              {/* 2026-05-22：collab 分支补 customResult slot，跟 chat 路径对齐。
               *   execute_command / delegate_acp_agent 上层会传 CommandStreamCard / AcpDelegateCard
               *   作为 customResult，让 stdout/stderr / chunk 实时流出来；不接的话工具卡只会
               *   在 tool_result 到来后一次性显示文本结果，跟"等结果完了一下子出来"现象吻合。 */}
              {(() => {
                const resolvedCustom = customResult !== undefined
                  ? customResult
                  : renderCustomResult?.()
                if (resolvedCustom !== undefined) {
                  return (
                    <div className="collab-chain-result">
                      <div className="collab-chain-result-label">{t('chatx.tool.resultLabelCollab')}</div>
                      {resolvedCustom}
                    </div>
                  )
                }
                return hasResult ? (
                  <div className="collab-chain-result">
                    <div className="collab-chain-result-label">{t('chatx.tool.resultLabelCollab')}</div>
                    <pre className="collab-chain-pre">{resultText}</pre>
                  </div>
                ) : null
              })()}
            </>
          )}
        </div>
      </div>
    )
  }

  // 展开自带入视野：用户点 expand 时把卡身体的底部滚进视口。
  // 比 messagesEndRef.scrollIntoView 稳：直接定位"刚展开的卡"DOM 自己。
  // initial mount 时不滚（避免历史回放滚乱），只在 expanded 从 false → true 时触发。
  const rootRef = useRef<HTMLDivElement | null>(null)
  const prevExpandedRef = useRef<boolean>(Boolean(expanded))
  useEffect(() => {
    const wasExpanded = prevExpandedRef.current
    prevExpandedRef.current = Boolean(expanded)
    if (!expanded || wasExpanded) return
    const el = rootRef.current
    if (!el) return
    requestAnimationFrame(() => {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
    })
  }, [expanded])

  const resolvedCustom = everExpanded
    ? (customResult !== undefined ? customResult : renderCustomResult?.())
    : undefined
  const showArgsBlock = hasArgs && !(suppressArgsWhenCustom && resolvedCustom !== undefined)

  const statusAriaText = status === 'done'
    ? t('chatx.tool.statusDone')
    : status === 'error'
      ? t('chatx.tool.statusError')
      : status === 'queued'
        ? t('chatx.tool.statusQueued')
        : t('chatx.tool.statusCalling')
  const metaJoined = [resultMetric, durationText].filter(Boolean).join(' · ')

  return (
    <div
      key={blockKey}
      ref={rootRef}
      className={`chain-segment chain-tool${status === 'calling' ? ' is-calling' : ''}${status === 'queued' ? ' is-queued' : ''}${status === 'error' ? ' is-error' : ''}${expanded ? ' is-expanded' : ''}`}
    >
      <button
        type="button"
        className="chain-tool-header-unified"
        onClick={onToggle}
        aria-expanded={expanded}
      >
        <span className="chain-tool-leading">
          <span className={`chain-tool-icon-chip is-${toolTone}`} aria-hidden>
            <ToolIcon size={12.5} strokeWidth={2} />
          </span>
          <span className="chain-tool-name">{toolName}</span>
          {toolSummary && (
            <>
              <span className="chain-tool-summary-sep" aria-hidden />
              <span className="chain-tool-summary" title={toolSummary}>
                {toolSummary}
              </span>
            </>
          )}
        </span>
        {!compactInGroup && status === 'queued' && (
          <span className="chain-tool-queued-label" aria-hidden>{t('chatx.tool.statusQueued')}</span>
        )}
        {!compactInGroup && status === 'calling' && (
          <span className="chain-tool-calling-label" aria-hidden>{t('chatx.tool.statusCalling')}</span>
        )}
        {status === 'error' && (
          <>
            {durationText && (
              <span className="chain-tool-meta" aria-hidden>{durationText}</span>
            )}
            <span className="chain-tool-error-label" aria-hidden>{t('chatx.tool.statusError')}</span>
          </>
        )}
        {status === 'done' && metaJoined && (
          <span className="chain-tool-meta" aria-hidden>{metaJoined}</span>
        )}
        <span className={`chain-tool-status-badge ${status}`} title={statusAriaText}>
          {statusAriaText}
        </span>
        {onToggle && (
          <span className="chain-tool-toggle" aria-hidden>
            <ChevronRight
              size={13.5}
              strokeWidth={1.9}
              className={`chain-tool-chevron${expanded ? ' is-open' : ''}`}
            />
          </span>
        )}
      </button>

      {/* CSS Grid 1fr→0fr 平滑折收，避免 max-height: 4000px 尾部骤缩 */}
      <div className={`chain-tool-body${expanded ? '' : ' collapsed'}`} aria-hidden={!expanded}>
        <div className="chain-tool-body-inner">
          {everExpanded && (
            <>
              {showArgsBlock && (argsObj ? (
                <StructuredKV data={argsObj} className="chain-tool-args" sectionLabel={t('chatx.tool.argsLabel')} />
              ) : (
                argsText && argsText !== '{}' ? (
                  <div className="chain-tool-section">
                    <div className="chain-tool-section-head">
                      <span className="chain-tool-section-label">{t('chatx.tool.argsLabel')}</span>
                    </div>
                    <pre className="chain-tool-args">{argsText}</pre>
                  </div>
                ) : null
              ))}
              {resolvedCustom !== undefined ? (
                <div className="chain-tool-custom-result">{resolvedCustom}</div>
              ) : hasResult ? (
                resultObj ? (
                  <StructuredKV data={resultObj} className="chain-tool-result" sectionLabel={t('chatx.tool.resultLabel')} />
                ) : (
                  <div className="chain-tool-section">
                    <div className="chain-tool-section-head">
                      <span className="chain-tool-section-label">{t('chatx.tool.resultLabel')}</span>
                    </div>
                    <pre className="chain-tool-result">{resultText}</pre>
                  </div>
                )
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function RuntimeToolGroupCard({
  groupKey,
  memberCount,
  completedCount,
  activeCount,
  errorCount,
  summary,
  modeBadge,
  durationText,
  expanded,
  onToggle,
  renderBody,
}: {
  groupKey: string
  memberCount: number
  completedCount: number
  activeCount: number
  errorCount: number
  summary?: string | null
  modeBadge?: 'parallel' | null
  durationText?: string | null
  expanded: boolean
  onToggle?: () => void
  renderBody: () => ReactNode
}) {
  const { t } = useI18n()
  // 懒挂载优化：历史消息中默认折叠的整组工具卡，在首次展开前跳过挂载成员卡片，
  // 避免一次性为数百条历史 tool_call 跑 payload 识别与 DOM 构建；展开过即保留支持 CSS 折叠过渡。
  const [everExpandedState, setEverExpanded] = useState(Boolean(expanded))
  const everExpanded = everExpandedState || Boolean(expanded)
  useEffect(() => {
    if (expanded && !everExpandedState) {
      setEverExpanded(true)
    }
  }, [expanded, everExpandedState])

  const isRunning = activeCount > 0

  return (
    <div
      data-group-key={groupKey}
      className={`chain-tool-group${expanded ? '' : ' collapsed'}${isRunning ? ' is-running' : ''}${errorCount > 0 ? ' has-error' : ''}`}
    >
      <button
        type="button"
        className="chain-tool-group-header"
        onClick={onToggle}
        aria-expanded={expanded}
      >
        <Layers size={13.5} strokeWidth={1.85} className="chain-tool-group-icon" />
        <span className="chain-tool-group-label">{t('chatx.tool.groupLabel')}</span>
        {modeBadge === 'parallel' && (
          <span className="chain-tool-group-mode is-parallel">{t('chatx.tool.groupParallel')}</span>
        )}
        {isRunning ? (
          <span className="chain-tool-group-subtitle is-live">
            {completedCount}/{memberCount}
          </span>
        ) : !expanded && summary ? (
          <>
            <span className="chain-tool-summary-sep" aria-hidden />
            <span className="chain-tool-group-subtitle" title={summary}>
              {summary}
            </span>
          </>
        ) : null}
        <span className="chain-tool-group-trailing">
          {errorCount > 0 && (
            <span className="chain-tool-group-error-pill">
              {t('chatx.tool.groupErrorPill', { count: errorCount })}
            </span>
          )}
          <span className="chain-tool-group-count">
            {t('chatx.tool.groupCount', { count: memberCount })}{durationText ? ` · ${durationText}` : ''}
          </span>
          <span className="chain-tool-group-chevron" aria-hidden>
            <ChevronRight
              size={14}
              strokeWidth={1.9}
              className={`chain-tool-chevron${expanded ? ' is-open' : ''}`}
            />
          </span>
        </span>
      </button>
      <div
        className={`chain-tool-group-body${expanded ? '' : ' collapsed'}`}
        aria-hidden={!expanded}
      >
        <div className="chain-tool-group-body-inner">
          {everExpanded ? renderBody() : null}
        </div>
      </div>
    </div>
  )
}

export function RuntimeChainSegments({
  segments,
  variant,
  messageId,
  sessionId,
  sourceAgent,
  streaming = false,
  expandedThinking,
  onToggleThinking,
  expandedToolCalls,
  onToggleToolCall,
  renderMarkdown,
  askStatesByAskId,
  onSubmitAskAnswer,
  archivedTaskBatches,
  archivedTaskBatch,
}: {
  segments: ContentSegment[]
  variant: Extract<RuntimeVariant, 'chat' | 'collab'>
  messageId: string | number
  sessionId?: string | null
  sourceAgent?: Agent | null
  streaming?: boolean
  expandedThinking?: Set<string>
  onToggleThinking?: (thinkingKey: string) => void
  expandedToolCalls?: Set<string>
  onToggleToolCall?: (toolKey: string) => void
  renderMarkdown?: (text: string) => string
  askStatesByAskId?: AskStatesByAskId
  onSubmitAskAnswer?: (askId: string, toolUseId: string | undefined, answers: AskUserAnswer[]) => void
  archivedTaskBatches?: ArchivedTaskBatch[] | null
  archivedTaskBatch?: ArchivedTaskBatch | null
}) {
  const { locale } = useI18n()
  // calling 最小展示时长锁的"到点重渲染"驱动：锁过期后 forceTick，
  // 让 RuntimeToolBlock 的 status 从 calling 切到 done。详见文件头部 helper。
  useToolCallDisplayLockTick(segments)

  // 检测连续 tool_call 段，归为"本轮调用组"。
  // 阶段划分严格消费后端 dispatch_batch 下发的权威元数据（stage_index / stage_mode /
  // concurrency_class），彻底移除前端会漂移的镜像表猜测。
  const toolGroupMap = useMemo(() => {
    const isRenderableToolCall = (seg: ContentSegment | undefined) =>
      seg?.type === 'tool_call'

    interface GroupInfo {
      isStart: boolean
      members: number[]
      stages: ExecutionStage[]
      summary: string | null
    }
    const map = new Map<number, GroupInfo>()
    let i = 0
    while (i < segments.length) {
      if (isRenderableToolCall(segments[i])) {
        const members: number[] = []
        let j = i
        while (j < segments.length) {
          if (isRenderableToolCall(segments[j])) {
            members.push(j)
            j += 1
          } else if (isToolChunkNotice(segments[j])) {
            j += 1
          } else {
            break
          }
        }
        const memberSegs = members.map((idx) => segments[idx])
        const stages = buildExecutionStagesFromMetadata(memberSegs)
        const summary = summarizeToolGroupAction(
          memberSegs.map((seg) => resolveSegmentToolName(seg)),
          locale,
        )
        members.forEach((idx, k) => {
          map.set(idx, { isStart: k === 0, members, stages, summary })
        })
        i = j
      } else {
        i += 1
      }
    }
    return map
  }, [segments, locale])

  // O(N) 预建立 tool_call -> matched tool_result 索引，避免 200+ segments 消息内 O(N^2) find 扫描
  const matchedResultByCallIndex = useMemo(() => {
    const map = new Map<number, ContentSegment>()
    const firstById = new Map<string, number>()
    let firstUntagged: number | null = null
    let firstAny: number | null = null

    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = segments[i]
      if (!seg) continue
      if (seg.type === 'tool_result') {
        firstAny = i
        if (!seg.tool_use_id) {
          firstUntagged = i
        } else {
          firstById.set(seg.tool_use_id, i)
        }
      } else if (seg.type === 'tool_call') {
        let matchIdx: number | null = null
        if (!seg.tool_use_id) {
          matchIdx = firstAny
        } else {
          const byIdIdx = firstById.get(seg.tool_use_id)
          if (byIdIdx !== undefined && firstUntagged !== null) {
            matchIdx = Math.min(byIdIdx, firstUntagged)
          } else if (byIdIdx !== undefined) {
            matchIdx = byIdIdx
          } else if (firstUntagged !== null) {
            matchIdx = firstUntagged
          }
        }
        if (matchIdx !== null && segments[matchIdx]) {
          map.set(i, segments[matchIdx])
        }
      }
    }
    return map
  }, [segments])

  // 按收尾 segment 下标索引已完成任务批次：
  // 只要对应 todo_write / task_update 已拿到终态结果即刻落锁在其正下方（不再等待整条消息流式结束），
  // 同一条消息内若有多个先后完成的批次，各自精确挂在对应收尾工具条（或所属工具组）后，互不覆盖跳动。
  const archivedBatchesBySegmentIndex = useMemo(() => {
    const map = new Map<number, ArchivedTaskBatch[]>()
    if (variant !== 'chat') return map
    const list =
      archivedTaskBatches && archivedTaskBatches.length > 0
        ? archivedTaskBatches
        : archivedTaskBatch
        ? [archivedTaskBatch]
        : []
    if (list.length === 0) return map

    let fallbackIdx = -1
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const seg = segments[i]
      if (!seg || seg.type !== 'tool_call') continue
      const tName = seg.tool_name || seg.name
      if (tName === 'todo_write' || tName === 'task_update' || tName === 'task_create') {
        fallbackIdx = i
        break
      }
    }

    for (const batch of list) {
      const idx =
        typeof batch.closingSegmentIndex === 'number' &&
        batch.closingSegmentIndex >= 0 &&
        batch.closingSegmentIndex < segments.length
          ? batch.closingSegmentIndex
          : fallbackIdx
      if (idx < 0) continue
      const bucket = map.get(idx)
      if (bucket) bucket.push(batch)
      else map.set(idx, [batch])
    }
    return map
  }, [variant, archivedTaskBatches, archivedTaskBatch, segments])

  return (
    <>
      {segments.flatMap((segment, segmentIndex) => {
        if (segment.type === 'thinking') {
          // 2026-04-29：每个 thinking 段独立渲染、独立 toggle。
          // 之前的合并 + isLastThinkingSegment 逻辑会让多个思考段渲染成多个块、内容互相重复，
          // 加上共用 key 导致"点一个全展开"的 bug。
          if (!segment.content?.trim()) return null

          // 自动折叠规则：如果这段思考后面已经有别的可见段（忽略后台 command_chunk / fast_context_chunk），
          // 默认折叠 + 不再显示"思考中..."；用户点击可重新打开看历史。
          // 当前最新一段 thinking 才保持展开 + 显示流式光标。
          const hasContentAfter = hasVisibleSegmentAfter(segments, segmentIndex)
          const naturalExpanded = !hasContentAfter
          const isThinkingStreaming = Boolean(streaming) && !hasContentAfter

          if (variant === 'chat') {
            const thinkingKey = `${messageId}-think-${segmentIndex}`
            const userToggled = expandedThinking?.has(thinkingKey)
            const isExpanded = userToggled ? !naturalExpanded : naturalExpanded

            return (
              <RuntimeThinkingBlock
                key={thinkingKey}
                blockKey={`think-${segmentIndex}`}
                content={segment.content}
                variant="chat"
                expanded={isExpanded}
                streaming={isThinkingStreaming}
                onToggle={onToggleThinking ? () => onToggleThinking(thinkingKey) : undefined}
                sessionId={sessionId}
                agentId={sourceAgent?.id ?? null}
                renderMarkdown={renderMarkdown}
                durationMs={typeof segment.firstSeenAt === 'number' ? ((segment.completedAt ?? Date.now()) - segment.firstSeenAt) : undefined}
              />
            )
          }

          // 议事厅思绪竖轨：与单聊对齐接力自动折叠——
          // 一旦这段思考后面出现了工具调用、下一段思考或正文，立即自然折成单行（附首句预览），
          // 仅当前最新一段思考保持展开并限高自滚贴底；用户随时可点按单项展开/收起。
          // （单段纯思考已在 CollabMessageItem 里一键直展 .collab-thought-prose，不走此分支）
          const hasMeaningfulContentAfter = segments.slice(segmentIndex + 1).some((candidate) => (
            candidate.type === 'tool_call'
            || (candidate.type === 'thinking' && Boolean(candidate.content?.trim()))
            || (candidate.type === 'text' && Boolean(candidate.content?.trim()))
            || (candidate.type === 'system_notice'
              && candidate.kind !== 'command_chunk'
              && candidate.kind !== 'fast_context_chunk'
              && Boolean(candidate.content?.trim()))
          ))
          const collabNaturalExpanded = !hasMeaningfulContentAfter
          const collabThinkingStreaming = Boolean(streaming) && !hasMeaningfulContentAfter
          const collabThinkingKey = `${messageId}-think-${segmentIndex}`
          const collabUserToggled = expandedThinking?.has(collabThinkingKey)
          const collabThinkingExpanded = collabUserToggled ? !collabNaturalExpanded : collabNaturalExpanded
          return (
            <RuntimeThinkingBlock
              key={`${messageId}-thinking-${segmentIndex}`}
              blockKey={`${messageId}-thinking-${segmentIndex}`}
              content={segment.content}
              variant="collab"
              expanded={collabThinkingExpanded}
              streaming={collabThinkingStreaming}
              onToggle={onToggleThinking ? () => onToggleThinking(collabThinkingKey) : undefined}
            />
          )
        }

        if (segment.type === 'tool_call') {
          const resultSegment = matchedResultByCallIndex.get(segmentIndex)

          // ── 通用单条工具卡工厂（chat / collab 共用）──
          // 2026-09-29 规则08 Step 2 落地：原议事厅独立工厂与本工厂的特化识别有
          // ~70 行重复（BrowserPreview / GeneratedImage / FileDiff / ReadFile /
          // Acp / Cmd / FastContext 七张卡两份代码），合并后加新卡只写这一处，
          // 两端自动生效。差异只保留两类：
          //   1) AskUserQuestion：业务闭环依赖调用方接线（答案回流 + 卡片状态），
          //      chat 始终接线；collab 传了 onSubmitAskAnswer 才开放（议事厅 ask
          //      闭环 P1 已接）。未接线时降级普通工具卡。
          //   2) 展开节奏：chat 有"自然展开 + 用户 toggle 反转 + 折叠锁"；collab
          //      无 toggle，固定"跑中展开、完成折叠"——expandWithUserToggle 统一。
          // 并发组外壳仍是 chat-only（议事厅不需要单 agent 内的并发视觉外壳）。
          //   见 .lry/rules/04-tool-card-variant-guard.md
          const renderUniversalToolBlock = (
            memberSeg: ContentSegment,
            memberIdx: number,
            memberResult: ContentSegment | undefined,
            isInGroup: boolean = false,
          ): ReactNode => {
            const isChat = variant === 'chat'
            const memberKey = `${messageId}-tc-${memberIdx}`

            // 展开节奏：chat 有折叠锁等自然规则；collab 自然规则 = 跑中展开、完成
            // 折叠。用户 toggle（expandedToolCalls）两种 variant 都生效——
            // 2026-09-30 起 collab 卡也支持独立折叠，不再钉死展开状态。
            const expandWithUserToggle = (naturalExpanded: boolean) => {
              const userToggled = expandedToolCalls?.has(memberKey)
              return {
                expanded: userToggled ? !naturalExpanded : naturalExpanded,
                onToggle: onToggleToolCall ? () => onToggleToolCall(memberKey) : undefined,
              }
            }

            const rawResultVal = memberResult?.result ?? memberResult?.content
            const rawResultStr = typeof rawResultVal === 'string'
              ? rawResultVal
              : rawResultVal != null
                ? (() => { try { return JSON.stringify(rawResultVal) } catch { return null } })()
                : null

            // AskUserQuestion —— tool_result 里带 awaiting_user_choice / answered_user_choice /
            // ask_user_cancelled / ask_user_timeout
            const askPayload = rawResultStr && (rawResultStr.includes('user_choice') || rawResultStr.includes('ask_user_'))
              ? tryParseAskPayload(memberResult)
              : null
            if (askPayload && (isChat || onSubmitAskAnswer)) {
              const askState = askStatesByAskId?.[askPayload.ask_id]
              const { executionState: askExecutionState, cancelReason } = resolveAskCardDisplayState(
                askPayload,
                askState,
                { streaming, segments, afterIndex: memberIdx },
              )
              return (
                <AskUserQuestionCard
                  key={`${messageId}-ask-${memberIdx}`}
                  payload={askPayload}
                  toolUseId={memberSeg.tool_use_id}
                  executionState={askExecutionState}
                  executionError={askState?.error ?? null}
                  cancelReason={cancelReason}
                  onSubmit={onSubmitAskAnswer}
                />
              )
            }

            // CanvasArtifact —— tool_result 里带 _runtime_block: 'canvas_artifact'
            const canvasArtifactPayload = tryParseCanvasArtifactPayload(rawResultStr)
            if (canvasArtifactPayload) {
              return (
                <CanvasArtifactCard
                  key={`${messageId}-canvas-${memberIdx}-${canvasArtifactPayload.canvas_id}`}
                  payload={canvasArtifactPayload}
                  scopeKey={sessionId}
                />
              )
            }

            // BrowserPreview —— tool_result 里带 _runtime_block: 'browser_preview'
            const browserPreviewPayload = tryParseBrowserPreviewPayload(rawResultStr)
            if (browserPreviewPayload) {
              return (
                <BrowserPreviewCard
                  key={`${messageId}-browser-${memberIdx}-${browserPreviewPayload.preview_id}`}
                  payload={browserPreviewPayload}
                  scopeKey={sessionId}
                />
              )
            }

            // GeneratedImage —— tool_result 里带 _runtime_block: 'generated_image'
            const genImagePayloadM = tryParseGeneratedImagePayload(rawResultStr)
            if (genImagePayloadM) {
              return (
                <GeneratedImageCard
                  key={`${messageId}-genimg-${memberIdx}`}
                  payload={genImagePayloadM}
                  scopeKey={sessionId}
                />
              )
            }

            // FileDiff —— tool_result 里带 _runtime_block: 'file_diff'
            // 对应 edit / multi_edit / write_to_file 三个工具
            const fileDiffPayloadM = tryParseFileDiffPayload(rawResultStr)
            if (fileDiffPayloadM) {
              return (
                <FileDiffCard
                  key={`${messageId}-filediff-${memberIdx}-${fileDiffPayloadM.path}`}
                  payload={fileDiffPayloadM}
                />
              )
            }

            // ReadFile —— 折叠态跳过 JSON.parse + parseCatNContent，仅在用户首次展开时解析渲染
            if (memberSeg.tool_name === 'read_file' && rawResultStr) {
              const { expanded: readFileExpanded, onToggle: readFileOnToggle } = expandWithUserToggle(!memberResult)
              const rawReadArgs = memberSeg.input ?? memberSeg.arguments ?? memberSeg.toolCall?.input
              const readArgsObj = isPlainObject(rawReadArgs) ? (rawReadArgs as Record<string, unknown>) : null
              return (
                <RuntimeToolBlock
                  key={memberKey}
                  blockKey={memberIdx}
                  segment={memberSeg}
                  resultSegment={memberResult}
                  variant={variant}
                  expanded={readFileExpanded}
                  onToggle={readFileOnToggle}
                  suppressArgsWhenCustom={isChat}
                  compactInGroup={isInGroup}
                  renderCustomResult={() => {
                    const parsed = tryParseReadFilePayload(rawResultStr, memberSeg.tool_name)
                    return parsed ? <ReadFileCard payload={parsed} toolArgs={isChat ? readArgsObj : undefined} /> : undefined
                  }}
                />
              )
            }

            // execute_command —— 折叠态跳过 O(N) live chunk 扫描与合成，首次展开时再计算
            if (memberSeg.tool_name === 'execute_command') {
              const syntheticId = `${messageId}-cmd-${memberIdx}`
              const { expanded: cmdExpanded, onToggle: cmdOnToggle } = expandWithUserToggle(!memberResult)
              return (
                <RuntimeToolBlock
                  key={memberKey}
                  blockKey={memberIdx}
                  segment={memberSeg}
                  resultSegment={memberResult}
                  variant={variant}
                  expanded={cmdExpanded}
                  onToggle={cmdOnToggle}
                  compactInGroup={isInGroup}
                  renderCustomResult={() => {
                    const liveChunks = findLiveChunksForToolCall(segments, memberSeg)
                    const chunks = liveChunks.length > 0
                      ? liveChunks
                      : buildSyntheticChunksFromToolResult(memberSeg, memberResult, syntheticId)
                    const cid = (liveChunks[0]?.payload as { command_id?: string } | undefined)?.command_id
                      || memberSeg.tool_use_id
                      || syntheticId
                    return <CommandStreamCard commandId={cid} chunks={chunks} />
                  }}
                />
              )
            }

            // fast_context_search —— Devin 风格 FastContextCard
            const memberToolName = memberSeg.tool_name || memberSeg.toolCall?.name || memberSeg.name
            if (memberToolName === 'fast_context_search') {
              const liveChunks = findLiveChunksForFastContext(segments, memberSeg, memberResult)
              const chunks = liveChunks.length > 0
                ? liveChunks
                : buildSyntheticChunksForFastContext(memberSeg, memberResult)
              return (
                <FastContextCard
                  key={memberKey}
                  chunks={chunks}
                  toolCallSegment={memberSeg}
                  resultSegment={memberResult}
                  onToggle={onToggleToolCall ? () => onToggleToolCall(memberKey) : undefined}
                />
              )
            }

            // 默认：普通 chain-tool
            // collab 自然节奏：跑中展开看实时输出，完成折叠成一行（可点头部展开）
            if (!isChat) {
              const { expanded: collabExpanded, onToggle: collabOnToggle } = expandWithUserToggle(!memberResult)
              return (
                <RuntimeToolBlock
                  key={memberKey}
                  blockKey={memberIdx}
                  segment={memberSeg}
                  resultSegment={memberResult}
                  variant={variant}
                  expanded={collabExpanded}
                  onToggle={collabOnToggle}
                />
              )
            }
            // chat 自然展开规则（2026-05-16，对齐 thinking 块）：
            //   组外单 tool：
            //     - calling 中（含展示锁定期）：强制展开看 args + 菊花
            //     - done + 后面还有内容：自然折叠（这步过去了，让位给后续）
            //     - done + 是最后一段：自然展开（最近一步默认敞开看 result）
            //   组内（isInGroup=true）：始终折叠成单行条
            //     —— 组外壳已经表达"这批 N 个工具"，组内每个成员只显示状态条
            //     就够了，args/result 原始 JSON 默认不展开避免刷屏。用户点单
            //     个成员的 toggle 才展开看细节，跟 Cascade UX 一致。
            const memberHasResult = Boolean(memberResult)
            const memberHasContentAfter = hasVisibleSegmentAfter(segments, memberIdx)
            // todo_write / task_* 已有底部 InlineTasksPanel 与归档胶囊承载进度，
            // 默认保持单行紧凑（用户点击仍可展开看原始 JSON），避免 350px JSON 展开把
            // 下方 ArchivedTasksBadge 顶出视口、打断底部托盘飞入归位的 FLIP 交接动画。
            const isCompactHousekeeping =
              memberToolName === 'todo_write'
              || memberToolName === 'task_create'
              || memberToolName === 'task_update'
            let memberNaturalExpanded: boolean
            if (isInGroup || isCompactHousekeeping) {
              memberNaturalExpanded = false
            } else {
              const memberBlocksCollapse = isToolCallBlockingAutoCollapse(
                memberSeg, memberHasResult, Date.now(),
              )
              memberNaturalExpanded = memberBlocksCollapse
                || (!memberHasContentAfter && !streaming)
            }
            const memberUserToggled = expandedToolCalls?.has(memberKey)
            const memberExpanded = memberUserToggled
              ? !memberNaturalExpanded
              : memberNaturalExpanded
            return (
              <RuntimeToolBlock
                key={memberKey}
                blockKey={memberIdx}
                segment={memberSeg}
                resultSegment={memberResult}
                variant={variant}
                expanded={memberExpanded}
                compactInGroup={isInGroup}
                onToggle={onToggleToolCall ? () => onToggleToolCall(memberKey) : undefined}
              />
            )
          }

          if (variant === 'chat') {
            // 并发组：≥2 个连续 tool_call 包成一个外壳，组首索引负责整个组的渲染，组员返回 null
            const groupInfo = toolGroupMap.get(segmentIndex)
            if (groupInfo && groupInfo.members.length >= 2) {
              if (!groupInfo.isStart) return null
              const lastMemberIdx = groupInfo.members[groupInfo.members.length - 1]
              const groupKey = `${messageId}-tg-${segmentIndex}`
              // 与 thinking 同款自动折叠：组的最后一个工具后面还有别的段说明这批做完了，默认折叠。
              // 2026-05-16：组内任一工具仍 calling 时强制展开（跟单 tool 路径一致），
              // 让本轮并发执行期间 args + 菊花一直可见。
              const groupHasContentAfter = hasVisibleSegmentAfter(segments, lastMemberIdx)
              const nowMsForGroup = Date.now()
              // 用 collapse 锁（500ms）：some() 取最晚 firstSeenAt 语义——所有成员
              // 都过 collapse 锁后才一起折叠（"全部一起平滑消失"）。badge 切 done
              // 走 calling 锁（仅 100ms），按真实 result 到达节奏切换，不强行同步。
              const groupBlocksCollapse = groupInfo.members.some((idx) => {
                const m = segments[idx]
                if (!m || m.type !== 'tool_call') return false
                const r = matchedResultByCallIndex.get(idx)
                const isLiveTracked = typeof m.firstSeenAt === 'number' || typeof m.completedAt === 'number' || typeof r?.completedAt === 'number'
                if (!isLiveTracked) return false
                const anchored = typeof m.completedAt === 'number'
                  ? m
                  : typeof r?.completedAt === 'number'
                    ? { ...m, completedAt: r.completedAt }
                    : m
                return isToolCallBlockingAutoCollapse(anchored, Boolean(r), nowMsForGroup)
              })
              // 与单工具同款逻辑：流式中 collapse 锁过期就直接折叠；流式结束时若组是最后一段保持展开。
              const groupNaturalExpanded = groupBlocksCollapse
                || (!groupHasContentAfter && !streaming)
              const groupUserToggled = expandedToolCalls?.has(groupKey)
              const groupExpanded = groupUserToggled ? !groupNaturalExpanded : groupNaturalExpanded

              const handleGroupToggle = onToggleToolCall ? () => onToggleToolCall(groupKey) : undefined

              let completedCount = 0
              let activeCount = 0
              let errorCount = 0
              for (const memberIdx of groupInfo.members) {
                const m = segments[memberIdx]
                const r = matchedResultByCallIndex.get(memberIdx)
                if (r) {
                  completedCount += 1
                  if (isToolResultError(m, r)) errorCount += 1
                } else {
                  activeCount += 1
                }
              }

              const stages = groupInfo.stages
              const isPureParallelGroup = stages.length === 1 && stages[0].mode === 'parallel'
              const wallDurationMs = activeCount === 0
                ? computeGroupWallDurationMs(stages, groupInfo.members, segments, matchedResultByCallIndex)
                : null
              const durationText = formatToolDuration(wallDurationMs)

              const groupArchivedBatches: ArchivedTaskBatch[] = []
              for (const memberIdx of groupInfo.members) {
                const matched = archivedBatchesBySegmentIndex.get(memberIdx)
                if (matched) groupArchivedBatches.push(...matched)
              }

              const groupCard = (
                <RuntimeToolGroupCard
                  key={groupKey}
                  groupKey={groupKey}
                  memberCount={groupInfo.members.length}
                  completedCount={completedCount}
                  activeCount={activeCount}
                  errorCount={errorCount}
                  summary={groupInfo.summary}
                  modeBadge={isPureParallelGroup ? 'parallel' : null}
                  durationText={durationText}
                  expanded={groupExpanded}
                  onToggle={handleGroupToggle}
                  renderBody={() => {
                    const renderMemberNode = (memberIdxInGroup: number) => {
                      const memberIdx = groupInfo.members[memberIdxInGroup]
                      const memberSeg = segments[memberIdx]
                      const memberResult = matchedResultByCallIndex.get(memberIdx)
                      return renderUniversalToolBlock(memberSeg, memberIdx, memberResult, true)
                    }

                    // 无后端调度元数据（极早期缓存或纯合成测试数据）→ 平铺，绝不猜测标签
                    if (stages.length === 0) {
                      return groupInfo.members.map((_, idxInGroup) => renderMemberNode(idxInGroup))
                    }

                    // 纯并行单段：顶栏已展示「并行」微胶囊，体内直接上极细左侧并行轨道，不浪费额外横条
                    if (isPureParallelGroup) {
                      return (
                        <div
                          className={`chain-tool-stage-block is-parallel is-single-stage${activeCount > 0 ? ' is-running' : ''}`}
                        >
                          <div className="chain-tool-stage-rows">
                            {stages[0].indices.map((idxInGroup) => renderMemberNode(idxInGroup))}
                          </div>
                        </div>
                      )
                    }

                    // 纯串行单段（例如连续 2 个 edit）：直接按序排布，不再重复刷屏“串行写入”
                    if (stages.length === 1) {
                      return stages[0].indices.map((idxInGroup) => renderMemberNode(idxInGroup))
                    }

                    // 混合多阶段（如 前置步骤 → 并行执行 3 项，或 并行读取 → 顺序写入）：
                    // 用轻透明微标 + 并行左侧竖轨呈现真实执行节拍，告别厚重灰色大横幅。
                    return stages.map((stage, stagePos) => {
                      let stageDone = 0
                      let stageRunning = 0
                      let stageQueued = 0
                      for (const idxInGroup of stage.indices) {
                        const segIdx = groupInfo.members[idxInGroup]
                        const seg = segments[segIdx]
                        const res = matchedResultByCallIndex.get(segIdx)
                        if (res) stageDone += 1
                        else if (seg?.toolCall?.status === 'queued') stageQueued += 1
                        else stageRunning += 1
                      }
                      const stageAllQueued = stageDone === 0 && stageRunning === 0 && stageQueued > 0
                      const stageIsRunning = stageRunning > 0
                      const caption = getStageCaption(stage, stagePos, locale)
                      // 阶段副标保持克制：执行过程中不高频跳字（0/3→1/3→2/3），
                      // 仅在并行阶段完成后静静浮现真实并发墙钟耗时。
                      const stageWallText = !stageIsRunning && !stageAllQueued && stage.mode === 'parallel'
                        ? formatToolDuration(
                            computeStageWallDurationMs(stage, groupInfo.members, segments, matchedResultByCallIndex),
                          )
                        : null

                      return (
                        <div
                          key={`${groupKey}-stage-${stagePos}`}
                          className={`chain-tool-stage-block is-${stage.mode} is-tone-${caption.tone}${stageIsRunning ? ' is-running' : ''}${stageAllQueued ? ' is-queued' : ''}`}
                        >
                          <div className="chain-tool-stage-eyebrow">
                            <span className="chain-tool-stage-dot" aria-hidden />
                            <span className="chain-tool-stage-text">{caption.label}</span>
                            {caption.countText && (
                              <span className="chain-tool-stage-count">{caption.countText}</span>
                            )}
                            {stageWallText && (
                              <span className="chain-tool-stage-meta">{stageWallText}</span>
                            )}
                          </div>
                          <div className="chain-tool-stage-rows">
                            {stage.indices.map((idxInGroup) => renderMemberNode(idxInGroup))}
                          </div>
                        </div>
                      )
                    })
                  }}
                />
              )

              if (groupArchivedBatches.length > 0) {
                return [
                  groupCard,
                  ...groupArchivedBatches.map((batch) => (
                    <ArchivedTasksBadge
                      key={`${messageId}-arch-${batch.closingSegmentIndex}`}
                      batch={batch}
                      sessionId={sessionId}
                      liveArrival={Boolean(streaming)}
                    />
                  )),
                ]
              }
              return groupCard
            }

            // 非组：单条 tool_call 直接走工厂（用数组扁平返回，避免附加胶囊时卸载重建 toolNode）
            const toolNode = renderUniversalToolBlock(segment, segmentIndex, resultSegment)
            const segArchivedBatches = archivedBatchesBySegmentIndex.get(segmentIndex)
            if (segArchivedBatches && segArchivedBatches.length > 0) {
              return [
                toolNode,
                ...segArchivedBatches.map((batch) => (
                  <ArchivedTasksBadge
                    key={`${messageId}-arch-${batch.closingSegmentIndex}`}
                    batch={batch}
                    sessionId={sessionId}
                    liveArrival={Boolean(streaming)}
                  />
                )),
              ]
            }
            return toolNode
          }

          // collab：单条直接走通用工厂（并发组外壳是 chat-only）
          return renderUniversalToolBlock(segment, segmentIndex, resultSegment)
        }

        if (segment.type === 'text') {
          if (variant !== 'chat' || !segment.content?.trim()) return null
          if (!renderMarkdown) {
            return (
              <div key={segmentIndex} className="message-content">
                {segment.content}
              </div>
            )
          }
          return (
            <div
              key={segmentIndex}
              className="message-content"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(segment.content) }}
            />
          )
        }

        if (segment.type === 'system_notice') {
          if (variant === 'chat' && isContextCompactionNotice(segment.kind)) {
            const completed = segment.kind === 'context_compaction_completed'
            const hasCompletedAfter = segments.slice(segmentIndex + 1).some(
              (candidate) => candidate.type === 'system_notice'
                && candidate.kind === 'context_compaction_completed',
            )
            const hasActivityAfter = segments.slice(segmentIndex + 1).some(
              (candidate) => !(
                candidate.type === 'system_notice'
                && isContextCompactionNotice(candidate.kind)
              ),
            )

            // 开始态被完成态原位替换；模型一旦开始输出，完成态自动退场。
            if ((!completed && hasCompletedAfter) || (completed && (!streaming || hasActivityAfter))) {
              return null
            }
            return (
              <ContextCompactionNotice
                key={`${messageId}-compaction-${segmentIndex}`}
                completed={completed}
                content={segment.content || ''}
              />
            )
          }

          // 渲染子代理卡片
          if (variant === 'chat' && segment.kind === 'subagent_started') {
            return (
              <SubAgentCard
                key={`${messageId}-subagent-${segment.payload?.subagent_id}`}
                segment={segment}
              />
            )
          }

          // command_chunk / fast_context_chunk segment 不再独立渲染
          if (isToolChunkNotice(segment)) {
            return null
          }

          return (
            <RuntimeNoticeBlock
              key={`${messageId}-notice-${segmentIndex}`}
              blockKey={variant === 'chat' ? segmentIndex : `${messageId}-notice-${segmentIndex}`}
              kind={segment.kind}
              content={segment.content || ''}
              payload={segment.payload}
              variant={variant}
              hasFollowingDetail={hasFollowingRuntimeDetail(segments, segmentIndex)}
            />
          )
        }

        return null
      })}
    </>
  )
}
