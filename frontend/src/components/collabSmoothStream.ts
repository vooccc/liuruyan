import type { CollabChatEvent } from '../api/chat'

/**
 * 议事厅按角色隔离的 P4 平滑流调度器（对齐单聊 useChatSubmitFlow.ts P4 Smooth Streaming）。
 *
 * 设计目标：
 * 1. 把高速模型（200+ token/s）的碎片抖动合并成稳定柔和的句子/半行节拍（正文 ~5.5 次/秒、思考 ~8 次/秒），
 *    消除“刷刷蹿到底、眼睛跟不上”的视觉躁动，同时把并行多角色时的 Markdown 重编译开销压低 80%+；
 * 2. **绝不拖慢最终输出速度**：
 *    - 后端网络流与工具执行完全不被阻塞；
 *    - 正文每次节拍把已到达的完整句子块整批吐出，不设低速硬上限积压尾巴；
 *    - 遇到 tool_call / tool_result / agent_end / agent_error / 流结束时 0ms 同步 forceFlush，
 *      既保严格时间顺序，又保证总完成耗时与直通完全一致。
 * 3. 并行盲答时每个 agent_id 拥有独立缓冲与定时器，互不干扰、绝不串台。
 */

interface SmoothConfig {
  eventType: 'agent_content' | 'thinking'
  flushChars: number
  flushTimeoutMs: number
  minIntervalMs: number
  boundaryRe: RegExp
  capStep: boolean
}

interface SmoothBuffer {
  config: SmoothConfig
  text: string
  template: CollabChatEvent | null
  timeoutId: ReturnType<typeof setTimeout> | null
  lastFlushAt: number
}

interface AgentBuffers {
  thinking: SmoothBuffer
  content: SmoothBuffer
}

const CONTENT_CONFIG: SmoothConfig = {
  eventType: 'agent_content',
  flushChars: 28,
  flushTimeoutMs: 200,
  minIntervalMs: 180,
  boundaryRe: /[。！？!?\n]/,
  capStep: false,
}

const THINKING_CONFIG: SmoothConfig = {
  eventType: 'thinking',
  flushChars: 22,
  flushTimeoutMs: 160,
  minIntervalMs: 120,
  boundaryRe: /[。！？；!?;,\n，]/,
  capStep: true,
}

export interface CollabSmoothDispatcher {
  push: (event: CollabChatEvent) => void
  flushAll: () => void
  dispose: () => void
}

function makeBuffer(config: SmoothConfig): SmoothBuffer {
  return {
    config,
    text: '',
    template: null,
    timeoutId: null,
    lastFlushAt: 0,
  }
}

export function createCollabSmoothDispatcher(
  onEmit: (event: CollabChatEvent) => void,
): CollabSmoothDispatcher {
  const byAgent = new Map<string, AgentBuffers>()

  const getBuffers = (agentId: string): AgentBuffers => {
    let entry = byAgent.get(agentId)
    if (!entry) {
      entry = {
        thinking: makeBuffer(THINKING_CONFIG),
        content: makeBuffer(CONTENT_CONFIG),
      }
      byAgent.set(agentId, entry)
    }
    return entry
  }

  const cancelTimer = (buf: SmoothBuffer) => {
    if (buf.timeoutId !== null) {
      clearTimeout(buf.timeoutId)
      buf.timeoutId = null
    }
  }

  const flushBuffer = (buf: SmoothBuffer, mode: 'throttle' | 'timeout' | 'force'): boolean => {
    if (!buf.text || !buf.template) return false
    const now = Date.now()
    if (mode === 'throttle' && buf.lastFlushAt > 0) {
      if (now - buf.lastFlushAt < buf.config.minIntervalMs) return false
    }

    let cutAt = -1
    if (mode === 'force') {
      cutAt = buf.text.length
    } else {
      const maxStep = buf.config.capStep
        ? Math.max(buf.config.flushChars + 14, 36)
        : buf.text.length
      const searchEnd = Math.min(buf.text.length, maxStep)
      for (let i = searchEnd - 1; i >= 0; i -= 1) {
        if (buf.config.boundaryRe.test(buf.text[i])) {
          cutAt = i + 1
          break
        }
      }
      if (cutAt < 0) {
        if (mode === 'throttle' && buf.text.length < buf.config.flushChars) return false
        cutAt = searchEnd
      }
    }

    const chunk = buf.text.slice(0, cutAt)
    buf.text = buf.text.slice(cutAt)
    buf.lastFlushAt = now
    if (!buf.text) {
      cancelTimer(buf)
    }
    onEmit({
      ...buf.template,
      type: buf.config.eventType,
      content: chunk,
    })
    return true
  }

  const scheduleTimer = (buf: SmoothBuffer, delayMs: number) => {
    if (!buf.text || buf.timeoutId !== null) return
    buf.timeoutId = setTimeout(() => {
      buf.timeoutId = null
      flushBuffer(buf, 'timeout')
      if (buf.text) {
        scheduleTimer(buf, buf.config.minIntervalMs)
      }
    }, delayMs)
  }

  const feedBuffer = (buf: SmoothBuffer, event: CollabChatEvent) => {
    const piece = event.content || ''
    if (!piece) return
    buf.text += piece
    buf.template = event
    const flushed = flushBuffer(buf, 'throttle')
    if (flushed && !buf.text) {
      cancelTimer(buf)
    } else {
      scheduleTimer(buf, flushed ? buf.config.minIntervalMs : buf.config.flushTimeoutMs)
    }
  }

  const forceFlushBuffer = (buf: SmoothBuffer) => {
    cancelTimer(buf)
    if (buf.text) {
      flushBuffer(buf, 'force')
    }
  }

  const forceFlushAgent = (agentId: string) => {
    const entry = byAgent.get(agentId)
    if (!entry) return
    forceFlushBuffer(entry.thinking)
    forceFlushBuffer(entry.content)
  }

  const flushAll = () => {
    for (const agentId of Array.from(byAgent.keys())) {
      forceFlushAgent(agentId)
    }
  }

  const dispose = () => {
    for (const entry of byAgent.values()) {
      cancelTimer(entry.thinking)
      cancelTimer(entry.content)
    }
    byAgent.clear()
  }

  const push = (event: CollabChatEvent) => {
    const agentId = event.agent_id
    if (event.type === 'agent_content' && agentId) {
      if (!event.content) return
      const entry = getBuffers(agentId)
      forceFlushBuffer(entry.thinking)
      feedBuffer(entry.content, event)
      return
    }

    if (event.type === 'thinking' && agentId) {
      if (!event.content) return
      const entry = getBuffers(agentId)
      forceFlushBuffer(entry.content)
      feedBuffer(entry.thinking, event)
      return
    }

    if (agentId) {
      forceFlushAgent(agentId)
      onEmit(event)
      if (event.type === 'agent_end' || event.type === 'agent_error') {
        const entry = byAgent.get(agentId)
        if (entry) {
          cancelTimer(entry.thinking)
          cancelTimer(entry.content)
          byAgent.delete(agentId)
        }
      }
      return
    }

    flushAll()
    onEmit(event)
  }

  return { push, flushAll, dispose }
}
