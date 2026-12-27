import { API_BASE } from './base'
import { noStoreFetch } from './http'

// ====== 模型管理 ======
export interface Model {
  id: string
  name: string
  icon?: string
  description?: string
  is_custom?: boolean
  provider?: string
  /** 自定义服务商用户填的名称（优先展示，fallback 到 getBrandName(provider)）。 */
  provider_name?: string
  /** 协议类型（openai_chat / anthropic_messages），custom provider 靠它选图标。 */
  transport?: string
  /**
   * 后端权威能力标签（来自 backend/providers/capabilities.py::infer_capabilities）。
   * 元素如 'vision' / 'reasoning' / 'function_calling' / 'embedding' / 'audio' / 'image_gen' /
   * 'rerank' / 'websearch' / 'free'。
   *
   * 来源：/models endpoint 的 custom_models_display[i].tags（chat_model_catalog_view
   * 优先读 ModelEntry.tags，缺失时用 infer_capabilities 兜底填充）。
   *
   * 前端任何能力判断（vision 拦截、Picker 胶囊）都应优先用这个，而不是再独立推断。
   * `inferModelCapabilities(modelId)` 仅在拿不到 Model 对象时（边界场景）作为 fallback。
   */
  tags?: string[]
  /** 上下文长度（token 数）。后端 infer_context_length 兜底，可空。 */
  context_length?: number | null
  /** configured=用户/服务商显式配置；inferred=按官方模型目录识别。 */
  context_length_source?: 'configured' | 'inferred'
  /** 网关声明的积分/计费消耗倍率（如 0=限免、0.25=0.25倍、1=1倍）。 */
  multiplier?: number | null
  original_multiplier?: number | null
  billing_status?: string | null
  billing_status_note?: string | null
  /** 模型声明的可选思考强度档位（如 low / medium / high / xhigh / max）。 */
  reasoning_efforts?: string[]
  /** 上游声明的默认思考强度（如 xhigh / medium）。 */
  default_reasoning_effort?: string | null
  /** 上游声明的可选多档上下文窗口列表（仅存在 ≥2 档时透传，如 [200000, 1000000]）。 */
  context_windows?: number[]
  /** 上游声明的默认上下文窗口大小（tokens）。 */
  default_context_window?: number | null
}

export interface ModelsResponse {
  /** 主聊天页用的模型目录：按 provider 分组（每条带 provider id）。 */
  custom_models: Array<{
    id: string
    name: string
    base_url: string
    api_key: string
    provider: string
  }>
  /** 用于 ChatModelPicker 渲染的精简版（is_custom=true 标记）。 */
  custom_models_display?: Model[]
  current_model: string
  current_provider?: string
  prompt_caching_enabled?: boolean
}

export async function listModels(): Promise<ModelsResponse> {
  const res = await noStoreFetch(`${API_BASE}/models`)
  if (!res.ok) throw new Error(`Failed to list models (${res.status})`)
  return res.json()
}

export async function setCurrentModel(modelId: string, provider?: string): Promise<{ status: string; current_model: string; provider: string }> {
  const body: any = { model_id: modelId }
  if (provider) body.provider = provider
  const res = await fetch(`${API_BASE}/models/current`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('Failed to switch model')
  return res.json()
}

export async function setPromptCachingEnabled(enabled: boolean): Promise<{ status: string; prompt_caching_enabled: boolean }> {
  const res = await fetch(`${API_BASE}/models/prompt-caching`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!res.ok) throw new Error('Failed to update prompt caching setting')
  return res.json()
}

export async function getAnthropicPresets(): Promise<{ models: Array<{ id: string; name: string; icon: string }> }> {
  const res = await fetch(`${API_BASE}/models/anthropic-presets`)
  if (!res.ok) throw new Error('Failed to fetch Anthropic presets')
  return res.json()
}

/** 单条中继探测信号。level 决定 UI 颜色（critical=红 / warning=橙 / info=蓝）。 */
export interface RelaySignal {
  level: 'info' | 'warning' | 'critical'
  name: string
  detail: string
}

/** 中继转接探测综合结果（轻检测 A+B + 深度检测 C 共用）。 */
export interface RelayDiagnostics {
  /** native=未发现可疑 / likely_relay=有 warning 或 critical / unknown=仅 info 提示 */
  verdict: 'native' | 'likely_relay' | 'unknown'
  confidence: 'high' | 'medium' | 'low'
  signals: RelaySignal[]
}

export async function testModelConnection(
  provider: string,
  apiKey: string,
  model: string,
  baseUrl?: string,
  extraHeaders?: Record<string, string>,
  transport?: string,
): Promise<{
  success: boolean
  message: string
  identified_model?: string
  /** 中继转接探测结果（仅 success=true 时有值），verdict≠native 时前端浮警告框。 */
  relay_diagnostics?: RelayDiagnostics
}> {
  const body: Record<string, unknown> = {
    provider,
    api_key: apiKey,
    model,
    base_url: baseUrl,
  }
  if (extraHeaders && Object.keys(extraHeaders).length > 0) {
    // anthropic_messages 协议 + Cherry 风格 UA/Referer/X-Title：前端把
    // provider 字段写成 'anthropic' 字面量时后端按 id 反查不到 custom-xxx，
    // 必须显式带上 headers，否则 getrouter 等反代会返 "request was blocked"。
    body.extra_headers = extraHeaders
  }
  // transport 透传：让后端 relay_detection 知道用哪一套响应形态规则。
  // 不传时后端按 provider 字段二分推断（anthropic / 非 anthropic）。
  if (transport) body.transport = transport
  const res = await fetch(`${API_BASE}/models/test-connection`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('Failed to test connection')
  return res.json()
}

/**
 * 深度连接检测：发两次相同长 prompt + cache_control 测 prompt cache 命中。
 * 仅 transport='anthropic_messages' 适用——OpenAI 兼容协议没有 prompt cache 标准。
 *
 * 真 Anthropic 后端：cache_read_input_tokens > 0 = 决定性证据
 * OpenAI 反代伪装 anthropic：cache 字段缺失或永远为 0 = 决定性证据相反
 *
 * 成本：两次 max_tokens=8 请求，~5 秒延迟。
 */
export async function testModelConnectionDeep(
  provider: string,
  apiKey: string,
  model: string,
  baseUrl?: string,
  extraHeaders?: Record<string, string>,
  transport?: string,
): Promise<{
  success: boolean
  /** false 时表示协议不适用（applicable=false）或检测异常（applicable=true 但 success=false） */
  applicable?: boolean
  verdict?: 'native' | 'likely_relay' | 'unknown'
  confidence?: 'high' | 'medium' | 'low'
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
  signals?: RelaySignal[]
  message: string
}> {
  const body: Record<string, unknown> = {
    provider,
    api_key: apiKey,
    model,
    base_url: baseUrl,
  }
  if (extraHeaders && Object.keys(extraHeaders).length > 0) body.extra_headers = extraHeaders
  if (transport) body.transport = transport
  const res = await fetch(`${API_BASE}/models/test-connection-deep`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new Error('Failed to run deep connection test')
  return res.json()
}

export async function fetchRemoteModels(provider: string, baseUrl: string, apiKey: string): Promise<{ provider: string; models: Array<{ id: string; name: string; owned_by?: string }>; source: string }> {
  const res = await fetch(`${API_BASE}/models/fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, base_url: baseUrl, api_key: apiKey }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.detail || '获取模型列表失败')
  }
  return res.json()
}
