import type { ContentSegment, Message as MessageType, ToolCallItem } from '../api/chat'
import { formatChatStreamErrorMessage } from './chatUiText'
import type { ChatStreamLikeEvent } from './chatExternalHandle'

const TOOL_CHUNK_NOTICE_KINDS = new Set(['command_chunk', 'fast_context_chunk'])

/**
 * 判断事件或 segment 是否为不可见的工具增量流片（如后台命令 stdout/stderr 或 fast_context 进度）。
 * 这类事件通过 sse_manager 旁路并发到达，不参与正文/思考时间线分段。
 */
export function isToolChunkNotice(
  item?: { type?: string; kind?: string } | null,
): boolean {
  return item?.type === 'system_notice' && typeof item.kind === 'string' && TOOL_CHUNK_NOTICE_KINDS.has(item.kind)
}

function findLastVisibleSegmentIndex(segments: ContentSegment[]): number {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (!isToolChunkNotice(segments[index])) return index
  }
  return -1
}


export function extractTextFromSegments(segments?: ContentSegment[]) {
  return (segments || [])
    .filter((segment) => segment.type === 'text')
    .map((segment) => segment.content || '')
    .join('')
}

export function ensureMessageSegments(message: MessageType) {
  if (message.segments) return [...message.segments]

  const segments: ContentSegment[] = []

  if (message.thinkingContent) {
    segments.push({ id: segments.length, type: 'thinking', content: message.thinkingContent })
  }

  if (message.toolCalls) {
    for (const toolCall of message.toolCalls) {
      segments.push({ id: segments.length, type: 'tool_call', toolCall })
    }
  }

  if (message.content || segments.length === 0) {
    segments.push({ id: segments.length, type: 'text', content: message.content || '' })
  }

  return segments
}

function normalizeContentChunk(content: string) {
  let textChunk = content || ''

  if (textChunk.length > 1 && textChunk.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(textChunk)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (parsed.segments && Array.isArray(parsed.segments)) {
          const texts = parsed.segments
            .filter((segment: any) => segment && segment.type === 'text' && segment.content)
            .map((segment: any) => segment.content)
          if (texts.length > 0) textChunk = texts.join('')
          else if (typeof parsed.content === 'string') textChunk = parsed.content
        } else if (typeof parsed.content === 'string') {
          textChunk = parsed.content
        }
      }
    } catch {
      // keep raw chunk
    }
  }

  return textChunk
}

function stripToolCallEchoFromTextSegments(segments: ContentSegment[], toolName: string) {
  const escapedToolName = toolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  for (let index = segments.length - 1; index >= 0; index -= 1) {
    if (segments[index].type !== 'text' || !segments[index].content) continue

    const fullText = segments[index].content!
    const namePattern = new RegExp(`(?:^|\\n)${escapedToolName}\\s*\\n\\s*\\{`, 'g')
    let cleaned = fullText
    let match: RegExpExecArray | null

    while ((match = namePattern.exec(fullText)) !== null) {
      const braceStart = match.index + match[0].length - 1
      let depth = 0
      let end = -1

      for (let cursor = braceStart; cursor < fullText.length; cursor += 1) {
        if (fullText[cursor] === '{') depth += 1
        else if (fullText[cursor] === '}') depth -= 1
        if (depth === 0) {
          end = cursor
          break
        }
      }

      if (end >= 0) {
        let blockStart = match.index
        if (match.index > 0 && fullText[match.index - 1] === '\n') blockStart = match.index - 1
        cleaned = cleaned.substring(0, blockStart) + cleaned.substring(end + 1)
      }
    }

    segments[index] = { ...segments[index], content: cleaned }
    break
  }
}

export function finalizeLastThinkingSegment(message: MessageType, completedAt: number = Date.now()): MessageType {
  const segments = message.segments
  if (!segments || segments.length === 0) return message
  const lastVisibleIdx = findLastVisibleSegmentIndex(segments)
  if (lastVisibleIdx < 0) return message
  const lastSegment = segments[lastVisibleIdx]
  if (lastSegment?.type !== 'thinking') return message
  if (typeof lastSegment.firstSeenAt !== 'number') return message
  if (typeof lastSegment.completedAt === 'number') return message
  const nextSegments = [...segments]
  nextSegments[lastVisibleIdx] = { ...lastSegment, completedAt }
  return {
    ...message,
    segments: nextSegments,
    content: extractTextFromSegments(nextSegments),
  }
}

export function applyStreamEventToMessage(message: MessageType, event: ChatStreamLikeEvent): MessageType {
  if ((event as { type?: string }).type === 'turn_usage') {
    const credits = (event as { credits_used?: unknown }).credits_used
    if (typeof credits === 'number' && Number.isFinite(credits)) {
      return { ...message, credits_used: credits }
    }
    return message
  }
  const updated: MessageType = { ...message }
  const segments = ensureMessageSegments(updated)
  const agentId = event.agent_id

  if (event.type === 'content') {
    const textChunk = normalizeContentChunk(event.content || '')
    // 空 chunk noop：backend 在 thinking→text 转折等场景会推空 content event，
    // 若 lastSegment 非 text 会落到 else 分支 push 出空 text 段。空段不会被
    // backend 持久化，留在 cache 里会让 buildMessageSignature 漂移，触发
    // in-flight assistant 累积（"发 N 条回 N 条"）。
    if (!textChunk) return updated
    const lastVisibleIdx = findLastVisibleSegmentIndex(segments)
    const lastSegment = lastVisibleIdx >= 0 ? segments[lastVisibleIdx] : undefined
    const now = Date.now()

    if (lastSegment && lastSegment.type === 'thinking' && typeof lastSegment.firstSeenAt === 'number' && typeof lastSegment.completedAt !== 'number') {
      segments[lastVisibleIdx] = { ...lastSegment, completedAt: now }
    }

    if (lastSegment && lastSegment.type === 'text' && !lastSegment.content?.endsWith('\n```')) {
      segments[lastVisibleIdx] = {
        ...lastSegment,
        content: (lastSegment.content || '') + textChunk,
        agent_id: lastSegment.agent_id || agentId,
      }
    } else {
      segments.push({ id: segments.length, type: 'text', content: textChunk, agent_id: agentId })
    }
  } else if (event.type === 'thinking') {
    const thinkingChunk = event.content || ''
    // 空 chunk noop：理由同 content 分支，避免空 thinking 段污染 cache。
    if (!thinkingChunk) return updated
    const lastVisibleIdx = findLastVisibleSegmentIndex(segments)
    const lastSegment = lastVisibleIdx >= 0 ? segments[lastVisibleIdx] : undefined
    const now = Date.now()

    if (lastSegment && lastSegment.type === 'thinking') {
      segments[lastVisibleIdx] = {
        ...lastSegment,
        content: (lastSegment.content || '') + thinkingChunk,
        agent_id: lastSegment.agent_id || agentId,
        firstSeenAt: lastSegment.firstSeenAt ?? now,
      }
    } else {
      const leadMs = typeof event.duration_ms === 'number' && Number.isFinite(event.duration_ms) && event.duration_ms > 0
        ? event.duration_ms
        : 0
      segments.push({ id: segments.length, type: 'thinking', content: thinkingChunk, agent_id: agentId, firstSeenAt: now - leadMs })
    }

    updated.thinkingContent = (updated.thinkingContent || '') + thinkingChunk
  } else if (event.type === 'tool_call_started') {
    // P1 体感优化（2026-05-16）：解析层 tool name 一就位就发本事件，args 还在累积。
    // 立刻 push 一张占位卡（input 为空对象），让 UI 在模型还在流 args 的
    // 1-3 秒里就有视觉反馈——不必等 args 流完才"flash"出现。后续完整 `tool_call`
    // 事件到达时按 tool_use_id 配对、就地覆盖 input/name 与权威调度元数据。
    const toolName = event.name || 'execute_command'
    stripToolCallEchoFromTextSegments(segments, toolName)
    const lastVisibleIdx = findLastVisibleSegmentIndex(segments)
    const lastSegment = lastVisibleIdx >= 0 ? segments[lastVisibleIdx] : undefined
    if (lastSegment && lastSegment.type === 'thinking' && typeof lastSegment.firstSeenAt === 'number' && typeof lastSegment.completedAt !== 'number') {
      segments[lastVisibleIdx] = { ...lastSegment, completedAt: Date.now() }
    }
    const toolUseId = event.id || event.tool_use_id || `tcu_${segments.length}`

    // 防御：如果同 tool_use_id 的 segment 已存在（极罕见——重复事件），noop。
    const existed = segments.some((s) => s.type === 'tool_call' && s.tool_use_id === toolUseId)
    if (existed) return updated

    // 参数仍在流式吐出、尚未真正开跑：先以冷静的 queued 占位（不抢跑转圈扫光），
    // 待后端 tool_call(stage 0) 或 tool_exec_started 到达再单调切入 calling，
    // 彻底消除「执行中 → 排队中 → 执行中」的反复闪烁。
    const toolCallItem: ToolCallItem = { name: event.name || '', input: {}, status: 'queued' }
    segments.push({
      id: segments.length,
      type: 'tool_call',
      agent_id: agentId,
      tool_name: event.name || '',
      arguments: {},
      input: {},
      tool_use_id: toolUseId,
      toolCall: toolCallItem,
      ...(event.concurrency_class ? { concurrency_class: event.concurrency_class } : {}),
      firstSeenAt: Date.now(),
    })
    const calls = [...(updated.toolCalls || [])]
    calls.push(toolCallItem)
    updated.toolCalls = calls
  } else if (event.type === 'tool_call') {
    const toolName = event.name || 'execute_command'
    stripToolCallEchoFromTextSegments(segments, toolName)
    const lastVisibleIdx = findLastVisibleSegmentIndex(segments)
    const lastSegment = lastVisibleIdx >= 0 ? segments[lastVisibleIdx] : undefined
    if (lastSegment && lastSegment.type === 'thinking' && typeof lastSegment.firstSeenAt === 'number' && typeof lastSegment.completedAt !== 'number') {
      segments[lastVisibleIdx] = { ...lastSegment, completedAt: Date.now() }
    }

    const toolUseId = event.id || event.tool_use_id || `tcu_${segments.length}`
    // 后端已按 stage_index 排好阶段：stage_index > 0 的工具须等前置串行段完成才开跑，
    // 入场先标 queued（排队中），待真实 tool_exec_started 到达再亮起执行态。
    const initialStatus: ToolCallItem['status'] =
      typeof event.stage_index === 'number' && event.stage_index > 0 ? 'queued' : 'calling'

    const metaPatch: Partial<ContentSegment> = {
      ...(event.concurrency_class ? { concurrency_class: event.concurrency_class } : {}),
      ...(typeof event.stage_index === 'number' ? { stage_index: event.stage_index } : {}),
      ...(event.stage_mode ? { stage_mode: event.stage_mode } : {}),
      ...(typeof event.stage_size === 'number' ? { stage_size: event.stage_size } : {}),
    }

    // P1：如果之前已收到 tool_call_started 创建过 segment（同 tool_use_id），
    // 就地覆盖 input/name 与后端权威调度元数据（不重置 firstSeenAt）。
    // ⚠️ 绝不能在此提前 return updated：segments 是浅拷贝副本，必须落到底部
    // `updated.segments = segments` 才能把 arguments / stage 元数据写回消息！
    const existedIndex = segments.findIndex(
      (s) => s.type === 'tool_call' && s.tool_use_id === toolUseId,
    )
    const now = Date.now()
    if (existedIndex >= 0) {
      const existed = segments[existedIndex]
      const preservedStatus: ToolCallItem['status'] =
        existed.toolCall?.status === 'done' || existed.toolCall?.status === 'error'
          ? existed.toolCall.status
          : typeof existed.execStartedAt === 'number'
            ? 'calling'
            : initialStatus
      const updatedToolCall: ToolCallItem = {
        ...(existed.toolCall || { name: '', status: preservedStatus }),
        name: event.name || existed.toolCall?.name || '',
        input: event.input,
        status: preservedStatus,
      }
      segments[existedIndex] = {
        ...existed,
        ...metaPatch,
        tool_name: event.name || existed.tool_name || '',
        arguments: event.input || {},
        input: event.input || {},
        ...(preservedStatus === 'calling' && typeof existed.execStartedAt !== 'number'
          ? { execStartedAt: now }
          : {}),
        toolCall: updatedToolCall,
      }
      const calls = [...(updated.toolCalls || [])]
      const callIdx = calls.findIndex((c) => c === existed.toolCall)
      if (callIdx >= 0) calls[callIdx] = updatedToolCall
      updated.toolCalls = calls
    } else {
      // 兼容老后端 / 未发 started 的路径：直接 push 一张新卡。
      const toolCallItem: ToolCallItem = { name: event.name || '', input: event.input, status: initialStatus }

      segments.push({
        id: segments.length,
        type: 'tool_call',
        agent_id: agentId,
        tool_name: event.name || '',
        arguments: event.input || {},
        input: event.input || {},
        tool_use_id: toolUseId,
        toolCall: toolCallItem,
        ...metaPatch,
        firstSeenAt: now,
        ...(initialStatus === 'calling' ? { execStartedAt: now } : {}),
      })

      const calls = [...(updated.toolCalls || [])]
      calls.push(toolCallItem)
      updated.toolCalls = calls
    }
  } else if (event.type === 'tool_exec_started') {
    // 后端 dispatch_batch 真正启动某个工具时发出：把排队态（queued）准确切为执行中（calling），
    // 并记录真实开跑时间戳 execStartedAt。
    const targetId = event.tool_use_id || event.id || ''
    const now = Date.now()
    let matchedIndex = -1
    if (targetId) {
      matchedIndex = segments.findIndex(
        (s) => s.type === 'tool_call' && s.tool_use_id === targetId,
      )
    }
    if (matchedIndex < 0 && event.name) {
      matchedIndex = segments.findIndex(
        (s) =>
          s.type === 'tool_call'
          && (s.toolCall?.status === 'queued' || s.toolCall?.status === 'calling')
          && (s.tool_name === event.name || s.toolCall?.name === event.name),
      )
    }
    if (matchedIndex >= 0) {
      const target = segments[matchedIndex]
      const alreadyFinished = target.toolCall?.status === 'done' || target.toolCall?.status === 'error'
      const nextStatus: ToolCallItem['status'] = alreadyFinished ? target.toolCall!.status : 'calling'
      const updatedToolCall: ToolCallItem = {
        ...(target.toolCall || { name: target.tool_name || event.name || '', status: nextStatus }),
        status: nextStatus,
      }
      segments[matchedIndex] = {
        ...target,
        ...(event.concurrency_class ? { concurrency_class: event.concurrency_class } : {}),
        ...(typeof event.stage_index === 'number' ? { stage_index: event.stage_index } : {}),
        ...(event.stage_mode ? { stage_mode: event.stage_mode } : {}),
        ...(typeof event.stage_size === 'number' ? { stage_size: event.stage_size } : {}),
        execStartedAt: target.execStartedAt ?? now,
        toolCall: updatedToolCall,
      }
      const calls = [...(updated.toolCalls || [])]
      const callIdx = calls.findIndex((c) => c === target.toolCall)
      if (callIdx >= 0) calls[callIdx] = updatedToolCall
      updated.toolCalls = calls
    }
  } else if (event.type === 'tool_result') {
    const now = Date.now()
    const resultStr = typeof event.result === 'string' ? event.result : JSON.stringify(event.result)
    const isErr = typeof event.is_error === 'boolean'
      ? event.is_error
      : (typeof resultStr === 'string' && /^(?:Error:|Tool execution failed:)/.test(resultStr.trimStart()))

    segments.push({
      id: segments.length,
      type: 'tool_result',
      agent_id: agentId,
      // name 必须塞：backend 持久化的 tool_result 段带 name，cache 不带会让
      // buildMessageSignature 漂移，触发 in-flight 累积。
      name: event.name || '',
      tool_use_id: event.tool_use_id || '',
      content: resultStr,
      result: event.result,
      ...(typeof event.duration_ms === 'number' ? { duration_ms: event.duration_ms } : {}),
      ...(typeof event.is_error === 'boolean' ? { is_error: event.is_error } : isErr ? { is_error: true } : {}),
      ...(event.concurrency_class ? { concurrency_class: event.concurrency_class } : {}),
      ...(typeof event.stage_index === 'number' ? { stage_index: event.stage_index } : {}),
      ...(event.stage_mode ? { stage_mode: event.stage_mode } : {}),
      ...(typeof event.stage_size === 'number' ? { stage_size: event.stage_size } : {}),
      completedAt: now,
    })

    // tool_call ↔ tool_result 配对：优先 tool_use_id 严格匹配；缺 id 时退化到 FIFO + name 匹配。
    // 同时兼容 queued 与 calling 两种未终态（防止快速工具或测试替身跳过 tool_exec_started）。
    const isPendingStatus = (st?: ToolCallItem['status']) => st === 'calling' || st === 'queued'
    let matchedSegIndex = -1
    if (event.tool_use_id) {
      for (let i = 0; i < segments.length - 1; i += 1) {
        const s = segments[i]
        if (
          s.type === 'tool_call'
          && isPendingStatus(s.toolCall?.status)
          && s.tool_use_id === event.tool_use_id
        ) {
          matchedSegIndex = i
          break
        }
      }
    }
    if (matchedSegIndex < 0) {
      for (let i = 0; i < segments.length - 1; i += 1) {
        const s = segments[i]
        if (s.type === 'tool_call' && isPendingStatus(s.toolCall?.status)) {
          if (!event.name || s.toolCall?.name === event.name) {
            matchedSegIndex = i
            break
          }
        }
      }
    }
    const finalStatus: ToolCallItem['status'] = isErr ? 'error' : 'done'
    if (matchedSegIndex >= 0) {
      const matched = segments[matchedSegIndex]
      const updatedToolCall: ToolCallItem = {
        ...matched.toolCall!,
        result: event.result,
        status: finalStatus,
      }
      segments[matchedSegIndex] = {
        ...matched,
        ...(typeof event.duration_ms === 'number' ? { duration_ms: event.duration_ms } : {}),
        ...(typeof event.is_error === 'boolean' ? { is_error: event.is_error } : isErr ? { is_error: true } : {}),
        ...(event.concurrency_class ? { concurrency_class: event.concurrency_class } : {}),
        ...(typeof event.stage_index === 'number' ? { stage_index: event.stage_index } : {}),
        ...(event.stage_mode ? { stage_mode: event.stage_mode } : {}),
        ...(typeof event.stage_size === 'number' ? { stage_size: event.stage_size } : {}),
        completedAt: now,
        toolCall: updatedToolCall,
      }
      const calls = [...(updated.toolCalls || [])]
      const byRef = calls.findIndex((c) => c === matched.toolCall)
      if (byRef >= 0) {
        calls[byRef] = updatedToolCall
      } else {
        for (let i = 0; i < calls.length; i += 1) {
          if (isPendingStatus(calls[i].status) && (!event.name || calls[i].name === event.name)) {
            calls[i] = { ...calls[i], result: event.result, status: finalStatus }
            break
          }
        }
      }
      updated.toolCalls = calls
    } else {
      const calls = [...(updated.toolCalls || [])]
      for (let i = 0; i < calls.length; i += 1) {
        if (isPendingStatus(calls[i].status) && (!event.name || calls[i].name === event.name)) {
          calls[i] = { ...calls[i], result: event.result, status: finalStatus }
          break
        }
      }
      updated.toolCalls = calls
    }
  } else if (event.type === 'tool_result_update') {
    // ask_user_question 阻塞等待的终态回写（2026-09-29）：按 tool_use_id 找到
    // 先前的 tool_result segment（awaiting 载荷）就地替换成 answered/timeout
    // 终态。不 push 新 segment，避免卡片重复渲染。
    // （toolCalls 摘要数组无 id 字段，status 已被首个 tool_result 置 done，无需动。）
    const updateId = event.tool_use_id || ''
    const resultStr = typeof event.result === 'string' ? event.result : JSON.stringify(event.result)
    for (let i = 0; i < segments.length; i += 1) {
      const s = segments[i]
      if (s.type === 'tool_result' && (s.tool_use_id || '') === updateId) {
        segments[i] = { ...s, content: resultStr, result: event.result }
        break
      }
    }
  } else if (event.type === 'system_notice') {
    segments.push({
      id: segments.length,
      type: 'system_notice',
      agent_id: agentId,
      kind: event.kind,
      content: event.content || '',
      payload: event.payload,
    })
  } else if (event.type === 'error') {
    segments.push({
      id: segments.length,
      type: 'text',
      content: formatChatStreamErrorMessage(event.error),
      agent_id: agentId,
    })
  }

  updated.segments = segments
  updated.content = extractTextFromSegments(segments)
  return updated
}
