import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import {
  type CollabMode,
  type SceneInfo,
  collabChat,
  type ContentSegment,
  type CollabChatEvent,
} from '../api/chat'
import type { ExecutionPermissionMode } from './chatInputModes'
import type { CollabBubble } from './CollabMessageItem'
import { createCollabSmoothDispatcher } from './collabSmoothStream'
import { COLLAB_UI_TEXT, formatCollabRequestErrorMessage } from './collabUiText'
import { buildUserMessageWithAttachments } from './userAttachmentFooter'
import { setAbortController, abortStream } from '../stores/collabStreamStore'

export interface CollabSendOverrides {
  mode?: CollabMode
  speakers?: string[]
  /** mode='lane' 时必填：写入对应泳道的 parallel_group_id */
  parallelGroupId?: string
  /** mode='lane' 时必填：写入对应泳道的角色 id */
  laneAgentId?: string
  /** 本轮随消息上传的附件绝对路径列表 */
  attachments?: string[]
  /** mode='lane' 时为 true 表示单列原地重试（不新增重复用户气泡） */
  retryLane?: boolean
}

interface UseCollabSubmitFlowParams {
  input: string
  isChatting: boolean
  scene?: SceneInfo
  /**
   * 用户在 SpeakerPicker 里指定的发言序列（粘性）。
   * 空数组 = 按 scene.turn_order 默认发言；非空 = 只让列表里的人按这个顺序发言。
   * 允许同 id 重复，由后端按顺序逐个跑。
   */
  speakers: string[]
  /** 当前会话的发言模式（粘性）：sequential=依次轮答 | parallel=并行盲答 */
  collabMode: CollabMode
  /** 纯净盲审开关：跳过角色历史记忆注入 */
  cleanBlind?: boolean
  /** 执行权限档位：readonly | confirm | auto */
  permissionMode?: ExecutionPermissionMode
  /** 并行盲答与泳道追问默认只读调研护栏 */
  blindReadOnlyGuard?: boolean
  /** 每泳道独立 Git Worktree 沙箱并跑开关 */
  worktreeSandbox?: boolean
  /** 当前 bucket key（CollabChat 计算）——所有 store 写入按这个 key 走 */
  sessionKey: string
  /** 读取流内 rekey 后的最新权威 key（可选，未传时退回 sessionKey） */
  getActiveSessionKey?: () => string
  /**
   * 已有 session 的稳定 id（用于 collab API 请求体）。
   * 新建场景未拿到 session_id 时为 undefined，sessionKey 会是临时 'scene::xxx'，
   * 流首事件 session_info 到达后由 handleCollabEvent 触发 rekey。
   */
  existingSessionId?: string
  userScrolledUpRef: MutableRefObject<boolean>
  createBubbleId: (prefix: string) => string
  setInput: Dispatch<SetStateAction<string>>
  setIsChatting: (key: string, value: boolean) => void
  appendBubble: (key: string, bubble: CollabBubble) => void
  updateBubbles: (key: string, updater: (bubbles: CollabBubble[]) => CollabBubble[]) => void
  buildTextSegment: (content: string, agentId?: string) => ContentSegment
  handleCollabEvent: (event: CollabChatEvent) => void
}

export function useCollabSubmitFlow({
  input,
  isChatting,
  scene,
  speakers,
  collabMode,
  cleanBlind = false,
  permissionMode = 'auto',
  blindReadOnlyGuard = true,
  worktreeSandbox = false,
  sessionKey,
  getActiveSessionKey,
  existingSessionId,
  userScrolledUpRef,
  createBubbleId,
  setInput,
  setIsChatting,
  appendBubble,
  updateBubbles,
  buildTextSegment,
  handleCollabEvent,
}: UseCollabSubmitFlowParams) {
  const resolveKey = useCallback(
    () => (getActiveSessionKey ? getActiveSessionKey() : sessionKey),
    [getActiveSessionKey, sessionKey],
  )

  /** 按给定文本发起一轮协作（支持单次覆盖 mode / speakers / attachments / retryLane） */
  const sendWithText = useCallback(async (rawText: string, overrides?: CollabSendOverrides) => {
    const message = rawText.trim()
    const effectiveAttachments = (overrides?.attachments || [])
      .map((p) => String(p || '').trim())
      .filter(Boolean)
    if ((!message && effectiveAttachments.length === 0) || isChatting) return

    const effectiveMode = overrides?.mode ?? collabMode
    const effectiveSpeakers = overrides?.speakers !== undefined ? overrides.speakers : speakers
    const effectiveParallelGroupId = effectiveMode === 'lane' ? overrides?.parallelGroupId : undefined
    const effectiveLaneAgentId = effectiveMode === 'lane' ? overrides?.laneAgentId : undefined
    const isRetryLane = effectiveMode === 'lane' && Boolean(overrides?.retryLane)
    const startKey = resolveKey()

    setIsChatting(startKey, true)
    userScrolledUpRef.current = false

    const controller = new AbortController()
    // 闭包捕获本次发送时的 key 作为 abort key——
    // 即使稍后 session_info 触发 rekey 把 bucket 迁到真实 session_id，
    // 我们也已通过 rekeyResources 把 controller 跟着迁过去了，
    // 后续 abortStream(realKey) 仍能 abort 这个 controller。
    setAbortController(startKey, controller)

    let optimisticUserBubbleId: string | null = null
    if (!isRetryLane) {
      optimisticUserBubbleId = createBubbleId('user')
      const optimisticBaseText = message || COLLAB_UI_TEXT.attachmentOnlyDefaultPrompt
      const optimisticContent = effectiveAttachments.length > 0
        ? buildUserMessageWithAttachments(optimisticBaseText, effectiveAttachments)
        : optimisticBaseText
      appendBubble(startKey, {
        id: optimisticUserBubbleId,
        agentId: '__user__',
        agentName: COLLAB_UI_TEXT.userName,
        avatar: COLLAB_UI_TEXT.userAvatar,
        content: optimisticContent,
        isStreaming: false,
        segments: [buildTextSegment(optimisticContent, '__user__')],
        chainExpanded: false,
        parallelGroupId: effectiveParallelGroupId,
        laneAgentId: effectiveLaneAgentId,
      })
    }

    let eventCount = 0
    const smoothDispatcher = createCollabSmoothDispatcher(handleCollabEvent)
    try {
      const effectiveReadOnlyBlind = Boolean(
        blindReadOnlyGuard && (effectiveMode === 'parallel' || effectiveMode === 'lane'),
      )
      const effectiveWorktreeSandbox = Boolean(
        worktreeSandbox && (effectiveMode === 'parallel' || effectiveMode === 'lane'),
      )
      const stream = collabChat(
        scene?.id || '',
        message,
        undefined,
        undefined,
        existingSessionId || undefined,
        controller.signal,
        effectiveSpeakers && effectiveSpeakers.length > 0 ? effectiveSpeakers : undefined,
        effectiveMode,
        effectiveParallelGroupId,
        cleanBlind,
        effectiveAttachments.length > 0 ? effectiveAttachments : undefined,
        isRetryLane || undefined,
        permissionMode,
        effectiveReadOnlyBlind || undefined,
        effectiveWorktreeSandbox || undefined,
      )

      for await (const event of stream) {
        eventCount += 1
        smoothDispatcher.push(event)
      }
      smoothDispatcher.flushAll()

      if (eventCount === 0) {
        appendBubble(resolveKey(), {
          id: createBubbleId('system-empty'),
          agentId: '__system__',
          agentName: COLLAB_UI_TEXT.systemName,
          avatar: COLLAB_UI_TEXT.systemAvatar,
          content: COLLAB_UI_TEXT.noReplyMessage,
          isStreaming: false,
          segments: [buildTextSegment(COLLAB_UI_TEXT.noReplyMessage, '__system__')],
          chainExpanded: false,
        })
      }
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        // 用户主动停止，静默
      } else if (eventCount > 0) {
        // 已经收到过事件 = 角色发言都已展示 → 流尾的 network error 属于
        // 服务端关连接 / 代理超时的良性抖动，不再向用户弹系统错误。
        console.warn('[CollabChat] 流结束后连接异常（已有回复，忽略）:', error)
      } else {
        // 独立泳道请求若在首帧前就失败（如 422 / 网络断开），撤回未送达后端的乐观追问气泡，
        // 避免泳道里残留“假追问”误导用户。
        const currentKey = resolveKey()
        if (effectiveMode === 'lane' && optimisticUserBubbleId) {
          const removeId = optimisticUserBubbleId
          updateBubbles(currentKey, (prev) => prev.filter((b) => b.id !== removeId))
        }
        const errorText = formatCollabRequestErrorMessage(error?.message)
        appendBubble(currentKey, {
          id: createBubbleId('system-error'),
          agentId: '__system__',
          agentName: COLLAB_UI_TEXT.systemName,
          avatar: COLLAB_UI_TEXT.systemAvatar,
          content: errorText,
          isStreaming: false,
          segments: [buildTextSegment(errorText, '__system__')],
          chainExpanded: false,
        })
      }
    } finally {
      smoothDispatcher.flushAll()
      smoothDispatcher.dispose()
      const finalKey = resolveKey()
      setIsChatting(finalKey, false)
      setAbortController(finalKey, null)
      if (finalKey !== startKey) {
        setAbortController(startKey, null)
      }
    }
  }, [
    appendBubble,
    blindReadOnlyGuard,
    buildTextSegment,
    cleanBlind,
    collabMode,
    createBubbleId,
    existingSessionId,
    handleCollabEvent,
    isChatting,
    permissionMode,
    resolveKey,
    speakers,
    scene,
    setIsChatting,
    updateBubbles,
    userScrolledUpRef,
    worktreeSandbox,
  ])

  const handleSend = useCallback(async () => {
    const message = input.trim()
    if (!message || isChatting) return
    setInput('')
    await sendWithText(message)
  }, [input, isChatting, sendWithText, setInput])

  const handleStop = useCallback(() => {
    const activeKey = resolveKey()
    abortStream(activeKey)
    setIsChatting(activeKey, false)
    updateBubbles(activeKey, (prev) => prev.map((bubble) => ({ ...bubble, isStreaming: false })))
  }, [resolveKey, setIsChatting, updateBubbles])

  return { handleSend, handleStop, sendWithText }
}
