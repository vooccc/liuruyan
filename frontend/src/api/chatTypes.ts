import type { StreamEventType, ConsultStreamEventType } from './streamEventTypes'

// ====== 类型定义 ======

export interface ConfigResponse {
  identity: { name: string; identity: string; style: string }
  user: { title: string; role: string }
}

export interface Message {
  id: number
  role: 'user' | 'assistant'
  content: string
  timestamp?: string
  isStreaming?: boolean
  ephemeral?: boolean
  message_seq?: number
  history_revision?: number
  // 端到端追踪：前端为每条 message 生成 UUID，backend 持久化 + 响应带回，
  // buildSessionMessages 用它一对一匹配 in-flight cache 跟 backend 持久化条目，
  // 不依赖 segments 字段对齐。老 session 没有此字段，走 signature/content 兜底匹配。
  client_id?: string
  // 产出该消息的角色 ID。流式占位阶段（segments 尚空）用于头像兜底，避免回退到
  // currentAgent 显示成默认头像；首个 segment 到达后改用 segment.agent_id。
  agent_id?: string
  // 向后兼容字段（旧消息可能只有这些）
  thinkingContent?: string
  toolCalls?: ToolCallItem[]
  // 新的有序内容片段
  segments?: ContentSegment[]
  // 单轮上游返回的积分消耗（如 Liuruyan usage.credit）
  credits_used?: number
}

export const RUNTIME_SEGMENT_TYPES = ['thinking', 'text', 'tool_call', 'tool_result', 'system_notice'] as const
export type RuntimeSegmentType = typeof RUNTIME_SEGMENT_TYPES[number]

export interface ContentSegment {
  id: number                // 序号，保证渲染顺序
  type: 'thinking' | 'text' | 'tool_call' | 'tool_result' | 'system_notice'
  content?: string          // thinking/text/tool_result 的内容文本
  kind?: string             // system_notice 的通知类型
  payload?: Record<string, any>
  agent_id?: string         // 产出该片段的角色 ID（多人/征求意见场景）
  // tool_call 专用字段（多来源兼容）
  tool_name?: string         // 工具名称（渲染层优先读取）
  name?: string              // 兼容旧字段
  arguments?: any            // 工具参数（JSON 对象）
  input?: any                // 兼容旧字段
  tool_use_id?: string       // 用于匹配对应的 tool_result
  result?: any               // 工具执行结果
  toolCall?: ToolCallItem    // 向后兼容的旧格式
  // 后端 dispatch_batch 下发的权威调度与执行元数据（单一真相，杜绝前端镜像表漂移）
  concurrency_class?: 'read' | 'write' | 'exclusive'
  stage_index?: number
  stage_mode?: 'parallel' | 'sequential'
  stage_size?: number
  duration_ms?: number
  is_error?: boolean
  // tool_call / thinking 段首次到达前端的时间戳（Date.now() 毫秒）。
  // 仅由 SSE live 事件路径注入；缓存/历史回放路径不设，确保历史消息不触发展示锁/耗时。
  // tool_call：firstSeenAt=入场时间，execStartedAt=真正开跑时间，completedAt=收到结果时间。
  // thinking：用于完成后展示本轮思考耗时。
  firstSeenAt?: number
  execStartedAt?: number
  completedAt?: number
  /** v4 (2026-05-22) L2 edit：该 segment 在原 assistant content[] 中的下标。
   *  仅由 GET /sessions/{id} 在 assistant message segments 上注入；live SSE 事件
   *  不带此字段。前端 InplaceMessageEditor 在构造 block_patches 时读此字段，
   *  作为 PATCH /sessions/{id}/messages/{idx} 的 block_patches[].block_index。 */
  block_index?: number
}

export interface ToolCallItem {
  name: string
  input?: any
  result?: string
  status: 'queued' | 'calling' | 'done' | 'error'
}

export interface Session {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
  historyRevision?: number
  nextMessageSeq?: number
  nextEventSeq?: number
  messages: Message[]
  agent_id?: string
  status?: string  // "active" | "idle" | "terminated"
  metadata?: Record<string, unknown>  // 协作会话类型标识
  /** per-session model override：用户在该会话顶栏切过的模型 id；空表示
   *  跟随 agent.active_model / global current_model（resolve_call_model_config
   *  优先级：override > session.model > agent > global）。 */
  model?: string | null
  /** 与 model 配对的 provider id（provider.id，稳定 ID，不是人读 name）。2026-05-12 引入。
   *  同一 model id 可能存在于多个 provider 下（典型：多家 anthropic 反代都有
   *  claude-opus-4-7），仅靠 model id 反查会命中列表里第一家。hydrate picker
   *  时优先读该字段，仅当老 session 缺该字段时 fallback 到 customModels.find 。 */
  provider?: string | null
  /** 项目命名空间绑定（v5 记忆分层 2026-10-24）：该会话记忆上下文只挂载此
   *  项目的状态卡，其他项目物理隔离。null = 未绑定（走全局层 + 工作区锚定兜底）。 */
  project_namespace?: string | null
  /** 尾部游标分页元信息（GET /sessions/{id}?limit=... 返回） */
  hasMoreHistory?: boolean
  loadedStartIndex?: number
  totalMessages?: number
  /** Token 累计消耗（后端 session.json 持久化 → listSessions 返回 → hydrate store），
   *  与 SSE `session_token_usage` 事件同源 — payload 是累加后的总值。 */
  token_usage?: {
    input?: number
    output?: number
    cache_read?: number
    cache_create?: number
    total?: number
    calls?: number
    last_call_at?: string | null
    last_call?: Record<string, unknown> | null
    context_breakdown?: Record<string, unknown> | null
  } | null
}

export interface InvalidSessionSummaryItem {
  session_id: string
  reason: string
  agent_id?: string
  title?: string
  metadata?: Record<string, unknown>
}

export interface SessionWarningSummary {
  invalid_session_count: number
  invalid_sessions: InvalidSessionSummaryItem[]
}

export interface ListSessionsResponse {
  sessions: Session[]
  session_warnings?: SessionWarningSummary
}

/** 跨会话感知信息 */
export interface PeerAwareness {
  session_id: string
  status: string
  title: string
  last_active_at: string
  emotion_label: string
}

export interface Skill {
  name: string
  display_name?: string
  description: string
  disabled: boolean
  path: string
  category?: string
  tags?: string[]
}

export interface DiaryEntry {
  date: string
  path: string
}


// ====== 智能体（Agent）数据模型 ======
// 前端 localStorage + 后端 agents/ 目录双重存储
// 后端是 source of truth，前端 localStorage 作为缓存

import type { AcpRuntimeConfig } from './acp'
export type { AcpRuntimeConfig }

export interface Agent {
  id: string
  name: string
  description: string
  avatar: string        // emoji 或图片 URL
  avatar_url?: string   // 模板头像 API 路径
  avatar_template?: string
  systemPrompt?: string // 可选的系统提示词
  emotion?: string      // 当前情感状态
  emotionIntensity?: number // 情感强度
  template?: string     // 创建模板
  runtime?: AcpRuntimeConfig // ACP 原生工作角色运行时配置（非空即表示为 ACP 角色）
  createdAt: string
  order: number
}

export interface Template {
  template_id: string
  name: string
  description: string
  avatar: string        // emoji 备选
  avatar_url?: string   // 头像图片 URL
  prototype?: string    // 角色类型（万界型、冷傲型等）
  order?: number
  core?: string         // 核心底色
}

// ====== 流式事件类型 ======
// P6 拆分：流式/协作事件类型常量 + 两个类型守卫已移到 ./streamEventTypes
//（顶部 value-import 守卫供本文件内部使用）。此处 facade 再导出，所有现有
// `from '../api/chat'` 引用不变；StreamEvent / ConsultStreamEvent 接口仍留本文件。
export {
  STREAM_EVENT_TYPES,
  CONSULT_STREAM_EVENT_TYPES,
  COLLAB_RUNTIME_EVENT_TYPES,
  isRuntimeStreamEventType,
  isCollabRuntimeEventType,
} from './streamEventTypes'
export type { StreamEventType, ConsultStreamEventType } from './streamEventTypes'

export interface StreamEvent {
  type: StreamEventType
  content?: string
  kind?: string
  payload?: Record<string, any>
  name?: string
  input?: any
  result?: any
  error?: string
  id?: string
  session_id?: string
  tool_use_id?: string
  concurrency_class?: 'read' | 'write' | 'exclusive'
  stage_index?: number
  stage_mode?: 'parallel' | 'sequential'
  stage_size?: number
  duration_ms?: number
  is_error?: boolean
}

export interface ConsultStreamEvent {
  type: ConsultStreamEventType
  session_id?: string
  agent_id?: string
  agent_name?: string
  question?: string
  display_prefix?: string
  timestamp?: string
  content?: string
  kind?: string
  name?: string
  input?: any
  result?: any
  response?: string
  message?: Message
  error?: string
  id?: string
  tool_use_id?: string
  concurrency_class?: 'read' | 'write' | 'exclusive'
  stage_index?: number
  stage_mode?: 'parallel' | 'sequential'
  stage_size?: number
  duration_ms?: number
  is_error?: boolean
}
