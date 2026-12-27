/**
 * collabToolPresenter — Turns raw tool trace items into calm, human-readable,
 * grouped execution steps matching 柳如烟's native single-chat craftsmanship.
 *
 * Key principles:
 * - Reuses `getToolDisplaySummary` from single-chat (`./toolDisplayLabel`).
 * - Never dumps raw JSON arrays (e.g. `todo_write`) into row headers.
 * - Merges consecutive noisy/repetitive steps (`read_artifact` ×3 → 1 row with
 *   clickable artifact chips; consecutive `todo_write` → 1 quiet planning row).
 * - Hides sub-300ms local timing noise; surfaces only meaningful latency (≥0.3s).
 * - Produces a crisp 1-line wake summary so completed wakes default to collapsed
 *   process pills, putting the actual prose & deliverables front and center.
 */

import { getToolDisplaySummary } from './toolDisplayLabel'

export interface RawPairedTool {
  id: string
  name: string
  argsPreview: string
  args?: Record<string, unknown>
  status: 'running' | 'done' | 'error'
  resultPreview?: string
  durationMs?: number | null
  ts: number
}

export type ToolSemanticCategory =
  | 'artifact_write'
  | 'artifact_read'
  | 'task'
  | 'comms'
  | 'deliver'
  | 'search'
  | 'code_read'
  | 'code_edit'
  | 'command'
  | 'plan'
  | 'other'

export interface PresentedToolStep {
  id: string
  category: ToolSemanticCategory
  verb: string
  summary: string
  /** Optional artifact filenames directly clickable to open in the Artifact Reader */
  artifactChips: string[]
  status: 'running' | 'done' | 'error'
  /** Total duration in ms (only displayed when >= 300ms) */
  durationMs?: number | null
  /** Number of raw tool calls merged into this step */
  count: number
  /** Quiet low-priority housekeeping step (e.g. `todo_write`, `collab_board list`) */
  muted: boolean
  /** Highlighted milestone step (e.g. wrote artifact, finished delivery) */
  highlight: boolean
  /** Raw items backing this step for structured inspection when expanded */
  items: RawPairedTool[]
}

export interface WakeProcessSummary {
  totalCalls: number
  summaryText: string
  writtenArtifacts: string[]
  hasError: boolean
}

function asStr(v: unknown): string {
  if (v == null) return ''
  return typeof v === 'string' ? v.trim() : String(v).trim()
}

function clip(s: string, max = 64): string {
  const clean = s.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max)}…` : clean
}

function parseTodoSummary(args?: Record<string, unknown>, rawPreview?: string): string {
  const rawTodos = args?.todos
  let list: Array<Record<string, unknown>> | null = null
  if (Array.isArray(rawTodos)) {
    list = rawTodos.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  } else if (typeof rawTodos === 'string' && rawTodos.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(rawTodos)
      if (Array.isArray(parsed)) {
        list = parsed.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
      }
    } catch {
      /* ignore truncated JSON string */
    }
  }
  if (list && list.length > 0) {
    const done = list.filter((x) => x.status === 'completed' || x.status === 'done').length
    const active = list.find((x) => x.status === 'in_progress')
    const activeTitle = active ? clip(asStr(active.title || active.content), 28) : ''
    if (activeTitle) return `${activeTitle}（${done}/${list.length}）`
    return `${done}/${list.length} 项已完成`
  }
  // Fallback when backend truncated the JSON preview string
  if (rawPreview) {
    const titleMatch = rawPreview.match(/"(?:title|content)"\s*:\s*"([^"]{2,36})/)
    if (titleMatch && titleMatch[1]) return clip(titleMatch[1], 32)
  }
  return '更新任务进度'
}

function classifySingleTool(item: RawPairedTool): PresentedToolStep {
  const name = item.name || 'tool'
  const args = item.args || {}
  const base: Omit<PresentedToolStep, 'category' | 'verb' | 'summary' | 'artifactChips' | 'muted' | 'highlight'> = {
    id: item.id,
    status: item.status,
    durationMs: item.durationMs,
    count: 1,
    items: [item],
  }

  // 1) Collaboration atomic primitives
  if (name === 'collab_board') {
    const action = asStr(args.action) || item.argsPreview.split('·')[0]?.trim() || ''
    const artName =
      asStr(args.artifact_name) ||
      (item.argsPreview.includes('·') ? item.argsPreview.split('·').slice(1).join('·').trim() : '')
    const taskId = asStr(args.task_id)
    const title = asStr(args.title)

    if (action === 'read_artifact') {
      return {
        ...base,
        category: 'artifact_read',
        verb: '读取制品',
        summary: artName ? '' : '读取共享制品',
        artifactChips: artName ? [artName] : [],
        muted: false,
        highlight: false,
      }
    }
    if (action === 'write_artifact') {
      return {
        ...base,
        category: 'artifact_write',
        verb: '产出制品',
        summary: artName ? '' : '写入共享制品',
        artifactChips: artName ? [artName] : [],
        muted: false,
        highlight: true,
      }
    }
    if (action === 'create_task') {
      return {
        ...base,
        category: 'task',
        verb: '新建任务',
        summary: clip(title || artName || item.argsPreview, 52),
        artifactChips: [],
        muted: false,
        highlight: false,
      }
    }
    if (action === 'claim_task') {
      return {
        ...base,
        category: 'task',
        verb: '认领任务',
        summary: clip([taskId, title].filter(Boolean).join(' ') || artName, 52),
        artifactChips: [],
        muted: false,
        highlight: false,
      }
    }
    if (action === 'complete_task') {
      return {
        ...base,
        category: 'task',
        verb: '完成任务',
        summary: clip([taskId, title].filter(Boolean).join(' ') || artName, 52),
        artifactChips: [],
        muted: false,
        highlight: true,
      }
    }
    if (action === 'reopen_task') {
      return {
        ...base,
        category: 'task',
        verb: '退回修订',
        summary: clip(taskId || artName, 52),
        artifactChips: [],
        muted: false,
        highlight: false,
      }
    }
    if (action === 'list') {
      return {
        ...base,
        category: 'plan',
        verb: '同步协作板状态',
        summary: '',
        artifactChips: [],
        muted: true,
        highlight: false,
      }
    }
  }

  if (name === 'note_peer_impression') {
    const peer = asStr(args.peer_id) || item.argsPreview
    return {
      ...base,
      category: 'comms',
      verb: '记下伙伴印象',
      summary: peer ? `→ ${clip(peer, 28)}` : '更新私人印象本',
      artifactChips: [],
      muted: true,
      highlight: false,
    }
  }

  if (name === 'collab_send') {
    const toRaw = args.to
    const toTxt = Array.isArray(toRaw) ? toRaw.join('、') : asStr(toRaw)
    const target = toTxt || item.argsPreview.replace(/^to=/, '').replace(/^→\s*/, '')
    const refs = Array.isArray(args.artifact_refs)
      ? args.artifact_refs.map((x) => asStr(x)).filter(Boolean)
      : []
    return {
      ...base,
      category: 'comms',
      verb: '发送交接',
      summary: target ? `→ ${clip(target, 32)}` : '同步同伴',
      artifactChips: refs,
      muted: false,
      highlight: refs.length > 0,
    }
  }

  if (name === 'collab_wait') {
    const reason = asStr(args.reason) || item.argsPreview
    return {
      ...base,
      category: 'comms',
      verb: '挂起等待',
      summary: clip(reason || '等待上游交接', 48),
      artifactChips: [],
      muted: true,
      highlight: false,
    }
  }

  if (name === 'collab_ask_user') {
    return {
      ...base,
      category: 'deliver',
      verb: '请示拍板',
      summary: clip(asStr(args.question) || item.argsPreview, 52),
      artifactChips: [],
      muted: false,
      highlight: true,
    }
  }

  if (name === 'collab_finish') {
    const rawSum = asStr(args.summary) || item.argsPreview.replace(/^summary=/, '')
    return {
      ...base,
      category: 'deliver',
      verb: '交付收口',
      summary: clip(rawSum, 56),
      artifactChips: [],
      muted: false,
      highlight: true,
    }
  }

  // 2) Planning / internal checklist tools (never show raw JSON!)
  if (name === 'todo_write' || name === 'update_plan' || name === 'write_todos') {
    return {
      ...base,
      category: 'plan',
      verb: '梳理计划',
      summary: parseTodoSummary(args, item.argsPreview),
      artifactChips: [],
      muted: true,
      highlight: false,
    }
  }

  // 3) Native single-chat tools — reuse 柳如烟's native `getToolDisplaySummary`!
  const nativeSummary = getToolDisplaySummary(name, args) || clip(item.argsPreview.replace(/^[a-z_]+=/, ''), 64)

  if (name === 'web_search' || name === 'web_fetch' || name === 'fetch_url') {
    return {
      ...base,
      category: 'search',
      verb: name === 'web_search' ? '联网检索' : '读取网页',
      summary: clip(nativeSummary, 60),
      artifactChips: [],
      muted: false,
      highlight: false,
    }
  }

  if (name === 'grep' || name === 'glob_search' || name === 'fast_context_search' || name === 'find_files') {
    return {
      ...base,
      category: 'search',
      verb: '检索代码',
      summary: clip(nativeSummary, 60),
      artifactChips: [],
      muted: false,
      highlight: false,
    }
  }

  if (name === 'read_file' || name === 'outline_file' || name === 'list_directory') {
    return {
      ...base,
      category: 'code_read',
      verb: name === 'list_directory' ? '浏览目录' : '阅读文件',
      summary: clip(nativeSummary, 60),
      artifactChips: [],
      muted: false,
      highlight: false,
    }
  }

  if (name === 'write_file' || name === 'edit' || name === 'multi_edit') {
    return {
      ...base,
      category: 'code_edit',
      verb: '编辑文件',
      summary: clip(nativeSummary, 60),
      artifactChips: [],
      muted: false,
      highlight: false,
    }
  }

  if (name === 'execute_command' || name === 'run_command' || name === 'bash' || name === 'shell') {
    return {
      ...base,
      category: 'command',
      verb: '执行命令',
      summary: clip(asStr(args.command || args.cmd) || nativeSummary, 58),
      artifactChips: [],
      muted: false,
      highlight: false,
    }
  }

  return {
    ...base,
    category: 'other',
    verb: name,
    summary: clip(nativeSummary, 56),
    artifactChips: [],
    muted: false,
    highlight: false,
  }
}

function mergeStatus(a: 'running' | 'done' | 'error', b: 'running' | 'done' | 'error') {
  if (a === 'running' || b === 'running') return 'running'
  if (a === 'error' || b === 'error') return 'error'
  return 'done'
}

/**
 * Transform raw tool list into clean, grouped visual steps:
 * - Consecutive `artifact_read` → merged into 1 row with all clickable chips
 * - Consecutive `plan` (`todo_write` / `collab_board list`) → merged into 1 quiet step
 * - Consecutive identical `code_read` / `search` (≥2) → merged cleanly when same verb
 */
export function presentToolSteps(rawTools: RawPairedTool[]): PresentedToolStep[] {
  const steps: PresentedToolStep[] = []

  for (const raw of rawTools) {
    const next = classifySingleTool(raw)
    const prev = steps[steps.length - 1]

    // Merge consecutive artifact reads into one crisp multi-chip step
    if (prev && prev.category === 'artifact_read' && next.category === 'artifact_read') {
      prev.count += 1
      prev.verb = `读取 ${prev.count} 份制品`
      prev.artifactChips = Array.from(new Set([...prev.artifactChips, ...next.artifactChips]))
      prev.status = mergeStatus(prev.status, next.status)
      prev.durationMs = (prev.durationMs || 0) + (next.durationMs || 0)
      prev.items.push(raw)
      continue
    }

    // Merge consecutive quiet planning calls (`todo_write`, `collab_board list`)
    if (prev && prev.category === 'plan' && next.category === 'plan') {
      prev.count += 1
      prev.verb = '梳理执行计划'
      if (next.summary) prev.summary = next.summary
      prev.status = mergeStatus(prev.status, next.status)
      prev.durationMs = (prev.durationMs || 0) + (next.durationMs || 0)
      prev.items.push(raw)
      continue
    }

    // Merge consecutive file reads or searches of the same verb to prevent 50-row walls!
    if (
      prev &&
      (prev.category === 'code_read' || prev.category === 'search') &&
      prev.category === next.category &&
      prev.verb === next.verb &&
      prev.status !== 'running' &&
      next.status !== 'running'
    ) {
      prev.count += 1
      const samples = prev.items
        .map((it) => classifySingleTool(it).summary)
        .concat(next.summary)
        .filter(Boolean)
      const uniqueSamples = Array.from(new Set(samples))
      prev.summary =
        uniqueSamples.length > 2
          ? `${uniqueSamples[0]}、${uniqueSamples[1]} 等 ${prev.count} 项`
          : uniqueSamples.join('、')
      prev.status = mergeStatus(prev.status, next.status)
      prev.durationMs = (prev.durationMs || 0) + (next.durationMs || 0)
      prev.items.push(raw)
      continue
    }

    steps.push(next)
  }

  return steps
}

/** Build a calm, executive 1-line summary for a completed wake's collapsed process pill. */
export function summarizeWakeProcess(rawTools: RawPairedTool[]): WakeProcessSummary {
  const classified = rawTools.map(classifySingleTool)
  const counts: Record<string, number> = {}
  const writtenSet = new Set<string>()
  let hasError = false

  for (const s of classified) {
    if (s.status === 'error') hasError = true
    if (s.category === 'artifact_write') {
      counts.write = (counts.write || 0) + 1
      for (const chip of s.artifactChips) writtenSet.add(chip)
    } else if (s.category === 'artifact_read') {
      counts.readArt = (counts.readArt || 0) + 1
    } else if (s.category === 'search') {
      counts.search = (counts.search || 0) + 1
    } else if (s.category === 'code_read') {
      counts.codeRead = (counts.codeRead || 0) + 1
    } else if (s.category === 'code_edit') {
      counts.codeEdit = (counts.codeEdit || 0) + 1
    } else if (s.category === 'command') {
      counts.cmd = (counts.cmd || 0) + 1
    } else if (s.category === 'task') {
      counts.task = (counts.task || 0) + 1
    } else if (s.category === 'comms') {
      counts.comms = (counts.comms || 0) + 1
    }
  }

  const phrases: string[] = []
  if (counts.readArt) phrases.push(`读取 ${counts.readArt} 份制品`)
  if (counts.codeRead) phrases.push(`阅读 ${counts.codeRead} 处文件`)
  if (counts.search) phrases.push(`检索 ${counts.search} 次`)
  if (counts.cmd) phrases.push(`执行命令 ${counts.cmd} 次`)
  if (counts.codeEdit) phrases.push(`编辑 ${counts.codeEdit} 处`)
  if (counts.write) phrases.push(`产出 ${counts.write} 份制品`)
  if (counts.task) phrases.push(`更新 ${counts.task} 项任务`)
  if (counts.comms && phrases.length < 3) phrases.push(`协作交接 ${counts.comms} 次`)

  const summaryText =
    phrases.length > 0
      ? `执行 ${rawTools.length} 步 · ${phrases.slice(0, 4).join(' · ')}`
      : `执行 ${rawTools.length} 次工具调用`

  return {
    totalCalls: rawTools.length,
    summaryText,
    writtenArtifacts: Array.from(writtenSet),
    hasError,
  }
}

/** Format raw JSON/string args into clean human-readable key/value entries (no ugly raw quotes). */
export function formatStructuredArgs(
  args?: Record<string, unknown>,
): Array<{ key: string; value: string }> {
  if (!args || typeof args !== 'object') return []
  const out: Array<{ key: string; value: string }> = []
  for (const [k, v] of Object.entries(args)) {
    if (v === null || v === undefined || v === '') continue
    if (Array.isArray(v) && v.length === 0) continue
    if (typeof v === 'string') {
      out.push({ key: k, value: v })
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out.push({ key: k, value: String(v) })
    } else {
      try {
        out.push({ key: k, value: JSON.stringify(v, null, 2) })
      } catch {
        out.push({ key: k, value: String(v) })
      }
    }
  }
  return out
}

export function formatMeaningfulDuration(ms?: number | null): string {
  // Suppress noisy sub-300ms local memory ops (16ms, 47ms, 63ms)
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 300) return ''
  const sec = ms / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return `${m}m${s}s`
}
