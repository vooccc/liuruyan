import { normalizeThinkingContent } from '../components/thinkingFormat'

/**
 * 游戏局（狼人杀 / 谁是卧底）平滑流式调度器与思考正文排版器。
 *
 * 1. 平滑流调度（对齐单聊 useChatSubmitFlow.ts P4 Smooth Streaming）：
 *    - 思考（thinking）：按句/分句边界（。！？；!?;,，\n）柔和推进（~8 次/秒，单步上限 36 字），
 *      配合思考视口自动贴底，让玩家看到一句一句自然往下推演；
 *    - 正文（text）：按强句子边界（。！？!?\n）块状推进（~5 次/秒）；
 *    - 严格保序：首个正文 chunk 到达时 0ms forceFlush 剩余思考缓冲，确保思考收尾折叠后紧接着出正文。
 *
 * 2. 思考文本排版（formatGameThinkingMarkdown）：
 *    - 保留模型已输出的 Markdown 与换行结构；
 *    - 若模型输出一整段无换行密集英文/中文推演，单调按完整句界拆成 2–3 句一组的呼吸段落
 *      （流式追加新句时已插入的段落边界不会回跳，零重排闪烁）。
 */

export type GameStreamKind = 'thinking' | 'text'

export interface GameStreamChunk {
  kind: GameStreamKind
  playerId: string
  playerName: string
  seatIndex: number
  actionKind: string
  text: string
}

interface SmoothConfig {
  kind: GameStreamKind
  flushChars: number
  flushTimeoutMs: number
  minIntervalMs: number
  boundaryRe: RegExp
  capStep: boolean
}

interface SmoothBuffer {
  config: SmoothConfig
  text: string
  meta: Omit<GameStreamChunk, 'kind' | 'text'> | null
  timeoutId: ReturnType<typeof setTimeout> | null
  lastFlushAt: number
}

const THINKING_CONFIG: SmoothConfig = {
  kind: 'thinking',
  flushChars: 22,
  flushTimeoutMs: 160,
  minIntervalMs: 120,
  boundaryRe: /[。！？；!?;,\n，]/,
  capStep: true,
}

const TEXT_CONFIG: SmoothConfig = {
  kind: 'text',
  flushChars: 30,
  flushTimeoutMs: 220,
  minIntervalMs: 200,
  boundaryRe: /[。！？!?\n]/,
  capStep: false,
}

export interface GameSmoothStreamDispatcher {
  push: (chunk: GameStreamChunk) => void
  flushAll: () => void
  reset: () => void
  dispose: () => void
}

function createBuffer(config: SmoothConfig): SmoothBuffer {
  return {
    config,
    text: '',
    meta: null,
    timeoutId: null,
    lastFlushAt: 0,
  }
}

export function createGameSmoothStream(
  onEmit: (chunk: GameStreamChunk) => void,
): GameSmoothStreamDispatcher {
  let activePlayerId = ''
  const thinkingBuf = createBuffer(THINKING_CONFIG)
  const textBuf = createBuffer(TEXT_CONFIG)

  const cancelTimer = (buf: SmoothBuffer) => {
    if (buf.timeoutId !== null) {
      clearTimeout(buf.timeoutId)
      buf.timeoutId = null
    }
  }

  const clearBuffer = (buf: SmoothBuffer) => {
    cancelTimer(buf)
    buf.text = ''
    buf.meta = null
    buf.lastFlushAt = 0
  }

  const flushBuffer = (buf: SmoothBuffer, mode: 'throttle' | 'timeout' | 'force'): boolean => {
    if (!buf.text || !buf.meta) return false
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

    const piece = buf.text.slice(0, cutAt)
    buf.text = buf.text.slice(cutAt)
    buf.lastFlushAt = now
    if (!buf.text) {
      cancelTimer(buf)
    }
    onEmit({
      ...buf.meta,
      kind: buf.config.kind,
      text: piece,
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

  const forceFlushBuffer = (buf: SmoothBuffer) => {
    cancelTimer(buf)
    if (buf.text) {
      flushBuffer(buf, 'force')
    }
  }

  const feedBuffer = (buf: SmoothBuffer, chunk: GameStreamChunk) => {
    if (!chunk.text) return
    buf.text += chunk.text
    buf.meta = {
      playerId: chunk.playerId,
      playerName: chunk.playerName,
      seatIndex: chunk.seatIndex,
      actionKind: chunk.actionKind,
    }
    const flushed = flushBuffer(buf, 'throttle')
    if (flushed && !buf.text) {
      cancelTimer(buf)
    } else {
      scheduleTimer(buf, flushed ? buf.config.minIntervalMs : buf.config.flushTimeoutMs)
    }
  }

  const flushAll = () => {
    forceFlushBuffer(thinkingBuf)
    forceFlushBuffer(textBuf)
  }

  const reset = () => {
    activePlayerId = ''
    clearBuffer(thinkingBuf)
    clearBuffer(textBuf)
  }

  const push = (chunk: GameStreamChunk) => {
    if (!chunk.text) return
    if (activePlayerId && activePlayerId !== chunk.playerId) {
      flushAll()
      clearBuffer(thinkingBuf)
      clearBuffer(textBuf)
    }
    activePlayerId = chunk.playerId

    if (chunk.kind === 'text') {
      // 思考结束进入正文：立刻排空剩余思考缓冲，保证思考先收尾折叠再出正文
      forceFlushBuffer(thinkingBuf)
      feedBuffer(textBuf, chunk)
      return
    }

    // thinking
    feedBuffer(thinkingBuf, chunk)
  }

  return {
    push,
    flushAll,
    reset,
    dispose: reset,
  }
}

const CJK_SENTENCE_END = /[。！？]/
const ASCII_SENTENCE_END = /[.!?]/
const NEXT_SENTENCE_START = /[A-Z\u4e00-\u9fff"“「『(（\d]/

/**
 * 将长段无换行的密集思考独白，单调按完整句界切分为呼吸感良好的 2–3 句小段。
 * 已有换行或 Markdown 列表/标题结构的内容原样保留。
 */
function breakDenseParagraph(paragraph: string): string {
  if (paragraph.length < 150) return paragraph
  // 含明显代码块或列表/标题特征时不介入
  if (/^\s*(?:[-*+]|\d+[.)]|#{1,6}\s|>|```)/.test(paragraph)) {
    return paragraph
  }

  const out: string[] = []
  let segmentStart = 0
  let charsSinceBreak = 0
  let sentencesSinceBreak = 0
  let i = 0

  while (i < paragraph.length) {
    const ch = paragraph[i]
    charsSinceBreak += 1

    let isSentenceBoundary = false
    let breakAfter = i + 1

    if (CJK_SENTENCE_END.test(ch)) {
      // 吸收紧随的右引号/右括号
      while (breakAfter < paragraph.length && /[”"’'」』）)]/.test(paragraph[breakAfter])) {
        breakAfter += 1
      }
      isSentenceBoundary = true
    } else if (ASCII_SENTENCE_END.test(ch)) {
      // 避免切开小数（1.5）、缩写或句末省略号中间
      const prev = i > 0 ? paragraph[i - 1] : ''
      const next = i + 1 < paragraph.length ? paragraph[i + 1] : ''
      const isDecimal = ch === '.' && /\d/.test(prev) && /\d/.test(next)
      const isEllipsis = ch === '.' && next === '.'
      if (!isDecimal && !isEllipsis) {
        let probe = i + 1
        while (probe < paragraph.length && /["'”’)]/.test(paragraph[probe])) {
          probe += 1
        }
        // 后面必须有空白且跟着下一句开头，才认定为已完成句界（流式严格单调）
        if (probe < paragraph.length && /\s/.test(paragraph[probe])) {
          let afterSpace = probe
          while (afterSpace < paragraph.length && /[ \t]/.test(paragraph[afterSpace])) {
            afterSpace += 1
          }
          if (afterSpace < paragraph.length && NEXT_SENTENCE_START.test(paragraph[afterSpace])) {
            isSentenceBoundary = true
            breakAfter = probe
          }
        }
      }
    }

    if (isSentenceBoundary) {
      sentencesSinceBreak += 1
      const hasMoreContent = paragraph.slice(breakAfter).trim().length > 0
      const shouldBreak = hasMoreContent && (
        (sentencesSinceBreak >= 2 && charsSinceBreak >= 115)
        || charsSinceBreak >= 175
      )
      if (shouldBreak) {
        out.push(paragraph.slice(segmentStart, breakAfter).trimEnd())
        let nextStart = breakAfter
        while (nextStart < paragraph.length && /[ \t]/.test(paragraph[nextStart])) {
          nextStart += 1
        }
        segmentStart = nextStart
        i = nextStart
        charsSinceBreak = 0
        sentencesSinceBreak = 0
        continue
      }
    }

    i += 1
  }

  if (segmentStart < paragraph.length) {
    out.push(paragraph.slice(segmentStart))
  }

  return out.join('\n\n')
}

export function formatGameThinkingMarkdown(raw: string): string {
  if (!raw) return ''
  const normalized = normalizeThinkingContent(raw)
    .replace(/\r\n?/g, '\n')
    .replace(/^\n+/, '')
    .replace(/\n+$/, '')
  if (!normalized.trim()) return ''

  // 按已有空行/单行分段处理：短行和已排好版的 Markdown 段落完全不动，
  // 仅对超过 150 字的无换行超长独白温和拆段。
  const lines = normalized.split('\n')
  const formattedLines = lines.map((line) => breakDenseParagraph(line))
  return formattedLines.join('\n')
}
