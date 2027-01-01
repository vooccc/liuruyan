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
import { t, type Locale } from '../i18n'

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

function parseTodoSummary(
  args?: Record<string, unknown>,
  rawPreview?: string,
  locale?: Locale,
): string {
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
    if (activeTitle) {
      return t('collab.presenter.todoActive', { title: activeTitle, done, total: list.length }, locale)
    }
    return t('collab.presenter.todoDone', { done, total: list.length }, locale)
  }
  // Fallback when backend truncated the JSON preview string
  if (rawPreview) {
    const titleMatch = rawPreview.match(/"(?:title|content)"\s*:\s*"([^"]{2,36})/)
    if (titleMatch && titleMatch[1]) return clip(titleMatch[1], 32)
  }
  return t('collab.presenter.todoFallback', undefined, locale)
}

function classifySingleTool(item: RawPairedTool, locale?: Locale): PresentedToolStep {
  const name = item.name || 'tool'
  const args = item.args || {}
  const listSep = t('collab.ui.listSep', undefined, locale)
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
        verb: t('collab.presenter.readArtifact', undefined, locale),
        summary: artName ? '' : t('collab.presenter.readSharedArtifact', undefined, locale),
        artifactChips: artName ? [artName] : [],
        muted: false,
        highlight: false,
      }
    }
    if (action === 'write_artifact') {
      return {
        ...base,
        category: 'artifact_write',
        verb: t('collab.presenter.writeArtifact', undefined, locale),
        summary: artName ? '' : t('collab.presenter.writeSharedArtifact', undefined, locale),
        artifactChips: artName ? [artName] : [],
        muted: false,
        highlight: true,
      }
    }
    if (action === 'create_task') {
      return {
        ...base,
        category: 'task',
        verb: t('collab.presenter.createTask', undefined, locale),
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
        verb: t('collab.presenter.claimTask', undefined, locale),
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
        verb: t('collab.presenter.completeTask', undefined, locale),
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
        verb: t('collab.presenter.reopenTask', undefined, locale),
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
        verb: t('collab.presenter.syncBoard', undefined, locale),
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
      verb: t('collab.presenter.noteImpression', undefined, locale),
      summary: peer ? `→ ${clip(peer, 28)}` : t('collab.presenter.updateImpressionBook', undefined, locale),
      artifactChips: [],
      muted: true,
      highlight: false,
    }
  }

  if (name === 'collab_send') {
    const toRaw = args.to
    const toTxt = Array.isArray(toRaw) ? toRaw.join(listSep) : asStr(toRaw)
    const target = toTxt || item.argsPreview.replace(/^to=/, '').replace(/^→\s*/, '')
    const refs = Array.isArray(args.artifact_refs)
      ? args.artifact_refs.map((x) => asStr(x)).filter(Boolean)
      : []
    return {
      ...base,
      category: 'comms',
      verb: t('collab.presenter.sendHandoff', undefined, locale),
      summary: target ? `→ ${clip(target, 32)}` : t('collab.presenter.syncPeers', undefined, locale),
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
      verb: t('collab.presenter.wait', undefined, locale),
      summary: clip(reason || t('collab.presenter.waitUpstream', undefined, locale), 48),
      artifactChips: [],
      muted: true,
      highlight: false,
    }
  }

  if (name === 'collab_ask_user') {
    return {
      ...base,
      category: 'deliver',
      verb: t('collab.presenter.askDecision', undefined, locale),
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
      verb: t('collab.presenter.deliver', undefined, locale),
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
      verb: t('collab.presenter.plan', undefined, locale),
      summary: parseTodoSummary(args, item.argsPreview, locale),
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
      verb: name === 'web_search'
        ? t('collab.presenter.webSearch', undefined, locale)
        : t('collab.presenter.readWeb', undefined, locale),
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
      verb: t('collab.presenter.searchCode', undefined, locale),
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
      verb: name === 'list_directory'
        ? t('collab.presenter.listDir', undefined, locale)
        : t('collab.presenter.readFile', undefined, locale),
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
      verb: t('collab.presenter.editFile', undefined, locale),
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
      verb: t('collab.presenter.runCommand', undefined, locale),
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
export function presentToolSteps(rawTools: RawPairedTool[], locale?: Locale): PresentedToolStep[] {
  const steps: PresentedToolStep[] = []
  const listSep = t('collab.ui.listSep', undefined, locale)

  for (const raw of rawTools) {
    const next = classifySingleTool(raw, locale)
    const prev = steps[steps.length - 1]

    // Merge consecutive artifact reads into one crisp multi-chip step
    if (prev && prev.category === 'artifact_read' && next.category === 'artifact_read') {
      prev.count += 1
      prev.verb = t('collab.presenter.readArtifactsMerged', { count: prev.count }, locale)
      prev.artifactChips = Array.from(new Set([...prev.artifactChips, ...next.artifactChips]))
      prev.status = mergeStatus(prev.status, next.status)
      prev.durationMs = (prev.durationMs || 0) + (next.durationMs || 0)
      prev.items.push(raw)
      continue
    }

    // Merge consecutive quiet planning calls (`todo_write`, `collab_board list`)
    if (prev && prev.category === 'plan' && next.category === 'plan') {
      prev.count += 1
      prev.verb = t('collab.presenter.planMerged', undefined, locale)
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
        .map((it) => classifySingleTool(it, locale).summary)
        .concat(next.summary)
        .filter(Boolean)
      const uniqueSamples = Array.from(new Set(samples))
      prev.summary =
        uniqueSamples.length > 2
          ? t('collab.presenter.mergedSamplesMore', {
              first: uniqueSamples[0],
              second: uniqueSamples[1],
              count: prev.count,
            }, locale)
          : uniqueSamples.join(listSep)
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
export function summarizeWakeProcess(rawTools: RawPairedTool[], locale?: Locale): WakeProcessSummary {
  const classified = rawTools.map((raw) => classifySingleTool(raw, locale))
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
  if (counts.readArt) phrases.push(t('collab.presenter.phraseReadArt', { count: counts.readArt }, locale))
  if (counts.codeRead) phrases.push(t('collab.presenter.phraseCodeRead', { count: counts.codeRead }, locale))
  if (counts.search) phrases.push(t('collab.presenter.phraseSearch', { count: counts.search }, locale))
  if (counts.cmd) phrases.push(t('collab.presenter.phraseCmd', { count: counts.cmd }, locale))
  if (counts.codeEdit) phrases.push(t('collab.presenter.phraseEdit', { count: counts.codeEdit }, locale))
  if (counts.write) phrases.push(t('collab.presenter.phraseWrite', { count: counts.write }, locale))
  if (counts.task) phrases.push(t('collab.presenter.phraseTask', { count: counts.task }, locale))
  if (counts.comms && phrases.length < 3) {
    phrases.push(t('collab.presenter.phraseComms', { count: counts.comms }, locale))
  }

  const summaryText =
    phrases.length > 0
      ? t('collab.presenter.summaryWithPhrases', {
          total: rawTools.length,
          details: phrases.slice(0, 4).join(' · '),
        }, locale)
      : t('collab.presenter.summaryFallback', { total: rawTools.length }, locale)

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
