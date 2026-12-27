/**
 * 核心对话流式 API（/chat + /chat/upload）及兼容领域聚合导出。
 *
 * Stage 2 已按领域拆分为独立模块，新代码建议直接按需引入窄模块：
 * - ./chatTypes     核心类型定义与流式事件类型
 * - ./agents        智能体与模板 CRUD、配置
 * - ./sessions      会话管理、消息编辑/删除/截断、工作区、Goal、@ Scope
 * - ./memory        日记/反思/用户画像/项目命名空间/AutoDream
 * - ./models        模型列表、连通性探测、远端拉取
 * - ./skills        技能管理与角色装备
 * - ./social        跨角色协作、场景、议事厅对话
 */
import { subagentLiveBus } from './subagentLiveBus'
import { API_BASE } from './base'
import { rememberUploadedFileMeta } from './uploadMeta'
import { handleIdeToolRequest } from '../runtime/ideToolHandler'
import { isRuntimeStreamEventType } from './streamEventTypes'
import type { StreamEvent } from './chatTypes'

export * from './chatTypes'
export * from './agents'
export * from './sessions'
export * from './memory'
export * from './models'
export * from './skills'
export * from './social'

// ====== 聊天附件上传 ======
export interface ChatUploadResult {
  /** 后端落盘后的绝对路径（LLM 通过 read_file 工具读取） */
  path: string
  /** 用户上传时的原始文件名（带扩展） */
  original_name: string
  /** 字节数 */
  size: number
  /** mime type（来自浏览器 / 默认 application/octet-stream） */
  mime: string
}

/** 上传聊天附件到后端 data/uploads/，返绝对路径。50 MB 上限，文件名做 sanitize。 */
export async function uploadChatFile(file: File, signal?: AbortSignal): Promise<ChatUploadResult> {
  const fd = new FormData()
  fd.append('file', file, file.name)
  const res = await fetch(`${API_BASE}/chat/upload`, {
    method: 'POST',
    body: fd,
    signal,
  })
  if (!res.ok) {
    let detail = ''
    try {
      const j = await res.json()
      detail = j?.detail || ''
    } catch { /* 非 JSON */ }
    throw new Error(detail || `Upload failed: ${res.status}`)
  }
  const result = (await res.json()) as ChatUploadResult
  if (result?.path && typeof result.size === 'number') {
    rememberUploadedFileMeta(result.path, { size: result.size, mime: result.mime })
  }
  return result
}

// ====== 聊天 ======
export async function sendMessage(
  message: string,
  onChunk: (event: StreamEvent) => void,
  onComplete: () => void,
  sessionId?: string,
  modelId?: string,
  // providerId 与 modelId 配对，让后端按 (model, provider) 严格匹配 provider。
  // 同一个 model id 可能在多个 provider 下都存在（典型：多家 Anthropic 反代都有
  // claude-opus-4-7），仅靠 modelId 反查会永远命中第一家——必须把 provider 也传过去。
  providerId?: string,
  agentId?: string,
  signal?: AbortSignal,
  clientIds?: { userClientId?: string; assistantClientId?: string },
  /** 用户从 📎 按钮上传的文件绝对路径数组（uploadChatFile 返回的 path）。
   *  后端 chat() 顶部会拼一个 "[附件]" footer 让 LLM 自动调 read_file 读。 */
  attachments?: string[],
  /** 会话级执行权限档位：readonly | confirm | auto */
  permissionMode?: 'readonly' | 'confirm' | 'auto',
  /** 可选思考/推理强度（low / medium / high / xhigh / max；空或 default 不下传） */
  reasoningEffort?: string | null,
  /** 可选上下文窗口档位（tokens；仅多档窗口模型如 Qoder 下传） */
  contextWindow?: number | null,
): Promise<void> {
  const body: any = { message, stream: true }
  if (sessionId) body.session_id = sessionId
  if (modelId) body.model = modelId
  if (providerId) body.provider = providerId
  if (agentId) body.agent_id = agentId
  if (clientIds?.userClientId) body.user_client_id = clientIds.userClientId
  if (clientIds?.assistantClientId) body.client_id = clientIds.assistantClientId
  if (attachments && attachments.length > 0) body.attachments = attachments
  if (permissionMode) body.permission_mode = permissionMode
  if (reasoningEffort && reasoningEffort !== 'default') {
    body.reasoning_effort = reasoningEffort
  }
  if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
    body.context_window = Math.round(contextWindow)
  }

  const res = await fetch(`${API_BASE}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) throw new Error('Failed to send message')

  const reader = res.body?.getReader()
  if (!reader) throw new Error('No response body')
  const decoder = new TextDecoder()

  let buffer = ''  // 缓冲区，处理跨 chunk 的不完整行
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')

      // 按双换行分割完整的 SSE 事件
      const lines = buffer.split('\n\n')
      // 最后一个可能是不完整的，保留在缓冲区
      buffer = lines.pop() || ''

      for (const eventBlock of lines) {
        // 标准 SSE 事件块可能含多行：id: / event: / data:
        // 只提取 data: 行（多条 data: 按换行拼接），忽略其它元数据行
        const dataLines = eventBlock
          .split('\n')
          .filter(l => l.startsWith('data: '))
          .map(l => l.slice(6))
        if (dataLines.length > 0) {
          const data = dataLines.join('\n').trim()
          if (data === '[DONE]') { onComplete(); return }
          try {
            const parsed: StreamEvent = JSON.parse(data)
            if (parsed.error) { onChunk({ type: 'error', error: parsed.error }); onComplete(); return }

            // C-2: ide_tool_request 是 backend tool handler 反向调请求，本地代执行后 POST 回填，
            // 不进入用户聊天流（对用户透明）。详见 frontend/src/runtime/ideToolHandler.ts。
            if ((parsed as unknown as { type?: string }).type === 'ide_tool_request') {
              void handleIdeToolRequest(parsed)
              continue
            }

            // Goal 模式状态更新事件透传
            if ((parsed as unknown as { type?: string }).type === 'goal_state_update') {
              onChunk(parsed)
              continue
            }

            // 变更前确认（confirm）模式的实时工具审批请求透传
            if ((parsed as unknown as { type?: string }).type === 'tool_permission_request') {
              onChunk(parsed)
              continue
            }

            // 单轮积分消耗元事件透传（如 Liuruyan usage.credit）
            if ((parsed as unknown as { type?: string }).type === 'turn_usage') {
              onChunk(parsed)
              continue
            }

            if (isRuntimeStreamEventType(parsed.type) && parsed.type !== 'error') {
              // ── 子代理事件处理（透传给主流 + 派发到 liveBus） ──
              if (parsed.type === 'system_notice' && typeof parsed.kind === 'string' && parsed.kind.startsWith('subagent')) {
                // batch_started：展开成 N 个 subagent_started segment，让 runtimeBlocks 渲染卡片
                if (parsed.kind === 'subagents_batch_started') {
                  const metas: any[] = parsed.payload?.subagents || []
                  for (const meta of metas) {
                    onChunk({
                      type: 'system_notice',
                      kind: 'subagent_started',
                      content: meta.name || '子代理',
                      payload: meta,
                    } as StreamEvent)
                  }
                  continue
                }
                // 其它 subagent_* 事件派发到 bus，不作为 segment 渲染（避免对话历史污染）
                subagentLiveBus.emit(parsed as any)
                continue
              }
              // ── 前端防御：解包 JSON 格式的 content ──
              if (parsed.type === 'content' && parsed.content) {
                const c = parsed.content
                if (c.length > 1 && c.trimStart().startsWith('{')) {
                  try {
                    const _p = JSON.parse(c)
                    if (_p && typeof _p === 'object' && !Array.isArray(_p)) {
                      if (_p.segments && Array.isArray(_p.segments)) {
                        const _texts = _p.segments
                          .filter((s: any) => s && s.type === 'text' && s.content)
                          .map((s: any) => s.content)
                        if (_texts.length > 0) parsed.content = _texts.join('')
                        else if (typeof _p.content === 'string') parsed.content = _p.content
                      } else if (typeof _p.content === 'string') {
                        parsed.content = _p.content
                      }
                    }
                  } catch { /* 不是有效 JSON，保持原样 */ }
                }
              }
              onChunk(parsed)
            } else if (parsed.content && !parsed.type) {
              onChunk({ type: 'content', content: parsed.content })
            } else if ((parsed as { type?: string }).type === 'session_token_usage') {
              // chat 流里也会镜像该事件，但 store 写入由独立 sse_manager 长连接
              // (useDispatchEventConsumer) 负责，这里静默丢弃避免重复 reduce 和噪声 warn。
            } else {
              console.warn('[SSE] Unknown event format:', parsed)
            }
          } catch (e) {
            console.warn('[SSE] JSON parse error:', data.substring(0, 100))
          }
        }
      }
    }
    onComplete()
  } finally {
    try { await reader.cancel() } catch { /* ignore */ }
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}
