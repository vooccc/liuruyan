/**
 * Per-session SSE 长连接消费者。
 *
 * 职责（按事件类型分发）：
 * - session_token_usage → store.sessions[sid].tokenUsage
 * - backend_modified → 全局 backend toast
 * - message_added → 调用方刷新当前 session 消息
 *
 * 复用同一条 EventSource 长连接（per-session 一条，符合多并发硬约束）。
 */

import { useEffect } from 'react'
import { parseTokenUsagePayload, useAppStore, type BackendToast } from '../stores/useAppStore'
import { API_BASE } from '../api/base'
import { subscribeEventChannel } from '../lib/eventSocket'

// EventSource 默认事件 type 是 'message'；sse_manager 用 encode_sse_event 给每个
// 事件设 `event: <type>` 行，浏览器会按 type 路由到 addEventListener。
// 所以要为每种已知 type 注册 handler。
const KNOWN_EVENT_TYPES = [
  'message',
  'replay_control',
  'system_notice',
  'agent_tick_heartbeat',
  'agent_tick_speak',
  // Token 累计消耗（每次 LLM 调用累加后由 SessionManager.record_token_usage 发出）
  'session_token_usage',
  // 后端文件被角色写入（自进化护网 D：toast 通知 + diff 摘要）
  'backend_modified',
  'message_added',
  // 会话标题自动生成完成
  'session_title_updated',
]

export interface ParsedEvent {
  type: string
  kind?: string
  /** 统一归一化后的业务载荷（所有业务 reducer 只需读 payload，不再翻 event.raw） */
  payload: Record<string, unknown>
  event_id?: number
  raw: Record<string, unknown>
}

const ENVELOPE_KEYS = new Set(['type', 'event_id', 'event_seq', 'kind', 'ts', 'trace_id', 'payload'])

export function normalizeEventFrame(obj: Record<string, unknown> | null | undefined): ParsedEvent | null {
  if (!obj || typeof obj !== 'object') return null
  let payload: Record<string, unknown>
  if (typeof obj.payload === 'object' && obj.payload !== null && !Array.isArray(obj.payload)) {
    payload = obj.payload as Record<string, unknown>
  } else {
    // 兼容控制帧（如 replay_control）或极少数未包裹 payload 的平铺事件：
    // 在唯一入口层统一归一化到 payload，下游业务代码彻底摆脱双层字段兼容负担。
    payload = {}
    for (const [k, v] of Object.entries(obj)) {
      if (!ENVELOPE_KEYS.has(k)) {
        payload[k] = v
      }
    }
  }
  return {
    type: String(obj.type || ''),
    kind: typeof obj.kind === 'string' ? obj.kind : undefined,
    payload,
    event_id: typeof obj.event_id === 'number' ? obj.event_id : undefined,
    raw: obj,
  }
}

export function parseSseFrame(data: string): ParsedEvent | null {
  try {
    const parsed = JSON.parse(data)
    if (!parsed || typeof parsed !== 'object') return null
    return normalizeEventFrame(parsed as Record<string, unknown>)
  } catch {
    return null
  }
}

export function nextReplayCursor(
  currentCursor: number,
  event: ParsedEvent,
): { accept: boolean; cursor: number; fullSnapshot: boolean } {
  if (event.type === 'replay_control') {
    if (event.payload.resume_mode !== 'full_snapshot') {
      return { accept: false, cursor: currentCursor, fullSnapshot: false }
    }
    const latestEventId = Number(event.payload.latest_event_id)
    return {
      accept: false,
      cursor: Number.isFinite(latestEventId) ? latestEventId : 0,
      fullSnapshot: true,
    }
  }
  if (event.event_id === undefined) {
    return { accept: true, cursor: currentCursor, fullSnapshot: false }
  }
  if (event.event_id <= currentCursor) {
    return { accept: false, cursor: currentCursor, fullSnapshot: false }
  }
  return { accept: true, cursor: event.event_id, fullSnapshot: false }
}

/**
 * 处理 session_token_usage 事件：payload 是后端累加后的总值，前端覆盖式写入
 * （切勿做累加，否则断线续传会重复加）。
 */
export function reduceTokenUsageEvent(sid: string, event: ParsedEvent) {
  if (event.type !== 'session_token_usage') return
  const usage = parseTokenUsagePayload(event.payload)
  useAppStore.getState().setSessionTokenUsage(sid, usage)
}

/**
 * backend_modified：角色写改了 backend 文件（write_file/patch/edit_file/notebook_edit）。
 *
 * 统一从归一化后的 `parsed.payload` 读取（入口层已兼容平铺老帧）。
 * Toast 全局队列（不挂 session），UI 层从 store.backendToasts 渲染。
 */
export function reduceBackendModifiedEvent(parsed: ParsedEvent) {
  const p = parsed.payload
  const path = typeof p.path === 'string' ? p.path : ''
  if (!path) return
  const toast: BackendToast = {
    id: `bw_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    agentId: typeof p.agent_id === 'string' ? p.agent_id : undefined,
    toolName: typeof p.tool_name === 'string' ? p.tool_name : 'write',
    path,
    filename: typeof p.filename === 'string' ? p.filename : path.split(/[\\/]/).pop() || path,
    charsBefore: Number(p.chars_before) || 0,
    charsAfter: Number(p.chars_after) || 0,
    linesBefore: Number(p.lines_before) || 0,
    linesAfter: Number(p.lines_after) || 0,
    created: Boolean(p.created),
    backupPath: typeof p.backup_path === 'string' ? p.backup_path : undefined,
  }
  useAppStore.getState().pushBackendToast(toast)
}

/**
 * session_title_updated：会话标题自动生成完成。
 * 派发全局 window 事件供 Sidebar 及相关面板即时更新标题状态。
 */
export function reduceSessionTitleUpdatedEvent(sid: string, event: ParsedEvent) {
  const p = event.payload
  const title = typeof p.title === 'string' ? p.title : ''
  const sessionId = (typeof p.session_id === 'string' && p.session_id) || sid
  if (!title || !sessionId) return
  window.dispatchEvent(
    new CustomEvent('session_title_updated', {
      detail: { session_id: sessionId, title },
    }),
  )
}

/**
 * 为 sid 建立 SSE 长连接 + 增量维护 session 事件状态。
 *
 * sid=null/empty 时不建连接；sid 切换时旧连接关闭、新连接开启。
 *
 * 断线续传：cursor（last_event_id）从 useAppStore.sessions[sid].lastEventId 读 / 写。
 * 首次连接 cursor 默认 0（对齐 sse_manager 契约：last_event_id=0 → 回放
 * 整个 ring buffer），URL 始终带 `?last_event_id=N`——浏览器原生 EventSource
 * 不支持自定义 header，主动 `new EventSource` 没法走 Last-Event-ID header，
 * 必须靠 query param 让 backend 找到游标。
 *
 * P1.7（架构重构 2026-05-23）：原本用 `useRef<Map<sid, cursor>>` 持有 cursor。
 * 但 store 早就有 `sessions[sid].lastEventId` 字段（注释明写"用于断线续传"）+ 配套
 * action `setSessionLastEventId`——是重复造轮子。迁到 store 后跟 Chat lifecycle 解耦，
 * 即使 Chat unmount/remount 也能从原游标续传，不会重放 backend ring buffer。
 */
export function useDispatchEventConsumer(
  sid: string | null | undefined,
  options: {
    onMessageAdded?: (sid: string, event: ParsedEvent) => void
    onFullSnapshot?: (sid: string, event: ParsedEvent) => void | Promise<void>
  } = {},
) {
  useEffect(() => {
    const targetSid = (sid || '').trim()
    if (!targetSid) return

    let cancelled = false

    const handler = async (rawObj: Record<string, unknown>) => {
      if (cancelled) return
      const parsed = normalizeEventFrame(rawObj)
      if (!parsed) return
      const currentCursor = useAppStore.getState().sessions[targetSid]?.lastEventId ?? 0
      const cursorDecision = nextReplayCursor(currentCursor, parsed)
      if (cursorDecision.fullSnapshot) {
        try {
          await options.onFullSnapshot?.(targetSid, parsed)
          useAppStore.getState().resetSessionLastEventId(targetSid, cursorDecision.cursor)
        } catch (err) {
          console.warn('[SessionSSE] full snapshot recovery failed', err)
        }
      } else if (cursorDecision.cursor !== currentCursor) {
        // P1.7：游标写回 store（持久化跨 Chat unmount）。
        useAppStore.getState().setSessionLastEventId(targetSid, cursorDecision.cursor)
      }
      if (!cursorDecision.accept) return
      try {
        // 按事件 type 分发（复用全局 WebSocket，单连接多路复用）
        if (parsed.type === 'session_token_usage') {
          reduceTokenUsageEvent(targetSid, parsed)
        } else if (parsed.type === 'message_added') {
          options.onMessageAdded?.(targetSid, parsed)
        } else if (parsed.type === 'backend_modified') {
          reduceBackendModifiedEvent(parsed)
        } else if (parsed.type === 'session_title_updated') {
          reduceSessionTitleUpdatedEvent(targetSid, parsed)
        }
      } catch (err) {
        console.warn('[SessionSSE] reduce error', err)
      }
    }

    const unsubscribe = subscribeEventChannel(`session:${targetSid}`, (ev) => {
      void handler(ev)
    }, {
      getLastEventId: () => useAppStore.getState().sessions[targetSid]?.lastEventId ?? 0,
      sseFallbackUrl: () => {
        const cursor = useAppStore.getState().sessions[targetSid]?.lastEventId ?? 0
        return `${API_BASE}/sessions/${encodeURIComponent(targetSid)}/events?last_event_id=${cursor}`
      },
      sseEventTypes: KNOWN_EVENT_TYPES,
    })

    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [sid, options.onFullSnapshot, options.onMessageAdded])
}
