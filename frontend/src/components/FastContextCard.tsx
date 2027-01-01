import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  Copy,
  Check,
} from 'lucide-react'
import type { ContentSegment } from '../api/chat'
import { useI18n } from '../i18n'

/**
 * FastContextCard - 高性能语义代码检索与推演流式卡片（黄金平衡版）。
 *
 * 核心交互与生命周期：
 * 1. 运行中（单舞台多轮动态执行）：
 *    - 卡片默认展开，展示当前轮次的 Thought 自然段落与交错步进胶囊。
 *    - 步骤执行完毕后由暖金细环转为精致空心绿圈勾 + 等宽耗时。
 *    - 跨轮时当前轮平滑向上卷收（260ms），再展开下一轮推演与步骤。
 * 2. 检索完成（干脆直收，杜绝二次跳动）：
 *    - 最后一轮绿勾亮齐后短暂停留 280ms，整张卡片直接平滑卷收为单行摘要条，
 *      同时边框轻闪一抹暖金收尾，并在折叠态下静默切换为终态结果视图。
 * 3. 手动展开 / 历史回放：
 *    - 顶部 90% 空间展示纯净命中文件列表（弱化目录 + 醒目文件名 + 独立行号胶囊 + 复制路径）。
 *    - 底部保留一条 30px 极轻单行脚标（检索过程 · N 轮 M 步 | R1 / R2 / R3），按需点击展开单轮明细。
 */

export interface FastContextStep {
  action: string
  command: string
  duration?: number
  round?: number
  status?: 'running' | 'done' | string
}

export interface FastContextRound {
  round: number
  thought?: string
  thought_duration?: number
  steps: FastContextStep[]
  isCompleted?: boolean
}

export interface FastContextResult {
  path: string
  full_path?: string
  ranges?: number[][]
  reason?: string
  hits?: number
  matched_symbol?: string
}

export interface FastContextPayload {
  search_id?: string
  query?: string
  status?: string
  round?: number
  thought?: string
  thought_duration?: number
  action?: string
  command?: string
  duration?: number
  done?: boolean
  results?: FastContextResult[]
  keywords?: string[]
  steps?: FastContextStep[]
  rounds?: FastContextRound[]
  total_duration?: number
}

/** 清理 protobuf 二进制残余字符（\\x12\\x04 等豆腐块）与不可见控制字符，标准化列表方块字符为圆点 */
export function cleanThoughtText(text?: string): string {
  if (!text) return ''
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFD]/g, '')
    .replace(/[\u25a0-\u25ff\u2b12-\u2b1b]/g, '')
    .trim()
}

/** 提取 tool_call.arguments.query */
export function pickFastContextQuery(seg: ContentSegment): string {
  const a1 = (seg.arguments as { query?: unknown } | undefined)?.query
  if (typeof a1 === 'string' && a1) return a1
  const a2 = (seg.toolCall?.input as { query?: unknown } | undefined)?.query
  if (typeof a2 === 'string' && a2) return a2
  if (typeof seg.arguments === 'string') {
    try {
      const obj = JSON.parse(seg.arguments)
      if (obj && typeof obj.query === 'string') return obj.query
      if (obj && typeof obj.pattern === 'string') return obj.pattern
    } catch { /* ignore */ }
  }
  const a3 = (seg.arguments as { pattern?: unknown } | undefined)?.pattern
  if (typeof a3 === 'string' && a3) return a3
  return ''
}

/** 从 tool_result 或 tool_call 中提取 search_id */
export function pickFastContextSearchIdFromResult(resultSegment?: ContentSegment | null): string | null {
  if (!resultSegment) return null
  const raw = resultSegment.result ?? resultSegment.content ?? ''
  let obj: any = null
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      const m = raw.match(/"search_id"\s*:\s*["']([^"']+)["']/)
      if (m) return m[1]
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw
  }
  if (obj && typeof obj === 'object') {
    if (typeof obj.search_id === 'string' && obj.search_id) return obj.search_id
    if (typeof obj._meta?.search_id === 'string' && obj._meta.search_id) return obj._meta.search_id
  }
  return null
}

/** 找出跟 tool_call 关联的 live fast_context_chunk segments */
export function findLiveChunksForFastContext(
  segments: ContentSegment[],
  toolCallSegment: ContentSegment,
  resultSegment?: ContentSegment | null,
): ContentSegment[] {
  const queryText = pickFastContextQuery(toolCallSegment).trim()
  const resultSearchId = pickFastContextSearchIdFromResult(resultSegment)

  // 1. 在 segments 列表中定位当前 tool_call 的下标位置
  let callIdx = segments.indexOf(toolCallSegment)
  if (callIdx === -1) {
    callIdx = segments.findIndex((s) => {
      if (s === toolCallSegment) return true
      if (s.id != null && toolCallSegment.id != null && s.id === toolCallSegment.id) return true
      if (s.tool_use_id && toolCallSegment.tool_use_id && s.tool_use_id === toolCallSegment.tool_use_id) return true
      return false
    })
  }

  // 2. 如果找到 callIdx，严格在本次 tool_call 的生命周期物理区间内收集
  if (callIdx !== -1) {
    // 计算本次 tool_call 作用域的右边界：遇到下一个 tool_call 即刻截止
    let endIdx = segments.length
    for (let i = callIdx + 1; i < segments.length; i++) {
      const s = segments[i]
      const isNextToolCall = s.type === 'tool_call' || Boolean(s.toolCall) || (Boolean(s.tool_name) && s.type !== 'system_notice')
      if (isNextToolCall) {
        endIdx = i
        break
      }
    }

    const candidateChunks: ContentSegment[] = []
    let boundSearchId: string | null = resultSearchId

    for (let i = callIdx + 1; i < endIdx; i++) {
      const s = segments[i]
      if (s.type !== 'system_notice' || s.kind !== 'fast_context_chunk') continue
      const p = s.payload as FastContextPayload | undefined
      if (!p) continue

      // 若尚未绑定 search_id，以区间内出现的首个 search_id 锁定
      if (!boundSearchId && p.search_id) {
        boundSearchId = p.search_id
      }

      // 存在 search_id 时必须严格一致，杜绝跨实例污染
      if (boundSearchId && p.search_id && p.search_id !== boundSearchId) {
        continue
      }

      // 双方均有 query 时必须严格匹配
      if (queryText && p.query && p.query.trim() !== queryText) {
        continue
      }

      candidateChunks.push(s)
    }

    if (candidateChunks.length > 0) {
      return candidateChunks
    }
  }

  // 3. Fallback：如果无法从 segments 获取下标，根据 search_id 或 query 精确过滤
  if (resultSearchId) {
    return segments.filter((s) => {
      if (s.type !== 'system_notice' || s.kind !== 'fast_context_chunk') return false
      const p = s.payload as FastContextPayload | undefined
      return Boolean(p && p.search_id === resultSearchId)
    })
  }

  if (queryText) {
    return segments.filter((s) => {
      if (s.type !== 'system_notice' || s.kind !== 'fast_context_chunk') return false
      const p = s.payload as FastContextPayload | undefined
      return Boolean(p && p.query && p.query.trim() === queryText)
    })
  }

  // 严禁无脑 return true，避免任何无归属 chunk 窜入历史卡片
  return []
}

/** 从 tool_result 中提取历史重放数据 */
export function buildSyntheticChunksForFastContext(
  toolCallSegment: ContentSegment,
  resultSegment: ContentSegment | undefined | null,
): ContentSegment[] {
  if (!resultSegment) return []
  const query = pickFastContextQuery(toolCallSegment)

  let raw: any = resultSegment.result ?? resultSegment.content ?? ''
  let obj: any = null

  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw)
    } catch {
      // 容错：若 JSON 被意外截断，尝试提取 JSON 中的 results 数组片段
      const resultsMatch = raw.match(/"results"\s*:\s*(\[[^\]]*\])/)
      if (resultsMatch) {
        try {
          const parsedResults = JSON.parse(resultsMatch[1])
          obj = { results: parsedResults }
        } catch { /* ignore */ }
      }
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw
  }

  // 合并 obj 与 obj._meta（无论 results 在顶级还是在 _meta 内均能完整提取）
  const meta: any = {
    ...(obj && typeof obj === 'object' ? obj : {}),
    ...((obj && typeof obj === 'object' && obj._meta && typeof obj._meta === 'object') ? obj._meta : {}),
  }

  // 提取优先级：顶级非空数组 > _meta 非空数组 > 兜底属性
  const candidateResults: FastContextResult[] = (Array.isArray(obj?.results) && obj.results.length > 0)
    ? obj.results
    : (Array.isArray(obj?._meta?.results) && obj._meta.results.length > 0)
    ? obj._meta.results
    : (Array.isArray(meta.results) && meta.results.length > 0)
    ? meta.results
    : []

  const candidateSteps = (Array.isArray(obj?.steps) && obj.steps.length > 0)
    ? obj.steps
    : (Array.isArray(obj?._meta?.steps) && obj._meta.steps.length > 0)
    ? obj._meta.steps
    : (Array.isArray(meta.steps) && meta.steps.length > 0)
    ? meta.steps
    : []

  let candidateRounds = (Array.isArray(obj?.rounds) && obj.rounds.length > 0)
    ? obj.rounds
    : (Array.isArray(obj?._meta?.rounds) && obj._meta.rounds.length > 0)
    ? obj._meta.rounds
    : (Array.isArray(meta.rounds) && meta.rounds.length > 0)
    ? meta.rounds
    : []

  const candidateKeywords = (Array.isArray(obj?.keywords) && obj.keywords.length > 0)
    ? obj.keywords
    : (Array.isArray(obj?._meta?.keywords) && obj._meta.keywords.length > 0)
    ? obj._meta.keywords
    : (Array.isArray(meta.keywords) && meta.keywords.length > 0)
    ? meta.keywords
    : []

  // 纯文本 summary 解析兜底 (如 "1. `path/to/file.ts` (L10-50): ...")
  let finalResults = candidateResults
  if (finalResults.length === 0) {
    const textToScan = typeof raw === 'string'
      ? raw
      : (typeof obj?.summary === 'string' ? obj.summary : '')
    if (textToScan) {
      const textResults: FastContextResult[] = []
      const lineRegex = /(?:^|\n)\s*(?:\d+\.|\*|-)\s*[`']?([a-zA-Z0-9_\-./\\]+\.[a-zA-Z0-9_]+)[`']?(?:\s*\(?(?:L)?(\d+)(?:-(\d+))?\)?)*(?:\s*[-:]\s*([^\n]+))?/g
      for (const m of textToScan.matchAll(lineRegex)) {
        const fpath = m[1].replace(/^[\\/]/, '')
        if (anyEndsWith(fpath, ['.ts', '.tsx', '.js', '.jsx', '.py', '.json', '.css', '.html', '.md', '.vue', '.rs', '.go'])) {
          const r1 = m[2] ? parseInt(m[2], 10) : 1
          const r2 = m[3] ? parseInt(m[3], 10) : (r1 + 60)
          const reason = m[4]?.trim() || 'Matched location'
          textResults.push({ path: fpath, ranges: [[r1, r2]], reason })
        }
      }
      if (textResults.length > 0) {
        finalResults = textResults
      }
    }
  }

  // 若只有 steps 没有 rounds，自动补齐单轮结构用于多轮流程展示
  if (candidateRounds.length === 0 && candidateSteps.length > 0) {
    candidateRounds = [{
      round: 1,
      thought: cleanThoughtText(meta.thought),
      thought_duration: meta.thought_duration,
      steps: [...candidateSteps],
      isCompleted: true,
    }]
  } else if (candidateRounds.length > 0) {
    candidateRounds = candidateRounds
      .map((r: any, idx: number) => ({
        ...r,
        round: r.round || idx + 1,
        thought: cleanThoughtText(r.thought),
        steps: Array.isArray(r.steps) ? [...r.steps] : [],
        isCompleted: true,
      }))
      .filter((r: any) => r.steps.length > 0 || Boolean(r.thought))
  }

  const syntheticChunk: ContentSegment = {
    id: 0,
    type: 'system_notice',
    kind: 'fast_context_chunk',
    content: '',
    payload: {
      query: meta.query || query,
      done: true,
      status: 'completed',
      thought: cleanThoughtText(meta.thought),
      thought_duration: meta.thought_duration,
      steps: [...candidateSteps],
      rounds: candidateRounds,
      results: finalResults,
      keywords: candidateKeywords,
      total_duration: meta.total_duration,
    },
  }

  return [syntheticChunk]
}

function anyEndsWith(str: string, exts: string[]): boolean {
  return exts.some((e) => str.endsWith(e))
}

/** 解析匹配原因中的关键词与命中频次 (例如: Directly matched symbol 'attachment' (12 hits)) */
export function parseResultReason(reason?: string): {
  keyword?: string
  hits?: number
  cleanDetail?: string
} {
  if (!reason) return {}
  const wordMatch = reason.match(/['"]([^'"]+)['"]/)
  const keyword = wordMatch ? wordMatch[1] : undefined

  // 匹配 hits 数字：优先从 (X hits) 或 X hits 提取，其次从 X search occurrences 提取
  let hits: number | undefined
  const hitsMatch = reason.match(/\((\d+)\s*hits?\)/i) || reason.match(/(\d+)\s*hits?/i)
  if (hitsMatch) {
    hits = parseInt(hitsMatch[1], 10)
  } else {
    const occMatch = reason.match(/(\d+)\s*search\s*occurrences?/i)
    if (occMatch) {
      hits = parseInt(occMatch[1], 10)
    }
  }

  // 过滤清洗掉内部机械兜底文本 (如 Matched 2 search occurrences 等)，保留真实业务描述
  let cleanDetail = reason
  cleanDetail = cleanDetail.replace(/Directly matched symbol\s*['"][^'"]*['"]\s*(?:\(\d+\s*hits?\))?\s*(?:-\s*)?/gi, '')
  cleanDetail = cleanDetail.replace(/Matched\s*\d+\s*search\s*occurrences?\s*(?:in codebase)?/gi, '')
  cleanDetail = cleanDetail.replace(/\(\d+\s*hits?\)/gi, '')
  cleanDetail = cleanDetail.replace(/^[-\s:·]+/, '').replace(/[-\s:·]+$/, '').trim()

  return { keyword, hits, cleanDetail: cleanDetail || undefined }
}

/** Devin 风格文件扩展名小徽标 (如 py, js, ts, mdc 等) */
export function renderFileBadge(path: string) {
  const extMatch = path.match(/\.([a-zA-Z0-9]+)$/)
  const ext = (extMatch ? extMatch[1] : '').toLowerCase()

  let label = ext.toUpperCase() || 'FILE'
  let colorClass = 'fc-badge-default'

  if (ext === 'py') {
    label = 'py'
    colorClass = 'fc-badge-python'
  } else if (ext === 'js' || ext === 'mjs' || ext === 'cjs') {
    label = 'js'
    colorClass = 'fc-badge-js'
  } else if (ext === 'ts' || ext === 'mts' || ext === 'cts') {
    label = 'ts'
    colorClass = 'fc-badge-ts'
  } else if (ext === 'tsx' || ext === 'jsx') {
    label = ext
    colorClass = 'fc-badge-react'
  } else if (ext === 'md' || ext === 'mdc' || ext === 'markdown') {
    label = 'md'
    colorClass = 'fc-badge-md'
  } else if (ext === 'json') {
    label = '{}'
    colorClass = 'fc-badge-json'
  } else if (ext === 'css' || ext === 'scss' || ext === 'less') {
    label = 'css'
    colorClass = 'fc-badge-css'
  } else if (ext === 'html' || ext === 'htm') {
    label = 'html'
    colorClass = 'fc-badge-html'
  } else if (ext === 'rs') {
    label = 'rs'
    colorClass = 'fc-badge-rust'
  } else if (ext === 'go') {
    label = 'go'
    colorClass = 'fc-badge-go'
  }

  return <span className={`fc-file-badge ${colorClass}`}>{label}</span>
}

/** 将文件路径拆为淡化目录前缀 + 提亮文件名（如 backend/services/ + base.py） */
function splitDisplayPath(path: string): { dir: string; file: string } {
  const normalized = path.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx === -1) return { dir: '', file: normalized }
  return {
    dir: normalized.slice(0, idx + 1),
    file: normalized.slice(idx + 1),
  }
}

/** 稳重几何光学准星图标（呼应柳如烟光棱视觉语言，取代旧版卡通望远镜） */
function FastContextEmblem({ searching = false }: { searching?: boolean }) {
  return (
    <svg
      width="13.5"
      height="13.5"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`fc-emblem-svg${searching ? ' is-searching' : ''}`}
      aria-hidden="true"
    >
      <g className="fc-emblem-ring">
        <circle cx="12" cy="12" r="8.2" strokeOpacity="0.88" />
        <line x1="12" y1="2.2" x2="12" y2="5" />
        <line x1="12" y1="19" x2="12" y2="21.8" />
        <line x1="2.2" y1="12" x2="5" y2="12" />
        <line x1="19" y1="12" x2="21.8" y2="12" />
      </g>
      <path d="M12 7.6 15.2 12 12 16.4 8.8 12 12 7.6Z" strokeWidth="1.45" strokeOpacity="0.72" />
      <circle className="fc-emblem-core" cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
    </svg>
  )
}

/** 精致空心绿圆对勾（克制轻盈，告别荧光实心圆） */
function StepDoneCheckIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="fc-step-check-svg"
      aria-hidden="true"
    >
      <circle cx="10" cy="10" r="7.5" strokeOpacity="0.65" />
      <polyline points="6.8 10.2 9.1 12.4 13.4 7.8" />
    </svg>
  )
}

interface FastContextCardProps {
  searchId?: string
  query?: string
  chunks: ContentSegment[]
  toolCallSegment?: ContentSegment
  resultSegment?: ContentSegment | null
  expanded?: boolean
  onToggle?: () => void
}

export function FastContextCard({
  chunks,
  toolCallSegment,
  resultSegment,
  onToggle,
}: FastContextCardProps) {
  const { t } = useI18n()
  // 解析多轮与汇总数据
  const state = useMemo(() => {
    const defaultQuery = toolCallSegment ? pickFastContextQuery(toolCallSegment) : ''
    let activeQuery = defaultQuery
    let finalThought: string | undefined
    let isDone = Boolean(resultSegment)
    let results: FastContextResult[] = []
    let keywords: string[] = []
    let totalDuration: number | undefined

    const roundsMap = new Map<number, FastContextRound>()

    // 辅助函数：确保对应轮次结构存在
    const ensureRound = (rNum: number): FastContextRound => {
      let r = roundsMap.get(rNum)
      if (!r) {
        r = { round: rNum, steps: [], isCompleted: false }
        roundsMap.set(rNum, r)
      }
      return r
    }

    const boundCardSearchId = pickFastContextSearchIdFromResult(resultSegment)

    for (const chunk of chunks) {
      const p = chunk.payload as FastContextPayload | undefined
      if (!p) continue

      // 若卡片已锁定 search_id，忽略其它实例的杂散数据
      if (boundCardSearchId && p.search_id && p.search_id !== boundCardSearchId) {
        continue
      }
      if (activeQuery && p.query && p.query.trim() !== activeQuery.trim()) {
        continue
      }

      if (p.query) activeQuery = p.query
      if (p.done) isDone = true
      if (p.total_duration) totalDuration = p.total_duration

      // 如果 payload 直接携带了完整 rounds 历史（如重放）
      if (Array.isArray(p.rounds) && p.rounds.length > 0) {
        for (const rnd of p.rounds) {
          const cleanT = cleanThoughtText(rnd.thought)
          const rSteps = Array.isArray(rnd.steps) ? [...rnd.steps] : []
          if (rSteps.length > 0 || cleanT) {
            const rObj = ensureRound(rnd.round)
            rObj.thought = cleanT
            rObj.thought_duration = rnd.thought_duration
            rObj.steps = rSteps
            rObj.isCompleted = true
          }
        }
      }

      const rNum = p.round || 1
      const curRound = ensureRound(rNum)

      if (p.thought) {
        const cleaned = cleanThoughtText(p.thought)
        if (cleaned) {
          curRound.thought = cleaned
          finalThought = cleaned
        }
      }
      if (p.thought_duration) curRound.thought_duration = p.thought_duration
      if (p.status === 'round_done') {
        curRound.isCompleted = true
        curRound.steps = curRound.steps.map((s) => ({ ...s, status: 'done' }))
        for (const [rIdx, r] of roundsMap.entries()) {
          if (rIdx < rNum) {
            r.isCompleted = true
          }
        }
      }

      // 当出现下一轮数据 (rNum > 1) 时，先前所有历史轮次必然已经执行完毕
      if (rNum > 1) {
        for (const [rIdx, r] of roundsMap.entries()) {
          if (rIdx < rNum) {
            r.isCompleted = true
          }
        }
      }

      // 增量步骤事件处理
      if (p.action && p.command) {
        const cmdText = p.command
        const existingIdx = curRound.steps.findIndex((s) => s.command === cmdText)
        const stepEntry: FastContextStep = {
          action: p.action,
          command: cmdText,
          duration: p.duration,
          round: rNum,
          status: (p.status as 'running' | 'done') || 'done',
        }

        const nextSteps = [...curRound.steps]
        if (existingIdx >= 0) {
          nextSteps[existingIdx] = stepEntry
        } else {
          nextSteps.push(stepEntry)
        }
        curRound.steps = nextSteps
      }

      // 整体 results
      if (Array.isArray(p.results) && p.results.length > 0) {
        results = p.results
      }
      if (Array.isArray(p.keywords) && p.keywords.length > 0) {
        keywords = p.keywords
      }
    }

    // 从 resultSegment 反解兜底（以 tool_result 权威结果为准）
    if (resultSegment) {
      isDone = true
      let raw: any = resultSegment.result ?? resultSegment.content ?? ''
      let obj: any = null
      if (typeof raw === 'string') {
        try { obj = JSON.parse(raw) } catch { /* ignore */ }
      } else if (raw && typeof raw === 'object') {
        obj = raw
      }

      if (obj && typeof obj === 'object') {
        const meta = { ...obj, ...(obj._meta || {}) }
        const objResults = (Array.isArray(obj.results) && obj.results.length > 0)
          ? obj.results
          : (Array.isArray(obj._meta?.results) && obj._meta.results.length > 0)
          ? obj._meta.results
          : (Array.isArray(meta.results) && meta.results.length > 0)
          ? meta.results
          : []
        const hasExplicitResults = Array.isArray(obj.results) || Array.isArray(obj._meta?.results) || Array.isArray(meta.results)
        if (hasExplicitResults) {
          results = objResults
        } else if (objResults.length > 0 && results.length === 0) {
          results = objResults
        }

        const objKeywords = (Array.isArray(obj.keywords) && obj.keywords.length > 0)
          ? obj.keywords
          : (Array.isArray(obj._meta?.keywords) && obj._meta.keywords.length > 0)
          ? obj._meta.keywords
          : (Array.isArray(meta.keywords) && meta.keywords.length > 0)
          ? meta.keywords
          : []
        const hasExplicitKeywords = Array.isArray(obj.keywords) || Array.isArray(obj._meta?.keywords) || Array.isArray(meta.keywords)
        if (hasExplicitKeywords) {
          keywords = objKeywords
        } else if (objKeywords.length > 0 && keywords.length === 0) {
          keywords = objKeywords
        }

        if (meta.total_duration && !totalDuration) totalDuration = meta.total_duration
        if (meta.thought && !finalThought) finalThought = cleanThoughtText(meta.thought)

        const objRounds = (Array.isArray(obj.rounds) && obj.rounds.length > 0)
          ? obj.rounds
          : (Array.isArray(obj._meta?.rounds) && obj._meta.rounds.length > 0)
          ? obj._meta.rounds
          : (Array.isArray(meta.rounds) && meta.rounds.length > 0)
          ? meta.rounds
          : []
        const objSteps = (Array.isArray(obj.steps) && obj.steps.length > 0)
          ? obj.steps
          : (Array.isArray(obj._meta?.steps) && obj._meta.steps.length > 0)
          ? obj._meta.steps
          : (Array.isArray(meta.steps) && meta.steps.length > 0)
          ? meta.steps
          : []

        if (objRounds.length > 0 && roundsMap.size === 0) {
          for (const rnd of objRounds) {
            const cleanT = cleanThoughtText(rnd.thought)
            const rSteps = Array.isArray(rnd.steps) ? [...rnd.steps] : []
            if (rSteps.length > 0 || cleanT) {
              const rObj = ensureRound(rnd.round)
              rObj.thought = cleanT
              rObj.thought_duration = rnd.thought_duration
              rObj.steps = rSteps
              rObj.isCompleted = true
            }
          }
        } else if (objSteps.length > 0 && roundsMap.size === 0) {
          const rObj = ensureRound(1)
          rObj.thought = cleanThoughtText(meta.thought)
          rObj.steps = Array.isArray(objSteps) ? [...objSteps] : []
          rObj.isCompleted = true
        }
      }
    }

    const rawRounds = Array.from(roundsMap.values())
      .map((r) => ({
        ...r,
        steps: Array.isArray(r.steps) ? [...r.steps] : [],
        thought: cleanThoughtText(r.thought),
      }))

    if (isDone) {
      for (const r of rawRounds) {
        r.isCompleted = true
        r.steps = r.steps.map((s) => ({ ...s, status: 'done' }))
      }
    }

    const maxRoundInMap = rawRounds.length > 0
      ? Math.max(...rawRounds.map((r) => r.round))
      : 1

    const sortedRounds = rawRounds
      .filter((r) => {
        // 过滤幽灵轮：必须有至少 1 个步骤，或者处于运行中的当前轮且包含有效思考文字
        if (r.steps.length > 0) return true
        if (!isDone && r.round === maxRoundInMap && r.thought) {
          const meaningful = r.thought.replace(/[^a-zA-Z0-9\u4e00-\u9fa5]/g, '')
          return meaningful.length >= 2
        }
        return false
      })
      .sort((a, b) => a.round - b.round)

    const activeRoundNum = sortedRounds.length > 0
      ? sortedRounds[sortedRounds.length - 1].round
      : maxRoundInMap

    return {
      query: activeQuery,
      thought: finalThought,
      isDone,
      results,
      keywords,
      totalDuration,
      rounds: sortedRounds,
      activeRoundNum,
    }
  }, [chunks, toolCallSegment, resultSegment])

  // 识别是否为首次挂载即已完成的历史回放（如刷新或查看历史消息）
  const isInitialReplay = useRef<boolean>(state.isDone)

  // 卡片展开/收起状态机
  const [isCardExpanded, setIsCardExpanded] = useState<boolean>(!state.isDone)
  const [justFinished, setJustFinished] = useState<boolean>(false)
  const userManuallyToggledRef = useRef<boolean>(false)
  const [copiedPath, setCopiedPath] = useState<string | null>(null)

  // 底部 30px 按需检索轨迹抽屉状态（默认关闭，点击 R1/R2/R3 才丝滑展开）
  const [selectedTraceRound, setSelectedTraceRound] = useState<number | null>(null)
  const [renderedTraceRound, setRenderedTraceRound] = useState<number | null>(null)

  // 单舞台多轮卷起/展开编排（逐轮展开 → 向上卷收 → 末轮完成直接丝滑合拢成单行摘要，杜绝正文二次跳动）
  const [displayedRound, setDisplayedRound] = useState<number | null>(
    isInitialReplay.current ? null : state.activeRoundNum,
  )
  const [liveStageExpanded, setLiveStageExpanded] = useState<boolean>(!isInitialReplay.current)
  const [liveStageMounted, setLiveStageMounted] = useState<boolean>(!isInitialReplay.current)
  const [showResultsSection, setShowResultsSection] = useState<boolean>(isInitialReplay.current)

  const prevRoundRef = useRef<number>(state.activeRoundNum)
  const roundSwitchTimerRef = useRef<number | null>(null)

  // 1. 跨轮次单舞台流转（Round 1 → 向上卷起 → 展开 Round 2 → 向上卷起 → Round 3）
  useEffect(() => {
    if (isInitialReplay.current || state.isDone) return

    if (state.activeRoundNum > prevRoundRef.current) {
      const nextRound = state.activeRoundNum
      prevRoundRef.current = nextRound

      if (roundSwitchTimerRef.current !== null) {
        window.clearTimeout(roundSwitchTimerRef.current)
      }

      // 阶段 1：当前轮平滑向上卷起清空舞台（260ms）
      setLiveStageExpanded(false)

      // 阶段 2：卷起完成后切入下一轮并顺畅向下展开
      roundSwitchTimerRef.current = window.setTimeout(() => {
        roundSwitchTimerRef.current = null
        setDisplayedRound(nextRound)
        setLiveStageExpanded(true)
      }, 270)
    } else if (displayedRound === null && state.rounds.length > 0) {
      setDisplayedRound(state.activeRoundNum)
      setLiveStageExpanded(true)
    }
  }, [state.activeRoundNum, state.isDone, state.rounds.length, displayedRound])

  useEffect(() => () => {
    if (roundSwitchTimerRef.current !== null) {
      window.clearTimeout(roundSwitchTimerRef.current)
      roundSwitchTimerRef.current = null
    }
  }, [])

  // 2. 检索完成终态编排（干脆直收，无多余弹跳）：
  //    最后一轮绿勾亮齐短暂停留（280ms）→ 整张卡片直接平滑卷收为单行摘要 + 暖金收尾轻闪 →
  //    收合完成后在折叠态下静默切换内部 DOM 为终态结果列表 + 30px 按需轨迹脚标
  const finishHandledRef = useRef<boolean>(false)

  useEffect(() => {
    if (isInitialReplay.current) return
    if (!state.isDone || finishHandledRef.current) return

    finishHandledRef.current = true
    if (roundSwitchTimerRef.current !== null) {
      window.clearTimeout(roundSwitchTimerRef.current)
      roundSwitchTimerRef.current = null
    }

    const finalRound = state.activeRoundNum
    setDisplayedRound(finalRound)
    setLiveStageExpanded(true)

    const collapseOrStowTimer = window.setTimeout(() => {
      if (!userManuallyToggledRef.current) {
        setIsCardExpanded(false)
        setJustFinished(true)
      } else {
        setLiveStageExpanded(false)
      }
    }, 280)

    const silentSwapTimer = window.setTimeout(() => {
      setLiveStageMounted(false)
      setShowResultsSection(true)
    }, 600)

    const clearPulseTimer = window.setTimeout(() => {
      setJustFinished(false)
    }, 1050)

    return () => {
      window.clearTimeout(collapseOrStowTimer)
      window.clearTimeout(silentSwapTimer)
      window.clearTimeout(clearPulseTimer)
    }
  }, [state.isDone, state.activeRoundNum])

  const cardRef = useRef<HTMLDivElement | null>(null)
  const userScrolledAwayRef = useRef<boolean>(false)

  // 3. 实时跟踪视口底部（多轮展开与结果亮相期间保持平滑跟底）
  useEffect(() => {
    if (isInitialReplay.current) return
    const el = cardRef.current
    if (!el) return

    const container = el.closest<HTMLElement>('.messages-container, .collab-messages-container') || el.parentElement
    if (!container) return

    const handleWheel = (e: WheelEvent) => {
      if (e.deltaY < -5) {
        userScrolledAwayRef.current = true
      }
    }

    const handleScroll = () => {
      const dist = container.scrollHeight - container.clientHeight - container.scrollTop
      if (dist <= 60) {
        userScrolledAwayRef.current = false
      }
    }

    container.addEventListener('wheel', handleWheel, { passive: true })
    container.addEventListener('scroll', handleScroll, { passive: true })

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (userScrolledAwayRef.current) return
        const dist = container.scrollHeight - container.clientHeight - container.scrollTop
        if (dist < 400) {
          container.scrollTop = container.scrollHeight
        }
      })
      ro.observe(el)
    }

    return () => {
      ro?.disconnect()
      container.removeEventListener('wheel', handleWheel)
      container.removeEventListener('scroll', handleScroll)
    }
  }, [])

  useEffect(() => {
    if (isInitialReplay.current || (!liveStageExpanded && !showResultsSection)) return
    const el = cardRef.current
    if (!el) return
    const container = el.closest<HTMLElement>('.messages-container, .collab-messages-container') || el.parentElement
    if (!container || userScrolledAwayRef.current) return
    requestAnimationFrame(() => {
      container.scrollTop = container.scrollHeight
    })
  }, [displayedRound, liveStageExpanded, showResultsSection, state.rounds])

  const handleHeaderClick = () => {
    userManuallyToggledRef.current = true
    setIsCardExpanded((prev) => {
      const next = !prev
      if (next && state.isDone && !showResultsSection) {
        setLiveStageMounted(false)
        setShowResultsSection(true)
      }
      return next
    })
    if (onToggle) {
      onToggle()
    }
  }

  const handleToggleTraceRound = (roundNum: number) => {
    setSelectedTraceRound((prev) => {
      if (prev === roundNum) {
        return null
      }
      setRenderedTraceRound(roundNum)
      return roundNum
    })
  }

  const roundTraceItems = useMemo(() => {
    return state.rounds.map((round) => {
      const stepDurSum = round.steps.reduce((acc, s) => {
        const d = typeof s.duration === 'number' && Number.isFinite(s.duration) ? s.duration : 0
        return acc + d
      }, 0)
      const effectiveDur = stepDurSum > 0
        ? stepDurSum
        : (typeof round.thought_duration === 'number' && round.thought_duration > 0 ? round.thought_duration : 0)
      const durationLabel = effectiveDur > 0
        ? `${effectiveDur >= 1 ? effectiveDur.toFixed(1) : effectiveDur.toFixed(2)}s`
        : ''
      return { round, durationLabel }
    })
  }, [state.rounds])

  const totalTraceSteps = useMemo(
    () => state.rounds.reduce((acc, r) => acc + r.steps.length, 0),
    [state.rounds],
  )

  const activeTraceRound = useMemo(() => {
    const targetNum = selectedTraceRound ?? renderedTraceRound
    if (targetNum === null) return null
    return state.rounds.find((r) => r.round === targetNum) ?? null
  }, [selectedTraceRound, renderedTraceRound, state.rounds])

  const copyToClipboard = (text: string) => {
    try {
      void navigator.clipboard?.writeText(text)
    } catch { /* ignore */ }
    setCopiedPath(text)
    window.setTimeout(() => setCopiedPath(null), 1600)
  }

  const activeStageRound = useMemo(() => {
    if (!liveStageMounted || state.rounds.length === 0) return null
    const targetNum = displayedRound ?? state.activeRoundNum
    return state.rounds.find((r) => r.round === targetNum) || state.rounds[state.rounds.length - 1]
  }, [liveStageMounted, state.rounds, displayedRound, state.activeRoundNum])

  const doneSummaryMeta = useMemo(() => {
    if (!state.isDone) return ''
    if (state.results.length > 0) {
      return state.totalDuration
        ? t('chatx.fastContext.filesWithDur', { count: state.results.length, duration: state.totalDuration })
        : t('chatx.fastContext.filesOnly', { count: state.results.length })
    }
    return state.totalDuration
      ? t('chatx.fastContext.missWithDur', { duration: state.totalDuration })
      : t('chatx.fastContext.missOnly')
  }, [state.isDone, state.results.length, state.totalDuration, t])

  return (
    <div
      ref={cardRef}
      className={`fast-context-card${!state.isDone ? ' is-searching' : ''}${isCardExpanded ? ' is-expanded' : ''}${justFinished ? ' is-just-finished' : ''}`}
    >
      {/* ── 1. Header 栏（与全站新版单壳工具卡 100% 同源设计语言）── */}
      <button
        type="button"
        onClick={handleHeaderClick}
        className="fc-header"
        aria-expanded={isCardExpanded}
        title={t('chatx.fastContext.headerTitle')}
      >
        <div className="fc-header-left">
          <span className={`fc-icon-chip${!state.isDone ? ' is-searching' : ''}`}>
            <FastContextEmblem searching={!state.isDone} />
          </span>
          <span className="fc-brand-title">Fast Context</span>
          <span className="fc-header-sep" aria-hidden="true" />
          <span className="fc-query-badge" title={state.query}>
            {state.query || t('chatx.fastContext.searchingCodebase')}
          </span>
        </div>

        <div className="fc-header-right">
          {!state.isDone ? (
            <span className="fc-live-pill">
              <span className="fc-live-dot" aria-hidden="true" />
              <span>{t('chatx.fastContext.roundSearching', { round: displayedRound ?? state.activeRoundNum })}</span>
            </span>
          ) : doneSummaryMeta ? (
            <span className="fc-meta-text">{doneSummaryMeta}</span>
          ) : null}

          <span className="fc-chevron" aria-hidden="true">
            <ChevronRight
              size={13.5}
              strokeWidth={1.9}
              className={`chain-tool-chevron${isCardExpanded ? ' is-open' : ''}`}
            />
          </span>
        </div>
      </button>

      {/* ── 2. 平滑折叠抽屉（CSS Grid 硬件加速平滑收缩展开）── */}
      <div className={`fc-collapse-wrapper ${isCardExpanded ? 'is-expanded' : ''}`}>
        <div className="fc-collapse-inner">
          <div className="fc-body">
            {/* ── 2A. 实时单舞台多轮推演与步进瀑布（逐轮展开 → 向上卷起清空 → 下一轮展开）── */}
            {liveStageMounted && (
              <div className={`fc-live-stage-wrapper${liveStageExpanded ? ' is-open' : ''}`}>
                <div className="fc-live-stage-inner">
                  {activeStageRound && (
                    <div key={activeStageRound.round} className="fc-live-stage">
                      {cleanThoughtText(activeStageRound.thought) && (
                        <div className="fc-thought-text">
                          {cleanThoughtText(activeStageRound.thought)}
                        </div>
                      )}

                      {activeStageRound.steps.length > 0 && (
                        <div className="fc-steps-list">
                          {activeStageRound.steps.map((step, sIdx) => {
                            const isStepRunning = step.status === 'running'
                            return (
                              <div
                                key={`${activeStageRound.round}-${sIdx}-${step.command}`}
                                className={`fc-step-row${isStepRunning ? ' is-running' : ' is-done'}`}
                                style={{ animationDelay: `${Math.min(sIdx * 38, 220)}ms` }}
                              >
                                {isStepRunning ? (
                                  <span className="fc-step-spinner" aria-hidden="true" />
                                ) : (
                                  <StepDoneCheckIcon />
                                )}

                                <span className="fc-step-action">{step.action}</span>
                                <span className="fc-step-command" title={step.command}>
                                  {step.command}
                                </span>

                                {step.duration !== undefined && !isStepRunning && (
                                  <span className="fc-step-duration">{step.duration}s</span>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {!activeStageRound && !state.isDone && (
                    <div className="fc-live-placeholder">
                      <span className="fc-step-spinner" aria-hidden="true" />
                      <span>{t('chatx.fastContext.locatingContext')}</span>
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* ── 2B. 终态纯粹命中文件列表（无冗余 Round 过程堆砌）── */}
            {showResultsSection && state.results.length > 0 && (
              <div className="fc-results-section">
                <div className="fc-results-list">
                  {state.results.map((res, idx) => {
                    const ranges = Array.isArray(res.ranges) ? res.ranges : []
                    const rangeTooltip = ranges.map(([s, e]) => `L${s}-${e}`).join(', ')
                    const copyTarget = res.full_path || res.path
                    const { dir, file } = splitDisplayPath(res.path)
                    const parsed = parseResultReason(res.reason)

                    let finalHits = res.hits !== undefined ? res.hits : parsed.hits
                    if (finalHits === undefined || finalHits <= 0) {
                      if (ranges.length > 0) {
                        const span = ranges.reduce((acc, [s, e]) => acc + Math.max(1, e - s), 0)
                        finalHits = Math.max(1, Math.min(16, Math.round(span / 8)))
                      } else {
                        finalHits = 1
                      }
                    }

                    const rawWord = parsed.keyword || res.matched_symbol
                    const fallbackQueryWord = state.query
                      ? (state.query.match(/[a-zA-Z_][a-zA-Z0-9_\-.]{2,}/)?.[0] || state.query.trim().split(/\s+/)[0])
                      : 'symbol'
                    const symbolToken = rawWord || fallbackQueryWord

                    let hoverClue = `Directly matched symbol '${symbolToken}' (${finalHits} ${finalHits === 1 ? 'hit' : 'hits'})`
                    if (parsed.cleanDetail) {
                      hoverClue += t('chatx.fastContext.detailAnalysis', { detail: parsed.cleanDetail })
                    }

                    return (
                      <div
                        key={idx}
                        className="fc-result-item"
                        style={{ animationDelay: isInitialReplay.current ? '0ms' : `${Math.min(idx * 36, 220)}ms` }}
                        onClick={() => copyToClipboard(copyTarget)}
                        title={t('chatx.fastContext.resultHoverTitle', {
                          path: copyTarget,
                          range: rangeTooltip ? ` (${rangeTooltip})` : '',
                          clue: hoverClue,
                        })}
                      >
                        <div className="fc-result-left">
                          {renderFileBadge(res.path)}
                          <span className="fc-result-path" title={res.path}>
                            {dir && <span className="fc-result-dir">{dir}</span>}
                            <span className="fc-result-file">{file}</span>
                          </span>
                          {ranges.length > 0 && (
                            <span className="fc-result-ranges">
                              {ranges.slice(0, 3).map(([s, e], rIdx) => (
                                <span key={rIdx} className="fc-range-pill">
                                  L{s}–{e}
                                </span>
                              ))}
                              {ranges.length > 3 && (
                                <span className="fc-range-pill">+{ranges.length - 3}</span>
                              )}
                            </span>
                          )}
                        </div>

                        <div className="fc-result-right">
                          <span
                            className="fc-hits-text"
                            title={res.reason ? `${res.reason}\n(${finalHits} search hits)` : `${finalHits} search hits`}
                          >
                            {finalHits} {finalHits === 1 ? 'hit' : 'hits'}
                          </span>

                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              copyToClipboard(copyTarget)
                            }}
                            className={`fc-copy-btn${copiedPath === copyTarget ? ' is-copied' : ''}`}
                            title={copiedPath === copyTarget ? t('chatx.fastContext.copiedPath') : t('chatx.fastContext.copyFullPath')}
                            aria-label={t('chatx.fastContext.copyFullPath')}
                          >
                            {copiedPath === copyTarget ? (
                              <Check size={12} />
                            ) : (
                              <Copy size={12} />
                            )}
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* 未命中时的克制空态 */}
            {showResultsSection && state.results.length === 0 && (
              <div className="fc-empty-state">
                <div className="fc-empty-header">{t('chatx.fastContext.emptyTitle')}</div>
                <div className="fc-empty-desc">
                  {t('chatx.fastContext.emptyDesc')}
                </div>
              </div>
            )}

            {/* ── 2C. 底部 30px 极轻按需检索轨迹脚标（默认仅作页脚，点 R1/R2/R3 才抽开明细）── */}
            {showResultsSection && state.rounds.length > 0 && (
              <div className="fc-trace-section">
                <div className="fc-trace-foot">
                  <span className="fc-trace-summary">
                    <Check size={11.5} strokeWidth={2.3} className="fc-trace-check-icon" aria-hidden="true" />
                    <span>
                      {t('chatx.fastContext.traceSummary', {
                        rounds: state.rounds.length,
                        stepsPart: totalTraceSteps > 0
                          ? t('chatx.fastContext.traceStepsSuffix', { steps: totalTraceSteps })
                          : '',
                      })}
                    </span>
                  </span>

                  <div className="fc-round-tabs" role="tablist" aria-label={t('chatx.fastContext.roundTabsAria')}>
                    {roundTraceItems.map(({ round, durationLabel }) => {
                      const isActive = selectedTraceRound === round.round
                      return (
                        <button
                          key={round.round}
                          type="button"
                          role="tab"
                          aria-selected={isActive}
                          className={`fc-round-tab${isActive ? ' is-active' : ''}`}
                          onClick={() => handleToggleTraceRound(round.round)}
                          title={t('chatx.fastContext.roundTabTitle', { round: round.round })}
                        >
                          <span>R{round.round}</span>
                          {durationLabel && (
                            <span className="fc-round-tab-dur">· {durationLabel}</span>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>

                <div className={`fc-trace-drawer-wrap${selectedTraceRound !== null ? ' is-open' : ''}`}>
                  <div className="fc-trace-drawer-inner">
                    {activeTraceRound && (
                      <div className="fc-trace-drawer">
                        {cleanThoughtText(activeTraceRound.thought) && (
                          <div className="fc-thought-text">
                            {cleanThoughtText(activeTraceRound.thought)}
                          </div>
                        )}
                        {activeTraceRound.steps.length > 0 && (
                          <div className="fc-steps-list">
                            {activeTraceRound.steps.map((step, sIdx) => (
                              <div
                                key={`trace-${activeTraceRound.round}-${sIdx}-${step.command}`}
                                className="fc-step-row is-done fc-trace-step-row"
                              >
                                <StepDoneCheckIcon />
                                <span className="fc-step-action">{step.action}</span>
                                <span className="fc-step-command" title={step.command}>
                                  {step.command}
                                </span>
                                {step.duration !== undefined && (
                                  <span className="fc-step-duration">{step.duration}s</span>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

