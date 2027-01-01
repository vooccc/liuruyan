import type { ContentSegment } from '../api/chat'
import { t, type Locale } from '../i18n'

export type ToolConcurrencyClass = 'read' | 'write' | 'exclusive'
export type ToolStageMode = 'parallel' | 'sequential'
export type ToolExecStatus = 'queued' | 'calling' | 'done' | 'error'

export interface ExecutionStage {
  stageIndex: number
  mode: ToolStageMode
  concurrencyClass: ToolConcurrencyClass
  /** 组内下标（0-based，对应 members[] 下标） */
  indices: number[]
  /** 是否全部是纯计划/待办类内务工具（避免 UI 标出吓人的“串行写入”） */
  isHousekeepingOnly: boolean
}

const HOUSEKEEPING_TOOLS = new Set([
  'todo_write',
  'task_create',
  'task_update',
  'task_list',
  'task_get',
])

export function resolveSegmentToolName(seg?: ContentSegment): string {
  return seg?.tool_name || seg?.toolCall?.name || seg?.name || ''
}

function normalizeConcurrencyClass(raw: unknown): ToolConcurrencyClass | null {
  if (raw === 'read' || raw === 'write' || raw === 'exclusive') return raw
  return null
}

function normalizeStageMode(raw: unknown): ToolStageMode | null {
  if (raw === 'parallel' || raw === 'sequential') return raw
  return null
}

/**
 * 严格依据后端下发的权威调度元数据（stage_index / stage_mode / concurrency_class）
 * 构建组内执行阶段；不再在前端硬编码任何会漂移的并发类镜像表。
 *
 * 若全部成员均缺失后端元数据（例如极早期本地缓存或纯合成测试数据），返回空数组，
 * 调用方平铺展示工具行，绝不猜测或伪造串并行标签。
 */
export function buildExecutionStagesFromMetadata(
  memberSegments: Array<ContentSegment | undefined>,
): ExecutionStage[] {
  if (memberSegments.length === 0) return []

  const hasAnyMetadata = memberSegments.some(
    (seg) =>
      typeof seg?.stage_index === 'number'
      || normalizeStageMode(seg?.stage_mode) !== null
      || normalizeConcurrencyClass(seg?.concurrency_class) !== null,
  )
  if (!hasAnyMetadata) return []

  interface Bucket {
    key: string
    stageIndex: number
    rawMode: ToolStageMode | null
    cls: ToolConcurrencyClass
    indices: number[]
  }

  const buckets: Bucket[] = []
  for (let i = 0; i < memberSegments.length; i += 1) {
    const seg = memberSegments[i]
    const rawStageIdx = typeof seg?.stage_index === 'number' && Number.isFinite(seg.stage_index)
      ? seg.stage_index
      : null
    const rawMode = normalizeStageMode(seg?.stage_mode)
    const cls: ToolConcurrencyClass = normalizeConcurrencyClass(seg?.concurrency_class)
      ?? (rawMode === 'parallel' ? 'read' : 'exclusive')

    const key = rawStageIdx !== null
      ? `idx:${rawStageIdx}`
      : `cls:${rawMode ?? 'auto'}:${cls}`

    const prev = buckets[buckets.length - 1]
    if (prev && prev.key === key) {
      prev.indices.push(i)
      if (!prev.rawMode && rawMode) prev.rawMode = rawMode
    } else {
      buckets.push({
        key,
        stageIndex: rawStageIdx ?? buckets.length,
        rawMode,
        cls,
        indices: [i],
      })
    }
  }

  return buckets.map((bucket, idx) => {
    const mode: ToolStageMode =
      bucket.indices.length >= 2 && (bucket.rawMode === 'parallel' || (!bucket.rawMode && bucket.cls === 'read'))
        ? 'parallel'
        : 'sequential'
    const isHousekeepingOnly = bucket.indices.every((memberIdx) =>
      HOUSEKEEPING_TOOLS.has(resolveSegmentToolName(memberSegments[memberIdx])),
    )
    return {
      stageIndex: idx,
      mode,
      concurrencyClass: bucket.cls,
      indices: bucket.indices,
      isHousekeepingOnly,
    }
  })
}

export function isToolResultError(
  callSeg?: ContentSegment,
  resultSeg?: ContentSegment,
): boolean {
  if (typeof resultSeg?.is_error === 'boolean') return resultSeg.is_error
  if (typeof callSeg?.is_error === 'boolean') return callSeg.is_error
  if (callSeg?.toolCall?.status === 'error') return true
  if (!resultSeg) return false

  const raw = resultSeg.result ?? resultSeg.content
  if (typeof raw !== 'string') {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>
      if (rec.success === false || rec.ok === false) return true
    }
    return false
  }
  const trimmed = raw.trimStart()
  if (!trimmed) return false
  if (trimmed.startsWith('Error:') || trimmed.startsWith('Tool execution failed:')) {
    return true
  }
  if (trimmed.startsWith('{') && trimmed.length <= 32_768) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if ((parsed as Record<string, unknown>).success === false || (parsed as Record<string, unknown>).ok === false) {
          return true
        }
      }
    } catch {
      // ignore invalid/truncated JSON
    }
  }
  return false
}

export function resolveToolDurationMs(
  callSeg?: ContentSegment,
  resultSeg?: ContentSegment,
): number | null {
  const fromResult = resultSeg?.duration_ms
  if (typeof fromResult === 'number' && Number.isFinite(fromResult) && fromResult >= 0) {
    return fromResult
  }
  const fromCall = callSeg?.duration_ms
  if (typeof fromCall === 'number' && Number.isFinite(fromCall) && fromCall >= 0) {
    return fromCall
  }
  return null
}

export function formatToolDuration(ms?: number | null): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1) return '<1ms'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) {
    if (ms < 10_000) {
      return `${(Math.round(ms / 100) / 10).toFixed(1)}s`
    }
    return `${Math.round(ms / 1000)}s`
  }
  const totalSec = Math.round(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const rem = totalSec % 60
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`
}

export function computeStageWallDurationMs(
  stage: ExecutionStage,
  members: number[],
  segments: ContentSegment[],
  matchedResultByCallIndex: Map<number, ContentSegment>,
): number | null {
  const durations: number[] = []
  for (const idxInGroup of stage.indices) {
    const segIdx = members[idxInGroup]
    const dur = resolveToolDurationMs(segments[segIdx], matchedResultByCallIndex.get(segIdx))
    if (dur !== null) durations.push(dur)
  }
  if (durations.length === 0) return null
  if (stage.mode === 'parallel') return Math.max(...durations)
  return durations.reduce((acc, v) => acc + v, 0)
}

export function computeGroupWallDurationMs(
  stages: ExecutionStage[],
  members: number[],
  segments: ContentSegment[],
  matchedResultByCallIndex: Map<number, ContentSegment>,
): number | null {
  if (stages.length > 0) {
    let total = 0
    let hasAny = false
    for (const stage of stages) {
      const stageDur = computeStageWallDurationMs(stage, members, segments, matchedResultByCallIndex)
      if (stageDur !== null) {
        total += stageDur
        hasAny = true
      }
    }
    return hasAny ? total : null
  }
  let total = 0
  let hasAny = false
  for (const segIdx of members) {
    const dur = resolveToolDurationMs(segments[segIdx], matchedResultByCallIndex.get(segIdx))
    if (dur !== null) {
      total += dur
      hasAny = true
    }
  }
  return hasAny ? total : null
}

/**
 * 从工具结果中轻量提取一个面向用户的微指标（如 "14 处" / "3 条" / "2 个工具"），
 * 保持极低开销（大文本不做全量 JSON.parse）。
 */
export function extractToolResultMetric(
  toolName: string,
  resultSeg?: ContentSegment,
  isError?: boolean,
  locale?: Locale,
): string | null {
  if (!resultSeg || isError) return null
  const raw = resultSeg.result ?? resultSeg.content
  if (raw == null) return null

  const lower = toolName.toLowerCase()

  if (lower === 'read_file' && typeof raw === 'string') {
    const m = raw.match(/"total_lines"\s*:\s*(\d+)/)
    if (m) return t('chatx.tool.metricLines', { count: m[1] }, locale)
    return null
  }

  let parsed: unknown = typeof raw === 'object' ? raw : null
  if (parsed === null && typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length <= 32_768 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        parsed = null
      }
    }
  }

  if (lower === 'tool_search') {
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      const count = typeof rec.matched_count === 'number'
        ? rec.matched_count
        : Array.isArray(rec.activated)
          ? rec.activated.length
          : null
      if (count !== null) {
        return count > 0
          ? t('chatx.tool.metricLoaded', { count }, locale)
          : t('chatx.tool.metricNoMatch', undefined, locale)
      }
    }
    return null
  }

  if (lower === 'grep') {
    if (Array.isArray(parsed)) {
      return parsed.length > 0
        ? t('chatx.tool.metricHits', { count: parsed.length }, locale)
        : t('chatx.tool.metricNoHit', undefined, locale)
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const n = typeof rec.total_matches === 'number'
        ? rec.total_matches
        : typeof rec.count === 'number'
          ? rec.count
          : Array.isArray(rec.matches)
            ? rec.matches.length
            : Array.isArray(rec.results)
              ? rec.results.length
              : null
      if (n !== null) {
        return n > 0
          ? t('chatx.tool.metricHits', { count: n }, locale)
          : t('chatx.tool.metricNoHit', undefined, locale)
      }
    }
    if (typeof raw === 'string') {
      const m = raw.match(/(\d+)\s+match(?:es)?/i)
      if (m) return t('chatx.tool.metricHits', { count: m[1] }, locale)
      if (/no matches|未找到/i.test(raw)) return t('chatx.tool.metricNoHit', undefined, locale)
    }
    return null
  }

  if (lower === 'glob_search') {
    if (Array.isArray(parsed)) {
      return parsed.length > 0
        ? t('chatx.tool.metricFiles', { count: parsed.length }, locale)
        : t('chatx.tool.metricNoMatch', undefined, locale)
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const n = typeof rec.count === 'number'
        ? rec.count
        : Array.isArray(rec.files)
          ? rec.files.length
          : Array.isArray(rec.matches)
            ? rec.matches.length
            : null
      if (n !== null) {
        return n > 0
          ? t('chatx.tool.metricFiles', { count: n }, locale)
          : t('chatx.tool.metricNoMatch', undefined, locale)
      }
    }
    return null
  }

  if (lower === 'recall_memory' || lower === 'recall_project_memory' || lower === 'session_search') {
    if (Array.isArray(parsed)) {
      return parsed.length > 0
        ? t('chatx.tool.metricItems', { count: parsed.length }, locale)
        : t('chatx.tool.metricNoHit', undefined, locale)
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const arr = Array.isArray(rec.memories)
        ? rec.memories
        : Array.isArray(rec.results)
          ? rec.results
          : Array.isArray(rec.matches)
            ? rec.matches
            : null
      if (arr) {
        return arr.length > 0
          ? t('chatx.tool.metricItems', { count: arr.length }, locale)
          : t('chatx.tool.metricNoHit', undefined, locale)
      }
      if (typeof rec.count === 'number') {
        return rec.count > 0
          ? t('chatx.tool.metricItems', { count: rec.count }, locale)
          : t('chatx.tool.metricNoHit', undefined, locale)
      }
    }
    return null
  }

  if (lower === 'web_search') {
    if (Array.isArray(parsed)) {
      return parsed.length > 0
        ? t('chatx.tool.metricItems', { count: parsed.length }, locale)
        : t('chatx.tool.metricNoResult', undefined, locale)
    }
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      if (Array.isArray(rec.results)) {
        return rec.results.length > 0
          ? t('chatx.tool.metricItems', { count: rec.results.length }, locale)
          : t('chatx.tool.metricNoResult', undefined, locale)
      }
    }
    return null
  }

  return null
}

function classifyToolActionLabel(toolName: string, locale?: Locale): { label: string; lowPriority?: boolean } {
  const n = toolName.toLowerCase()
  if (n === 'todo_write' || n.startsWith('task_')) return { label: t('chatx.tool.action.updatePlan', undefined, locale) }
  if (n === 'tool_search') return { label: t('chatx.tool.action.loadTools', undefined, locale), lowPriority: true }
  if (n === 'read_file' || n === 'outline_file' || n === 'list_dir' || n === 'read_logs') return { label: t('chatx.tool.action.readFiles', undefined, locale) }
  if (n === 'grep' || n === 'glob_search' || n === 'fast_context_search' || n === 'code_intelligence') return { label: t('chatx.tool.action.searchCode', undefined, locale) }
  if (n === 'recall_memory' || n === 'recall_project_memory' || n === 'session_search') return { label: t('chatx.tool.action.recallMemory', undefined, locale) }
  if (n === 'write_file' || n === 'edit' || n === 'multi_edit' || n === 'notebook_edit') return { label: t('chatx.tool.action.editFiles', undefined, locale) }
  if (n === 'execute_command' || n === 'execute_powershell' || n === 'command_status' || n === 'ide_run_command_in_terminal') return { label: t('chatx.tool.action.runCommand', undefined, locale) }
  if (n === 'web_search' || n === 'web_extract' || n === 'browser_preview') return { label: t('chatx.tool.action.webSearch', undefined, locale) }
  if (n.startsWith('git_')) return { label: t('chatx.tool.action.git', undefined, locale) }
  if (n === 'check_typescript' || n === 'get_diagnostics' || n === 'ide_get_diagnostics') return { label: t('chatx.tool.action.diagnostics', undefined, locale) }
  if (n === 'spawn_subagent') return { label: t('chatx.tool.action.subagent', undefined, locale) }
  if (n === 'create_memory' || n === 'save_project_memory' || n === 'memory_audit') return { label: t('chatx.tool.action.organizeMemory', undefined, locale) }
  if (n.startsWith('mcp__')) return { label: t('chatx.tool.action.extension', undefined, locale) }
  return { label: t('chatx.tool.action.generic', undefined, locale), lowPriority: true }
}

/**
 * 为折叠态「本轮调用」顶栏生成精炼的人话动作摘要，如：
 * - [read_file, read_file, read_file] → "读取 3 个文件"
 * - [todo_write, tool_search, grep, recall_memory] → "更新计划 · 检索代码 · 查阅记忆"
 */
export function summarizeToolGroupAction(toolNames: string[], locale?: Locale): string | null {
  const valid = toolNames.filter(Boolean)
  if (valid.length === 0) return null

  if (valid.every((n) => n === 'read_file')) {
    return t('chatx.tool.groupReadFiles', { count: valid.length }, locale)
  }
  if (valid.every((n) => n === 'edit' || n === 'multi_edit' || n === 'write_file')) {
    return t('chatx.tool.groupEditFiles', { count: valid.length }, locale)
  }

  const primary: string[] = []
  const secondary: string[] = []
  const seen = new Set<string>()
  for (const name of valid) {
    const { label, lowPriority } = classifyToolActionLabel(name, locale)
    if (seen.has(label)) continue
    seen.add(label)
    if (lowPriority) secondary.push(label)
    else primary.push(label)
  }

  const chosen = primary.length >= 2
    ? primary.slice(0, 3)
    : [...primary, ...secondary].slice(0, 3)
  return chosen.length > 0 ? chosen.join(' · ') : null
}

export interface StageCaption {
  label: string
  countText: string | null
  tone: 'parallel' | 'write' | 'exclusive' | 'neutral'
}

export function getStageCaption(
  stage: ExecutionStage,
  stagePosition: number,
  locale?: Locale,
): StageCaption {
  if (stage.mode === 'parallel') {
    return {
      label: t('chatx.tool.stageParallel', undefined, locale),
      countText: t('chatx.tool.stageCount', { count: stage.indices.length }, locale),
      tone: 'parallel',
    }
  }
  if (stage.isHousekeepingOnly) {
    return {
      label: stagePosition === 0
        ? t('chatx.tool.stagePreflight', undefined, locale)
        : t('chatx.tool.stageSyncPlan', undefined, locale),
      countText: stage.indices.length > 1
        ? t('chatx.tool.stageCount', { count: stage.indices.length }, locale)
        : null,
      tone: 'neutral',
    }
  }
  if (stage.concurrencyClass === 'write') {
    return {
      label: t('chatx.tool.stageSeqWrite', undefined, locale),
      countText: stage.indices.length > 1
        ? t('chatx.tool.stageCount', { count: stage.indices.length }, locale)
        : null,
      tone: 'write',
    }
  }
  if (stage.concurrencyClass === 'exclusive') {
    return {
      label: t('chatx.tool.stageSeqExec', undefined, locale),
      countText: stage.indices.length > 1
        ? t('chatx.tool.stageCount', { count: stage.indices.length }, locale)
        : null,
      tone: 'exclusive',
    }
  }
  return {
    label: t('chatx.tool.stageSeqRead', undefined, locale),
    countText: stage.indices.length > 1
      ? t('chatx.tool.stageCount', { count: stage.indices.length }, locale)
      : null,
    tone: 'neutral',
  }
}
