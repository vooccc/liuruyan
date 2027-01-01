import { useEffect, useState } from 'react'
import type { ContentSegment, Message as MessageType } from '../api/chat'
import { tryParseAskPayload, type AskStatesByAskId } from './runtimeBlocks'
import type { AskUserQuestionPayload } from './AskUserQuestionCard'
import { t, type Locale } from '../i18n'

export interface ActivePendingAsk {
  askId: string
  toolUseId?: string
  messageId?: number
  payload: AskUserQuestionPayload
}

/**
 * 从单条消息的 segments 中找出当前仍处于阻塞待答的 ask_user_question。
 * 作为流式状态提示与底部输入框自动跳过 ask 逻辑的唯一真相源。
 */
export function findPendingAskInSegments(
  segments?: ContentSegment[],
  askStatesByAskId?: AskStatesByAskId,
): Omit<ActivePendingAsk, 'messageId'> | null {
  const list = segments || []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const seg = list[i]
    if (!seg || seg.type !== 'tool_result') continue
    const payload = tryParseAskPayload(seg)
    if (!payload || payload.status !== 'awaiting_user_choice' || payload.resolvedAnswers?.length) continue
    const state = askStatesByAskId?.[payload.ask_id]?.state
    if (state === 'submitting' || state === 'submitted' || state === 'cancelled' || state === 'timeout') {
      continue
    }
    return {
      askId: payload.ask_id,
      toolUseId: seg.tool_use_id,
      payload,
    }
  }
  return null
}

/** 从会话消息列表中找出正在流式挂起等待用户选择的 ask_user_question。 */
export function findActivePendingAsk(
  messages: MessageType[],
  askStatesByAskId?: AskStatesByAskId,
): ActivePendingAsk | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (!msg || msg.role !== 'assistant' || !msg.isStreaming) continue
    const pending = findPendingAskInSegments(msg.segments, askStatesByAskId)
    if (pending) {
      return { ...pending, messageId: msg.id }
    }
  }
  return null
}

export type StreamWaitingPhase =
  | 'waiting_first'
  | 'synthesizing_tools'
  | 'continuing_stream'
  | 'waiting_choice'

export interface StreamWaitingStatus {
  phase: StreamWaitingPhase
  label: string
  showElapsed: boolean
  /** 每次进入新等待空档时变化，用于重置耗时计时器 */
  resetKey: string
}

const TOOL_CHUNK_NOTICE_KINDS = new Set([
  'command_chunk',
  'fast_context_chunk',
])

function hasPendingToolCall(segments: ContentSegment[]): boolean {
  const resolvedIds = new Set<string>()
  let callsWithoutId = 0
  let resultsWithoutId = 0

  for (const seg of segments) {
    if (!seg) continue
    if (seg.type === 'tool_result') {
      if (seg.tool_use_id) resolvedIds.add(seg.tool_use_id)
      else resultsWithoutId += 1
    }
  }

  for (const seg of segments) {
    if (!seg || seg.type !== 'tool_call') continue
    if (seg.tool_use_id) {
      if (!resolvedIds.has(seg.tool_use_id)) return true
    } else {
      callsWithoutId += 1
    }
  }

  return callsWithoutId > resultsWithoutId
}

function isMeaningfulSegment(seg: ContentSegment | undefined): boolean {
  if (!seg) return false
  if (seg.type === 'tool_call' || seg.type === 'tool_result') return true
  if (seg.type === 'thinking') return Boolean(seg.content?.trim())
  if (seg.type === 'text') return Boolean(seg.content?.trim())
  if (seg.type === 'system_notice') {
    if (seg.kind && TOOL_CHUNK_NOTICE_KINDS.has(seg.kind)) return false
    return Boolean(seg.content?.trim() || seg.kind)
  }
  return false
}

/**
 * 推导流式回复末尾当前所处的静默等待阶段（单聊 & 议事厅共用唯一真相源）：
 *
 * 1. 存在未作答的 ask_user 提问卡 → `waiting_choice`（「等待你的选择…」）
 * 2. 刚发起请求、尚无任何可见段与正文 → `waiting_first`（「思考中…」）
 * 3. 仍有工具正在执行（含并发批里部分已完成、部分仍在跑）→ `null`（由工具卡自身表达进度，绝不误报）
 * 4. 整批工具刚执行完等待模型消化结果 → `synthesizing_tools`（「整理结果中…」）
 * 5. 用户刚提交 ask 答案 / 上下文压缩完成 / 上一段思考收束但尚无正文 → `continuing_stream`（「继续处理中…」）
 */
export function deriveStreamWaitingStatus({
  isStreaming,
  segments,
  content,
  askStatesByAskId,
  locale,
}: {
  isStreaming: boolean
  segments?: ContentSegment[]
  content?: string
  askStatesByAskId?: AskStatesByAskId
  locale?: Locale
}): StreamWaitingStatus | null {
  if (!isStreaming) return null

  const list = segments || []

  // 1) ask_user 阻塞等待：后端挂起等待用户点击选项，绝不误显“思考中”
  const pendingAsk = findPendingAskInSegments(list, askStatesByAskId)
  if (pendingAsk) {
    return {
      phase: 'waiting_choice',
      label: t('chat.stream.waitingChoice', undefined, locale),
      showElapsed: false,
      resetKey: `waiting_choice:${pendingAsk.askId}`,
    }
  }

  // 2) 首块尚未到达（首轮 Prefill / 建立流）
  const hasAnyMeaningful = list.some((seg) => isMeaningfulSegment(seg))
  if (!hasAnyMeaningful && !(content || '').trim()) {
    return {
      phase: 'waiting_first',
      label: t('chat.stream.thinking', undefined, locale),
      showElapsed: true,
      resetKey: 'waiting_first',
    }
  }

  // 3) 只要当前仍有未完成的工具调用，工具卡自己就在实时运转，不叠加多余的底部等待行
  if (hasPendingToolCall(list)) {
    return null
  }

  // 4) 回溯最后一条有效业务段，精准识别“工具刚跑完 / 压缩刚完成 / 答案刚提交”等空档期
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const seg = list[i]
    if (!isMeaningfulSegment(seg)) continue

    if (seg.type === 'tool_result') {
      const askPayload = tryParseAskPayload(seg)
      if (askPayload) {
        const askState = askStatesByAskId?.[askPayload.ask_id]?.state
        if (
          askPayload.status === 'ask_user_cancelled'
          || askPayload.status === 'ask_user_timeout'
          || askState === 'cancelled'
          || askState === 'timeout'
        ) {
          return null
        }
        return {
          phase: 'continuing_stream',
          label: t('chat.stream.continuing', undefined, locale),
          showElapsed: true,
          resetKey: `continuing_stream:ask:${askPayload.ask_id}:${i}`,
        }
      }
      return {
        phase: 'synthesizing_tools',
        label: t('chat.stream.synthesizing', undefined, locale),
        showElapsed: true,
        resetKey: `synthesizing_tools:${i}`,
      }
    }

    if (seg.type === 'system_notice' && seg.kind === 'context_compaction_completed') {
      return {
        phase: 'continuing_stream',
        label: t('chat.stream.continuing', undefined, locale),
        showElapsed: true,
        resetKey: `continuing_stream:compact:${i}`,
      }
    }

    if (seg.type === 'thinking' && typeof seg.completedAt === 'number') {
      return {
        phase: 'continuing_stream',
        label: t('chat.stream.continuing', undefined, locale),
        showElapsed: true,
        resetKey: `continuing_stream:thought:${i}`,
      }
    }

    return null
  }

  return null
}

export function formatStreamWaitingElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? `${mins}m${String(rem).padStart(2, '0')}s` : `${mins}m`
}

export interface StreamStatusIndicatorProps {
  status: StreamWaitingStatus
  variant: 'chat' | 'collab-lane' | 'collab-external' | 'collab-inline'
  /** 超过该秒数后静默浮现等待耗时（默认 6 秒，快响应零打扰） */
  elapsedThresholdSec?: number
}

/**
 * 底部静默空档活体指示器（方案 B）：
 * - 低饱和文字 + 丝绒光泽扫光（Shimmer），克制高级不喧宾夺主；
 * - 按阶段区分语义：思考中… / 整理结果中… / 继续处理中… / 等待你的选择…；
 * - 静默超过 6 秒后静默浮现极轻读秒，消除慢模型 Prefill 时的“卡死”错觉。
 */
export function StreamStatusIndicator({
  status,
  variant,
  elapsedThresholdSec = 6,
}: StreamStatusIndicatorProps) {
  const [elapsedSec, setElapsedSec] = useState(0)

  useEffect(() => {
    setElapsedSec(0)
    if (!status.showElapsed) return undefined
    const startedAt = Date.now()
    const timer = setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => clearInterval(timer)
  }, [status.resetKey, status.showElapsed])

  const showTimer = status.showElapsed && elapsedSec >= elapsedThresholdSec
  const shimmerClass = `agent-shimmer-text${status.phase === 'waiting_choice' ? ' is-choice' : ''}`

  if (variant === 'chat') {
    return (
      <div
        className={`chain-segment chain-thinking is-thinking-placeholder agent-stream-status is-chat is-${status.phase}`}
        role="status"
        aria-live="polite"
        data-stream-phase={status.phase}
      >
        <div className="chain-segment-header" aria-disabled="true">
          <span className="chain-label agent-stream-status-line">
            <span className={shimmerClass}>{status.label}</span>
            {showTimer && (
              <span className="agent-stream-status-elapsed">
                {formatStreamWaitingElapsed(elapsedSec)}
              </span>
            )}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`agent-stream-status is-${variant} is-${status.phase}`}
      role="status"
      aria-live="polite"
      data-stream-phase={status.phase}
    >
      <span className="agent-stream-status-line">
        <span className={shimmerClass}>{status.label}</span>
        {showTimer && (
          <span className="agent-stream-status-elapsed">
            {formatStreamWaitingElapsed(elapsedSec)}
          </span>
        )}
      </span>
    </div>
  )
}
