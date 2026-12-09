import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import {
  ArrowLeft,
  ArrowUp,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Columns,
  Loader2,
  Maximize2,
  MessageSquareDiff,
  Minimize2,
  Pin,
  Rows,
  Sparkles,
  Wrench,
} from 'lucide-react'
import type { Agent, EditMessagePayload } from '../api/chat'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import type { AskUserAnswer } from './AskUserQuestionCard'
import type { AskStatesByAskId } from './runtimeBlocks'
import CollabMessageItem, { type CollabBubble } from './CollabMessageItem'
import { summarizeCollabToolsGrouped } from './collabRuntime'
import { formatCollabLanePlaceholder } from './collabUiText'

const PARALLEL_COL_ACCENTS = [
  '#b8956a', // 暖金
  '#4f8ff0', // 冰蓝
  '#8b74e8', // 柔紫
  '#2bb685', // 翡翠
  '#e68646', // 暖橘
  '#ec4899', // 玫红
  '#14b8a6', // 青碧
  '#6366f1', // 靛蓝
  '#eab308', // 琥珀
  '#ef4444', // 绯红
]

const PARALLEL_COL_STYLES: CSSProperties[] = PARALLEL_COL_ACCENTS.map((accent) => ({
  ['--collab-accent' as string]: accent,
  ['--collab-accent-soft' as string]: `${accent}12`,
  ['--collab-accent-soft-strong' as string]: `${accent}0d`,
  ['--collab-accent-border' as string]: `${accent}30`,
  ['--collab-accent-border-soft' as string]: `${accent}24`,
  ['--collab-stream-caret' as string]: accent,
}))

/** 达到该泳道数即自动切换「顶部导航条 + 横向看板滑轨 + 钉选对比」视图 */
const MANY_LANES_THRESHOLD = 4

interface ParallelLane {
  agentId: string
  agentName: string
  avatar: string
  avatarUrl?: string
  turns: CollabBubble[]
  agentTurnCount: number
  totalTools: number
  activeCallingLabel: string | null
  isStreaming: boolean
  originalIndex: number
}

interface CollabParallelDeckProps {
  groupId: string
  bubbles: CollabBubble[]
  agents: Agent[]
  /** 是否为当前尚未合流的活跃波次：true 显示各列轻量追问框与底部收敛条；false 封口为已合流只读对照记录 */
  isActiveWave: boolean
  isChatting: boolean
  sceneEnded: boolean
  copiedBubbleId: string | null
  onCopy: (bubble: CollabBubble) => void
  onToggleChain: (bubbleId: string) => void
  /** 在某一列泳道内直接发送独立追问（仅该角色可见，不污染其他列） */
  onLaneSend: (groupId: string, agentId: string, message: string) => void
  /** 一键让某列 0 工具角色在自己的独立泳道内动手查证 */
  onLaneToolVerify: (groupId: string, agentId: string) => void
  askStatesByAskId?: AskStatesByAskId
  onSubmitAskAnswer?: (
    askId: string,
    toolUseId: string | undefined,
    answers: AskUserAnswer[],
  ) => Promise<void> | void
  onEditSave?: (sessionMessageIndex: number, payload: EditMessagePayload) => Promise<void> | void
  onDelete?: (bubble: CollabBubble) => Promise<void> | void
  onSynthesize: (agentId: string) => void
  onCritique: (agentIds: string[]) => void
}

/**
 * 并行盲答多泳道独立支线卡片组。
 *
 * - 2～3 人：并列网格 + 正文区 max-height 列内独立滚动（短回答紧凑无留白，长回答不顶飞底部合流栏）；
 * - 4～10+ 人：顶部全员状态导航条 + 横向看板滑轨（固定舒适列宽不挤压文字）+ 钉选任意 2～3 人并列精比；
 * - 任意单列顶栏支持一键「聚焦放大」全宽精读全文，且保持独立泳道追问可用。
 */
function CollabParallelDeck({
  groupId,
  bubbles,
  agents,
  isActiveWave,
  isChatting,
  sceneEnded,
  copiedBubbleId,
  onCopy,
  onToggleChain,
  onLaneSend,
  onLaneToolVerify,
  askStatesByAskId,
  onSubmitAskAnswer,
  onEditSave,
  onDelete,
  onSynthesize,
  onCritique,
}: CollabParallelDeckProps) {
  const [stacked, setStacked] = useState(false)
  const [focusedAgentId, setFocusedAgentId] = useState<string | null>(null)
  const [pinnedAgentIds, setPinnedAgentIds] = useState<string[]>([])
  const [comparePinnedOnly, setComparePinnedOnly] = useState(false)
  const [highlightedAgentId, setHighlightedAgentId] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  const railRef = useRef<HTMLDivElement>(null)
  const colRefs = useRef<Record<string, HTMLDivElement | null>>({})
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
  }, [])

  const lanes = useMemo<ParallelLane[]>(() => {
    const order: string[] = []
    const byAgent = new Map<string, ParallelLane>()

    for (const bubble of bubbles) {
      const ownerId = bubble.agentId === '__user__'
        ? (bubble.laneAgentId || '')
        : (bubble.laneAgentId || bubble.agentId)
      if (!ownerId || ownerId === '__system__') continue

      let lane = byAgent.get(ownerId)
      if (!lane) {
        const agentMeta = agents.find((a) => a.id === ownerId)
        lane = {
          agentId: ownerId,
          agentName: agentMeta?.name || (bubble.agentId !== '__user__' ? bubble.agentName : ownerId),
          avatar: agentMeta?.avatar ?? (bubble.agentId !== '__user__' ? bubble.avatar : ''),
          avatarUrl: agentMeta?.avatar_url ?? (bubble.agentId !== '__user__' ? bubble.avatarUrl : undefined),
          turns: [],
          agentTurnCount: 0,
          totalTools: 0,
          activeCallingLabel: null,
          isStreaming: false,
          originalIndex: order.length,
        }
        order.push(ownerId)
        byAgent.set(ownerId, lane)
      }

      lane.turns.push(bubble)
      if (bubble.agentId !== '__user__') {
        lane.agentTurnCount += 1
        if (bubble.isStreaming) lane.isStreaming = true
        const summary = summarizeCollabToolsGrouped(bubble.segments)
        lane.totalTools += summary.total
        if (summary.callingLabels.length > 0) {
          lane.activeCallingLabel = summary.callingLabels[0]
        }
      }
    }

    return order.map((id) => byAgent.get(id)!)
  }, [agents, bubbles])

  // 若聚焦或钉选的角色已不存在，自动清理防 stale
  const activeFocusedId = focusedAgentId && lanes.some((l) => l.agentId === focusedAgentId)
    ? focusedAgentId
    : null
  const validPinnedIds = useMemo(
    () => pinnedAgentIds.filter((id) => lanes.some((l) => l.agentId === id)),
    [lanes, pinnedAgentIds],
  )
  const effectiveComparePinnedOnly = comparePinnedOnly && validPinnedIds.length > 0

  const totalLanes = lanes.length
  const isManyLanes = totalLanes >= MANY_LANES_THRESHOLD
  const streamingLanes = lanes.filter((l) => l.isStreaming).length
  const doneLanes = totalLanes - streamingLanes
  const allFinished = totalLanes > 0 && streamingLanes === 0
  const laneAgentIds = lanes.map((l) => l.agentId)
  const canInteractLanes = isActiveWave && !sceneEnded
  const canConverge = isActiveWave && allFinished && !isChatting && !sceneEnded && laneAgentIds.length >= 2

  // 计算当前展示的泳道列表：
  // 1) 聚焦模式：仅展示聚焦的那 1 条泳道（全宽无高度封顶）；
  // 2) 4+ 人模式：钉选的泳道自动浮到最左侧方便相邻比对；开启「仅对比已钉选」时只展示已钉选列。
  const displayedLanes = useMemo(() => {
    if (activeFocusedId) {
      return lanes.filter((l) => l.agentId === activeFocusedId)
    }
    if (!isManyLanes) return lanes
    if (validPinnedIds.length === 0) return lanes

    const pinnedSet = new Set(validPinnedIds)
    const pinned = validPinnedIds
      .map((id) => lanes.find((l) => l.agentId === id))
      .filter((l): l is ParallelLane => Boolean(l))
    if (effectiveComparePinnedOnly) return pinned
    const rest = lanes.filter((l) => !pinnedSet.has(l.agentId))
    return [...pinned, ...rest]
  }, [activeFocusedId, effectiveComparePinnedOnly, isManyLanes, lanes, validPinnedIds])

  const useHorizontalRail = !activeFocusedId
    && !stacked
    && isManyLanes
    && (!effectiveComparePinnedOnly || displayedLanes.length >= MANY_LANES_THRESHOLD)
  const colCount = Math.min(Math.max(displayedLanes.length, 1), 3)

  const handleDraftChange = (agentId: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [agentId]: value }))
  }

  const handleSubmitLane = (agentId: string) => {
    if (!canInteractLanes || isChatting) return
    const text = (drafts[agentId] || '').trim()
    if (!text) return
    setDrafts((prev) => ({ ...prev, [agentId]: '' }))
    onLaneSend(groupId, agentId, text)
  }

  const handleLaneKeyDown = (agentId: string, event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      handleSubmitLane(agentId)
    }
  }

  const handleTogglePin = (agentId: string) => {
    setPinnedAgentIds((prev) => {
      if (prev.includes(agentId)) {
        const next = prev.filter((id) => id !== agentId)
        if (next.length === 0) setComparePinnedOnly(false)
        return next
      }
      return [...prev, agentId]
    })
  }

  const handleJumpToLane = (agentId: string) => {
    if (activeFocusedId) {
      setFocusedAgentId(agentId)
      return
    }
    if (effectiveComparePinnedOnly && !validPinnedIds.includes(agentId)) {
      setComparePinnedOnly(false)
    }
    setHighlightedAgentId(agentId)
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current)
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedAgentId(null)
    }, 1200)

    const target = colRefs.current[agentId]
    const rail = railRef.current
    if (target && rail && useHorizontalRail) {
      // 仅横向平滑滑动轨道把目标列居中，不触发外层聊天容器纵向跳动，避免把顶部导航条顶出视野
      const railRect = rail.getBoundingClientRect()
      const targetRect = target.getBoundingClientRect()
      const deltaLeft = targetRect.left - railRect.left - (rail.clientWidth - targetRect.width) / 2
      const nextScrollLeft = Math.max(0, rail.scrollLeft + deltaLeft)
      if (typeof rail.scrollTo === 'function') {
        rail.scrollTo({ left: nextScrollLeft, behavior: 'smooth' })
      } else {
        rail.scrollLeft = nextScrollLeft
      }
    }
  }

  const handlePanRail = (direction: -1 | 1) => {
    const el = railRef.current
    if (!el || typeof el.scrollBy !== 'function') return
    el.scrollBy({ left: direction * 380, behavior: 'smooth' })
  }

  const layoutModeAttr = activeFocusedId
    ? 'focused'
    : stacked
    ? 'stacked'
    : useHorizontalRail
    ? 'rail'
    : 'grid'

  return (
    <section
      className={`collab-parallel-deck${stacked ? ' is-stacked' : ''}${isActiveWave ? ' is-active-wave' : ' is-merged-wave'}${activeFocusedId ? ' is-focused-mode' : ''}`}
      data-parallel-group={groupId}
      data-wave-state={isActiveWave ? 'active' : 'merged'}
      data-layout-mode={layoutModeAttr}
      aria-label={`并行盲答，共 ${totalLanes} 条独立支线`}
    >
      <header className="collab-parallel-header">
        <div className="collab-parallel-header-left">
          <span className="collab-parallel-eyebrow">
            <span
              className={`collab-parallel-dot${!allFinished ? ' is-live' : !isActiveWave ? ' is-merged' : ''}`}
              aria-hidden
            />
            <span className="collab-parallel-eyebrow-title">并行盲答</span>
          </span>
          <span className="collab-parallel-sep" aria-hidden>·</span>
          <span className="collab-parallel-meta">
            {totalLanes} 条独立支线
          </span>
          {!allFinished ? (
            <span className="collab-parallel-status is-live">
              {streamingLanes === 1 && lanes.some((l) => l.agentTurnCount > 1 && l.isStreaming)
                ? '支线追问中'
                : `同步作答中 ${doneLanes}/${totalLanes}`}
            </span>
          ) : !isActiveWave ? (
            <span className="collab-parallel-status is-merged">
              <CheckCircle2 size={11} />
              <span>已合流</span>
            </span>
          ) : null}
        </div>

        <div className="collab-parallel-header-right">
          {activeFocusedId ? (
            <button
              type="button"
              className="collab-parallel-layout-btn is-back"
              onClick={() => setFocusedAgentId(null)}
              title="退出单列聚焦，返回多列对比"
            >
              <ArrowLeft size={12.5} />
              <span>返回全部 {totalLanes} 条支线</span>
            </button>
          ) : (
            <button
              type="button"
              className="collab-parallel-layout-btn"
              onClick={() => setStacked((prev) => !prev)}
              title={stacked ? '切换为并列对比视图' : '切换为纵向展开视图'}
              aria-label={stacked ? '切换为并列对比视图' : '切换为纵向展开视图'}
            >
              {stacked ? <Columns size={12.5} /> : <Rows size={12.5} />}
              <span>{stacked ? '并列对比' : '纵向展开'}</span>
            </button>
          )}
        </div>
      </header>

      {/* ── 聚焦模式顶部快捷切换条（全宽阅读时一键切到其他角色） ── */}
      {activeFocusedId && totalLanes >= 2 && (
        <div className="collab-lane-dock is-focus-bar" role="tablist" aria-label="切换聚焦角色">
          <div className="collab-lane-dock-list">
            {lanes.map((lane) => {
              const isSelected = lane.agentId === activeFocusedId
              const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
              return (
                <button
                  key={lane.agentId}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`collab-dock-chip${isSelected ? ' is-selected' : ''}`}
                  onClick={() => setFocusedAgentId(lane.agentId)}
                >
                  <span className="collab-dock-avatar">
                    <AgentAvatar
                      name={lane.agentName}
                      src={getAvatarSrc(avatarEntity)}
                      avatar={getAvatarFallback(avatarEntity, lane.avatar || '')}
                      fallbackAvatar="AI"
                      imageClassName="collab-avatar-img"
                      plainClassName="collab-avatar-fallback"
                    />
                  </span>
                  <span className="collab-dock-name">{lane.agentName}</span>
                  {lane.isStreaming ? (
                    <span className="collab-dock-dot is-live" aria-hidden />
                  ) : lane.totalTools > 0 ? (
                    <span className="collab-dock-tools">{lane.totalTools}</span>
                  ) : null}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* ── 4+ 人泳道导航与钉选对比栏 ── */}
      {!activeFocusedId && !stacked && isManyLanes && (
        <div className="collab-lane-dock" role="navigation" aria-label="多角色泳道导航">
          <div className="collab-lane-dock-list">
            {lanes.map((lane) => {
              const isPinned = validPinnedIds.includes(lane.agentId)
              const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
              return (
                <div
                  key={lane.agentId}
                  className={`collab-dock-chip-wrap${isPinned ? ' is-pinned' : ''}`}
                >
                  <button
                    type="button"
                    className="collab-dock-chip"
                    onClick={() => handleJumpToLane(lane.agentId)}
                    title={`定位到 ${lane.agentName} 的独立支线`}
                  >
                    <span className="collab-dock-avatar">
                      <AgentAvatar
                        name={lane.agentName}
                        src={getAvatarSrc(avatarEntity)}
                        avatar={getAvatarFallback(avatarEntity, lane.avatar || '')}
                        fallbackAvatar="AI"
                        imageClassName="collab-avatar-img"
                        plainClassName="collab-avatar-fallback"
                      />
                    </span>
                    <span className="collab-dock-name">{lane.agentName}</span>
                    {lane.isStreaming ? (
                      <span className="collab-dock-dot is-live" aria-hidden />
                    ) : (
                      <span className="collab-dock-dot is-done" aria-hidden />
                    )}
                    {lane.totalTools > 0 && (
                      <span className="collab-dock-tools" title={`已调用 ${lane.totalTools} 次工具`}>
                        {lane.totalTools}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`collab-dock-pin-btn${isPinned ? ' is-active' : ''}`}
                    onClick={() => handleTogglePin(lane.agentId)}
                    aria-pressed={isPinned}
                    title={isPinned ? `取消钉选 ${lane.agentName}` : `钉选 ${lane.agentName} 到最左方便并列对比`}
                    aria-label={isPinned ? `取消钉选 ${lane.agentName}` : `钉选 ${lane.agentName}`}
                  >
                    <Pin size={10.5} />
                  </button>
                </div>
              )
            })}
          </div>

          <div className="collab-lane-dock-controls">
            {validPinnedIds.length > 0 && (
              <button
                type="button"
                className={`collab-dock-filter-btn${effectiveComparePinnedOnly ? ' is-active' : ''}`}
                onClick={() => setComparePinnedOnly((prev) => !prev)}
                title={effectiveComparePinnedOnly ? '恢复显示全部泳道' : '隐藏未钉选列，专注对比已钉选角色'}
              >
                {effectiveComparePinnedOnly
                  ? `显示全部 (${totalLanes})`
                  : `仅对比已钉选 (${validPinnedIds.length})`}
              </button>
            )}
            {useHorizontalRail && (
              <div className="collab-rail-pan-group">
                <button
                  type="button"
                  className="collab-rail-pan-btn"
                  onClick={() => handlePanRail(-1)}
                  title="向左滚动泳道"
                  aria-label="向左滚动泳道"
                >
                  <ChevronLeft size={13.5} />
                </button>
                <button
                  type="button"
                  className="collab-rail-pan-btn"
                  onClick={() => handlePanRail(1)}
                  title="向右滚动泳道"
                  aria-label="向右滚动泳道"
                >
                  <ChevronRight size={13.5} />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      <div
        ref={railRef}
        className={
          useHorizontalRail
            ? 'collab-parallel-rail'
            : `collab-parallel-grid${stacked ? ' is-stacked' : ''}${activeFocusedId ? ' is-focused' : ''}`
        }
        data-cols={activeFocusedId ? 1 : colCount}
      >
        {displayedLanes.map((lane) => {
          const draft = drafts[lane.agentId] || ''
          const avatarEntity = { avatar: lane.avatar, avatar_url: lane.avatarUrl }
          const isFocused = activeFocusedId === lane.agentId
          const isPinned = validPinnedIds.includes(lane.agentId)
          const isHighlighted = highlightedAgentId === lane.agentId
          const showVerifyChip = canInteractLanes
            && lane.totalTools === 0
            && !lane.isStreaming
            && !isChatting
          const capHeight = !isFocused && !stacked

          return (
            <div
              key={lane.agentId}
              ref={(node) => {
                colRefs.current[lane.agentId] = node
              }}
              className={`collab-parallel-col${useHorizontalRail ? ' is-rail-col' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
              data-lane-agent={lane.agentId}
              style={PARALLEL_COL_STYLES[lane.originalIndex % PARALLEL_COL_STYLES.length]}
            >
              <div className={`collab-lane-card${isFocused ? ' is-focused' : ''}`}>
                <div className="collab-lane-header">
                  <div className="collab-compact-identity">
                    <span className="collab-compact-avatar">
                      <AgentAvatar
                        name={lane.agentName}
                        src={getAvatarSrc(avatarEntity)}
                        avatar={getAvatarFallback(avatarEntity, lane.avatar || '')}
                        fallbackAvatar="AI"
                        imageClassName="collab-avatar-img"
                        plainClassName="collab-avatar-fallback"
                      />
                    </span>
                    <span className="collab-compact-name" title={lane.agentName}>
                      {lane.agentName}
                    </span>
                    {lane.agentTurnCount > 1 && (
                      <span className="collab-lane-turn-badge">{lane.agentTurnCount} 轮</span>
                    )}
                    {isManyLanes && isPinned && !isFocused && (
                      <span className="collab-lane-pin-tag" title="已钉选">
                        <Pin size={10} />
                      </span>
                    )}
                  </div>

                  <div className="collab-compact-header-right">
                    {lane.isStreaming ? (
                      lane.activeCallingLabel ? (
                        <span className="collab-live-tool-pill">
                          <span className="collab-live-dot" aria-hidden />
                          <span>{lane.activeCallingLabel}中…</span>
                        </span>
                      ) : (
                        <Loader2 size={12} className="animate-spin collab-stream-loader" />
                      )
                    ) : (
                      lane.totalTools > 0 && (
                        <span className="collab-compact-meta-badge">
                          已调 {lane.totalTools} 次工具
                        </span>
                      )
                    )}
                    <button
                      type="button"
                      className={`collab-lane-focus-btn${isFocused ? ' is-active' : ''}`}
                      onClick={() => setFocusedAgentId(isFocused ? null : lane.agentId)}
                      title={isFocused ? '退出放大，恢复多列对比' : `全宽展开精读 ${lane.agentName} 的回复`}
                      aria-label={isFocused ? '退出放大' : `放大查看 ${lane.agentName}`}
                    >
                      {isFocused ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
                    </button>
                  </div>
                </div>

                <div className={`collab-lane-turns${capHeight ? ' is-capped' : ''}`}>
                  {lane.turns.map((bubble, turnIdx) => (
                    <CollabMessageItem
                      key={bubble.id || `${lane.agentId}-${turnIdx}`}
                      bubble={bubble}
                      agents={agents}
                      isMe={bubble.agentId === '__user__'}
                      isSystem={false}
                      embeddedInLane
                      copied={copiedBubbleId === bubble.id}
                      onCopy={onCopy}
                      onToggleChain={onToggleChain}
                      askStatesByAskId={askStatesByAskId}
                      onSubmitAskAnswer={onSubmitAskAnswer}
                      onEditSave={onEditSave}
                      onDelete={onDelete}
                      busy={isChatting}
                    />
                  ))}
                </div>

                {canInteractLanes && (
                  <div className="collab-lane-footer">
                    {showVerifyChip && (
                      <div className="collab-lane-quick-row">
                        <button
                          type="button"
                          className="collab-card-action-btn is-verify"
                          onClick={() => onLaneToolVerify(groupId, lane.agentId)}
                          disabled={isChatting}
                          title={`让 ${lane.agentName} 在本条独立支线内直接调用工具实地查证（互不见其他列）`}
                        >
                          <Wrench size={12} />
                          <span>动手查证</span>
                        </button>
                      </div>
                    )}
                    <div className="collab-lane-composer">
                      <textarea
                        rows={1}
                        value={draft}
                        onChange={(event) => handleDraftChange(lane.agentId, event.target.value)}
                        onKeyDown={(event) => handleLaneKeyDown(lane.agentId, event)}
                        placeholder={formatCollabLanePlaceholder(lane.agentName)}
                        disabled={isChatting}
                        className="collab-lane-input"
                        aria-label={`向 ${lane.agentName} 单独追问`}
                      />
                      <button
                        type="button"
                        className="collab-lane-send-btn"
                        onClick={() => handleSubmitLane(lane.agentId)}
                        disabled={isChatting || !draft.trim()}
                        title={`发送给 ${lane.agentName}（独立支线）`}
                        aria-label={`发送给 ${lane.agentName}`}
                      >
                        <ArrowUp size={13.5} strokeWidth={2.4} />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {canConverge && (
        <footer className="collab-parallel-footer">
          <div className="collab-parallel-footer-group">
            <span className="collab-parallel-footer-label">
              <Sparkles size={12} />
              <span>合流收尾</span>
            </span>
            <div className="collab-parallel-synth-picks">
              {laneAgentIds.map((aid) => {
                const name = agents.find((a) => a.id === aid)?.name || aid
                return (
                  <button
                    key={aid}
                    type="button"
                    className="collab-parallel-action-btn"
                    onClick={() => onSynthesize(aid)}
                    title={`合流上方独立支线，让 ${name} 综合双方全部调研并给出最终建议`}
                  >
                    让 {name} 汇总
                  </button>
                )
              })}
            </div>
          </div>

          <button
            type="button"
            className="collab-parallel-action-btn is-critique"
            onClick={() => onCritique(laneAgentIds)}
            title="合流上方独立支线，让双方互见彼此全部调研后互相点评与挑刺"
          >
            <MessageSquareDiff size={12.5} />
            <span>互相点评</span>
          </button>
        </footer>
      )}
    </section>
  )
}

export default memo(CollabParallelDeck)
