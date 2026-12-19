import type { Model } from '../api/chat'
import { resolveCapabilities } from '../utils/inferModelCapabilities'

export type ReasoningEffortLevel =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export type ReasoningEffortSelection = 'default' | ReasoningEffortLevel

export interface ReasoningEffortOption {
  value: ReasoningEffortSelection
  label: string
  shortLabel: string
  description: string
}

export interface ContextWindowOption {
  value: number
  label: string
  isDefault: boolean
}

const VALID_LEVELS_ORDER: readonly ReasoningEffortLevel[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const VALID_LEVEL_SET = new Set<string>(VALID_LEVELS_ORDER)

export const DEFAULT_REASONING_OPTION: ReasoningEffortOption = {
  value: 'default',
  label: '默认',
  shortLabel: '默认',
  description: '遵循模型默认思考策略',
}

const LEVEL_META: Record<ReasoningEffortLevel, Omit<ReasoningEffortOption, 'value'>> = {
  none: {
    label: '关闭',
    shortLabel: '关闭',
    description: '跳过深度思考，最快直出回复',
  },
  minimal: {
    label: '极轻',
    shortLabel: '极轻',
    description: '极少量思考，兼顾响应速度',
  },
  low: {
    label: '轻度',
    shortLabel: '轻度',
    description: '快速响应，适合轻量问答与日常任务',
  },
  medium: {
    label: '中',
    shortLabel: '中',
    description: '均衡思考深度与响应速度',
  },
  high: {
    label: '高',
    shortLabel: '高',
    description: '深入分析复杂逻辑与代码架构',
  },
  xhigh: {
    label: '极高',
    shortLabel: '极高',
    description: '极限深度推演，耗时相对更长',
  },
  max: {
    label: '极限',
    shortLabel: '极限',
    description: '开启模型最高可用思考预算',
  },
}

const REASONING_STORAGE_KEY = 'lr:reasoning-effort:v1'
const CONTEXT_STORAGE_KEY = 'lr:context-window:v1'

const GPT_NEXT_GEN_REASONING_RE = /(?:^|\/)(?:gpt-[56](?!.*chat)|o[1-9]\b|.*-codex\b)/i
const CODEX_XHIGH_FAMILY_RE = /(?:gpt-[56]|codex|astra|sol|terra)/i
const NON_CHAT_CAP_SET = new Set(['embedding', 'audio', 'image-gen'])

export function formatContextWindowShort(tokens?: number | null): string {
  if (!tokens || tokens <= 0) return ''
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000
    return `${Number.isInteger(millions) ? millions : millions.toFixed(2).replace(/0+$/, '').replace(/\.$/, '')}M`
  }
  return `${Math.round(tokens / 1_000)}K`
}

/**
 * Determine supported selectable reasoning effort levels for a model.
 * Returns [] when the model does not support adjustable reasoning effort.
 */
export function getModelReasoningEffortOptions(
  modelMeta: Model | null | undefined,
  fallbackModelId?: string,
): ReasoningEffortOption[] {
  const modelId = (modelMeta?.id || fallbackModelId || '').trim()
  if (!modelId) return []

  const explicit = (modelMeta?.reasoning_efforts || [])
    .map((item) => String(item || '').trim().toLowerCase())
    .filter((item): item is ReasoningEffortLevel => VALID_LEVEL_SET.has(item))

  if (explicit.length > 0) {
    const unique = new Set<ReasoningEffortLevel>(explicit)
    return VALID_LEVELS_ORDER
      .filter((lvl) => unique.has(lvl))
      .map((lvl) => ({ value: lvl, ...LEVEL_META[lvl] }))
  }

  const caps = modelMeta
    ? resolveCapabilities(modelMeta)
    : resolveCapabilities({ id: modelId })

  if (caps.some((c) => NON_CHAT_CAP_SET.has(c))) {
    return []
  }

  const supportsReasoning =
    caps.includes('reasoning') || GPT_NEXT_GEN_REASONING_RE.test(modelId)

  if (!supportsReasoning) return []

  const inferredLevels: ReasoningEffortLevel[] = CODEX_XHIGH_FAMILY_RE.test(modelId)
    ? ['low', 'medium', 'high', 'xhigh']
    : ['low', 'medium', 'high']

  return inferredLevels.map((lvl) => ({ value: lvl, ...LEVEL_META[lvl] }))
}

export function getDefaultReasoningEffort(
  modelMeta: Model | null | undefined,
  options: ReasoningEffortOption[],
): ReasoningEffortLevel | null {
  if (options.length === 0) return null
  const raw = String(modelMeta?.default_reasoning_effort || '').trim().toLowerCase()
  if (raw) {
    const matched = options.find((opt) => opt.value === raw)
    if (matched) return matched.value as ReasoningEffortLevel
  }
  const preferred: ReasoningEffortLevel[] = ['medium', 'high', 'low']
  for (const cand of preferred) {
    if (options.some((opt) => opt.value === cand)) return cand
  }
  const firstThinking = options.find((opt) => opt.value !== 'none')
  return (firstThinking?.value || options[0].value) as ReasoningEffortLevel
}

/**
 * Return selectable context window options ONLY when the model declares >= 2 distinct windows.
 */
export function getModelContextWindowOptions(
  modelMeta: Model | null | undefined,
): ContextWindowOption[] {
  const rawWindows = modelMeta?.context_windows
  if (!Array.isArray(rawWindows) || rawWindows.length < 2) return []

  const unique = Array.from(
    new Set(
      rawWindows
        .map((v) => Number(v))
        .filter((v) => Number.isFinite(v) && v > 0)
        .map((v) => Math.round(v)),
    ),
  ).sort((a, b) => a - b)

  if (unique.length < 2) return []

  const declaredDefault =
    typeof modelMeta?.default_context_window === 'number' &&
    unique.includes(Math.round(modelMeta.default_context_window))
      ? Math.round(modelMeta.default_context_window)
      : unique[0]

  return unique.map((val) => ({
    value: val,
    label: formatContextWindowShort(val),
    isDefault: val === declaredDefault,
  }))
}

export function getReasoningEffortOption(
  value: ReasoningEffortSelection,
  options: ReasoningEffortOption[],
): ReasoningEffortOption {
  if (value === 'default') return DEFAULT_REASONING_OPTION
  return options.find((opt) => opt.value === value) || DEFAULT_REASONING_OPTION
}

export function normalizeStoredReasoningEffort(
  value: string | null | undefined,
  options: ReasoningEffortOption[],
): ReasoningEffortSelection {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized || normalized === 'default' || normalized === 'auto') {
    return 'default'
  }
  return options.some((opt) => opt.value === normalized)
    ? (normalized as ReasoningEffortLevel)
    : 'default'
}

export function normalizeStoredContextWindow(
  value: unknown,
  options: ContextWindowOption[],
): number | null {
  if (options.length < 2 || value === null || value === undefined || value === '') {
    return null
  }
  const num = Number(value)
  if (!Number.isFinite(num) || num <= 0) return null
  const rounded = Math.round(num)
  const matched = options.find((opt) => opt.value === rounded)
  if (!matched || matched.isDefault) return null
  return matched.value
}

function buildModelPreferenceKey(provider?: string | null, modelId?: string | null): string {
  const id = (modelId || '').trim()
  if (!id) return ''
  const prov = (provider || '').trim() || '_default'
  return `${prov}::${id}`
}

function readStorageMap(storageKey: string): Record<string, unknown> {
  try {
    const store = typeof localStorage !== 'undefined' ? localStorage : window?.localStorage
    const raw = store?.getItem(storageKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function writeStorageMap(storageKey: string, map: Record<string, unknown>): void {
  try {
    const store = typeof localStorage !== 'undefined' ? localStorage : window?.localStorage
    store?.setItem(storageKey, JSON.stringify(map))
  } catch {
    // ignore storage failures in private/test environments
  }
}

export function loadModelReasoningEffort(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  options: ReasoningEffortOption[],
): ReasoningEffortSelection {
  if (options.length === 0) return 'default'
  const key = buildModelPreferenceKey(provider, modelId)
  if (!key) return 'default'
  const map = readStorageMap(REASONING_STORAGE_KEY)
  const raw = map[key]
  return normalizeStoredReasoningEffort(typeof raw === 'string' ? raw : null, options)
}

export function saveModelReasoningEffort(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  value: ReasoningEffortSelection,
): void {
  const key = buildModelPreferenceKey(provider, modelId)
  if (!key) return
  const map = readStorageMap(REASONING_STORAGE_KEY)
  if (value === 'default') {
    delete map[key]
  } else {
    map[key] = value
  }
  writeStorageMap(REASONING_STORAGE_KEY, map)
}

export function loadModelContextWindow(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  options: ContextWindowOption[],
): number | null {
  if (options.length < 2) return null
  const key = buildModelPreferenceKey(provider, modelId)
  if (!key) return null
  const map = readStorageMap(CONTEXT_STORAGE_KEY)
  return normalizeStoredContextWindow(map[key], options)
}

export function saveModelContextWindow(
  provider: string | null | undefined,
  modelId: string | null | undefined,
  value: number | null,
): void {
  const key = buildModelPreferenceKey(provider, modelId)
  if (!key) return
  const map = readStorageMap(CONTEXT_STORAGE_KEY)
  if (value === null || value <= 0) {
    delete map[key]
  } else {
    map[key] = Math.round(value)
  }
  writeStorageMap(CONTEXT_STORAGE_KEY, map)
}
