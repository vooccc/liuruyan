import '../styles/collabViews.css'
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Columns, EyeOff, FolderGit2, Loader2, Sparkles, UsersRound, X } from 'lucide-react'
import {
  createScene,
  generateSessionCouncilBrief,
  getPeerImpressions,
  getSessionWorkspace,
  type Agent,
  type CollabRoleAssignment,
  type Message as ChatMessage,
  type PeerImpressionItem,
  type SceneInfo,
  type Session,
} from '../api/chat'
import { useCollabStreamStore } from '../stores/collabStreamStore'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { buildChatToCouncilBrief, type CouncilBriefScope } from './collabHandoff'
import {
  buildDefaultRoleAssignments,
  COLLAB_PLAYBOOKS,
  getCollabPlaybook,
  type CollabPlaybookId,
} from './collabPlaybooks'

const PEER_STAGE_RANK: Record<string, number> = {
  close: 3,
  familiar: 2,
  acquaintance: 1,
  stranger: 0,
}

interface ChatToCouncilModalProps {
  open: boolean
  onClose: () => void
  agents: Agent[]
  currentAgentId: string | null
  currentSession: Session | null
  messages: ChatMessage[]
  onLaunched: (scene: SceneInfo, sessionId?: string, title?: string) => void
}

export default function ChatToCouncilModal({
  open,
  onClose,
  agents,
  currentAgentId,
  currentSession,
  messages,
  onLaunched,
}: ChatToCouncilModalProps) {
  const currentAgent = useMemo(
    () => agents.find((a) => a.id === (currentSession?.agent_id || currentAgentId || '')) || agents[0] || null,
    [agents, currentAgentId, currentSession?.agent_id],
  )

  const [title, setTitle] = useState('')
  const [playbookId, setPlaybookId] = useState<CollabPlaybookId>('arch_review')
  const [selectedAgents, setSelectedAgents] = useState<string[]>([])
  const [roleAssignments, setRoleAssignments] = useState<Record<string, CollabRoleAssignment>>({})
  const [brief, setBrief] = useState('')
  const [briefScope, setBriefScope] = useState<CouncilBriefScope>('recent3')
  const [aiBriefCache, setAiBriefCache] = useState<{ brief: string; turnsCovered: number; usedLlm: boolean } | null>(null)
  const [aiBriefLoading, setAiBriefLoading] = useState(false)
  const [aiBriefHint, setAiBriefHint] = useState('')
  const [peerMap, setPeerMap] = useState<Record<string, PeerImpressionItem>>({})
  const [focusedPeerId, setFocusedPeerId] = useState<string | null>(null)
  const [workspacePath, setWorkspacePath] = useState<string | null>(null)
  const [parallelMode, setParallelMode] = useState(true)
  const [cleanBlind, setCleanBlind] = useState(true)
  const [autoSend, setAutoSend] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    const baseTitle = currentSession?.title?.trim()
    setTitle(baseTitle ? `${baseTitle} · 评审` : '多视角方案评审')

    // 预选当前单聊角色；若不足 2 人，帮用户保持当前角色选中以便快速再勾 1~N 位伙伴
    const initialIds: string[] = []
    if (currentAgent?.id) initialIds.push(currentAgent.id)
    setPlaybookId('arch_review')
    setSelectedAgents(initialIds)
    setRoleAssignments(buildDefaultRoleAssignments('arch_review', initialIds))

    setBriefScope('recent3')
    setAiBriefCache(null)
    setAiBriefLoading(false)
    setAiBriefHint('')
    setBrief(buildChatToCouncilBrief({
      messages,
      sessionTitle: currentSession?.title,
      currentAgentName: currentAgent?.name,
      scope: 'recent3',
    }))
    setParallelMode(true)
    setCleanBlind(true)
    setAutoSend(true)
    setError('')
    setFocusedPeerId(null)

    let cancelled = false
    const sid = currentSession?.id
    if (sid) {
      getSessionWorkspace(sid)
        .then((res) => {
          if (!cancelled) setWorkspacePath(res.workspace_path || null)
        })
        .catch(() => {
          if (!cancelled) setWorkspacePath(null)
        })
    } else {
      setWorkspacePath(null)
    }

    // 读取当前主聊角色眼中的伙伴印象（仅已结识，毫秒级），反哺选人排序与擅长标签
    if (currentAgent?.id) {
      getPeerImpressions(currentAgent.id, false)
        .then((res) => {
          if (cancelled) return
          const map: Record<string, PeerImpressionItem> = {}
          for (const item of res.peers || []) {
            if (item.peer_id && item.stage !== 'stranger') {
              map[item.peer_id] = item
            }
          }
          setPeerMap(map)
        })
        .catch(() => {
          if (!cancelled) setPeerMap({})
        })
    } else {
      setPeerMap({})
    }

    return () => {
      cancelled = true
    }
  }, [open, currentSession?.id, currentSession?.title, currentAgent?.id, currentAgent?.name, messages])

  // 按「当前主聊角色 → 熟悉度高/共事次数多 → 其余角色」自然排序，让磨合好的默契搭档触手可及
  const sortedAgents = useMemo(() => {
    const curId = currentAgent?.id || ''
    return [...agents].sort((a, b) => {
      if (a.id === curId && b.id !== curId) return -1
      if (b.id === curId && a.id !== curId) return 1
      const pa = peerMap[a.id]
      const pb = peerMap[b.id]
      const ra = pa ? (PEER_STAGE_RANK[pa.stage] ?? 0) : 0
      const rb = pb ? (PEER_STAGE_RANK[pb.stage] ?? 0) : 0
      if (ra !== rb) return rb - ra
      const ca = pa?.co_sessions ?? 0
      const cb = pb?.co_sessions ?? 0
      if (ca !== cb) return cb - ca
      return 0
    })
  }, [agents, currentAgent?.id, peerMap])

  const activePeerPreview = useMemo(() => {
    if (focusedPeerId && peerMap[focusedPeerId]) return peerMap[focusedPeerId]
    for (let i = selectedAgents.length - 1; i >= 0; i -= 1) {
      const id = selectedAgents[i]
      if (id !== currentAgent?.id && peerMap[id]) return peerMap[id]
    }
    return null
  }, [focusedPeerId, peerMap, selectedAgents, currentAgent?.id])

  const handleSwitchBriefScope = async (nextScope: CouncilBriefScope) => {
    if (aiBriefLoading) return
    setBriefScope(nextScope)
    setError('')
    if (nextScope === 'recent3' || nextScope === 'latest1') {
      setAiBriefHint('')
      setBrief(buildChatToCouncilBrief({
        messages,
        sessionTitle: currentSession?.title,
        currentAgentName: currentAgent?.name,
        scope: nextScope,
      }))
      return
    }
    if (aiBriefCache) {
      setBrief(aiBriefCache.brief)
      setAiBriefHint(
        aiBriefCache.usedLlm
          ? `已由 ${currentAgent?.name || '当前角色'} 提炼整场 ${aiBriefCache.turnsCovered} 条对话`
          : `已按整场 ${aiBriefCache.turnsCovered} 条对话生成要点`,
      )
      return
    }
    if (!currentSession?.id) {
      setAiBriefHint('当前尚无持久化会话，已回退至最近 3 轮')
      setBriefScope('recent3')
      return
    }
    setAiBriefLoading(true)
    setAiBriefHint('')
    try {
      const pb = getCollabPlaybook(playbookId)
      const res = await generateSessionCouncilBrief(currentSession.id, pb.label)
      setAiBriefCache({
        brief: res.brief,
        turnsCovered: res.turns_covered,
        usedLlm: res.used_llm,
      })
      setBrief(res.brief)
      setAiBriefHint(
        res.used_llm
          ? `已由 ${currentAgent?.name || '当前角色'} 提炼整场 ${res.turns_covered} 条对话`
          : `已按整场 ${res.turns_covered} 条对话生成要点（模型回退）`,
      )
    } catch (err: any) {
      setError(err?.message || 'AI 提炼整场会话失败，请重试或切换本地截取')
    } finally {
      setAiBriefLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose, submitting])

  if (!open) return null

  const handleSelectPlaybook = (nextId: CollabPlaybookId) => {
    const def = getCollabPlaybook(nextId)
    setPlaybookId(nextId)
    setParallelMode(def.defaultMode === 'parallel')
    setCleanBlind(def.defaultCleanBlind)
    setRoleAssignments(buildDefaultRoleAssignments(nextId, selectedAgents))
  }

  const toggleAgent = (agentId: string) => {
    setSelectedAgents((prev) => {
      const next = prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]
      setRoleAssignments(buildDefaultRoleAssignments(playbookId, next))
      return next
    })
    setError('')
  }

  const handleLaunch = async () => {
    if (selectedAgents.length < 2) {
      setError('请至少选择 2 位参与评审的角色')
      return
    }
    const cleanPrompt = brief.trim()
    if (autoSend && !cleanPrompt) {
      setError('请填写要带入议事厅评审的议题内容')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const cleanTitle = title.trim() || undefined
      const playbookDef = getCollabPlaybook(playbookId)
      const result = await createScene({
        scene_type: 'free',
        participants: selectedAgents,
        title: cleanTitle,
        trigger: cleanTitle || `${playbookDef.label} · 来自单聊评审`,
        workspace_path: workspacePath,
        source_session_id: currentSession?.id || null,
        source_agent_id: currentAgent?.id || null,
        source_session_title: currentSession?.title || null,
        playbook_id: playbookId !== 'free' ? playbookDef.id : null,
        playbook_label: playbookId !== 'free' ? playbookDef.label : null,
        playbook_instruction: playbookDef.instruction || null,
        role_assignments: Object.keys(roleAssignments).length > 0 ? roleAssignments : null,
        force: true,
      })

      const targetKey = result.session_id || `scene::${result.scene.id}`
      const store = useCollabStreamStore.getState()
      store.ensureBucket(targetKey)
      store.setCollabMode(targetKey, parallelMode ? 'parallel' : 'sequential')
      store.setCleanBlind(targetKey, cleanBlind)
      store.setBlindReadOnlyGuard(targetKey, true)
      if (currentSession?.id) {
        store.setSourceHandoff(targetKey, {
          sessionId: currentSession.id,
          agentId: currentAgent?.id,
          sessionTitle: currentSession.title,
        })
      }
      if (cleanPrompt) {
        store.setPendingAutoLaunch(targetKey, {
          prompt: cleanPrompt,
          mode: parallelMode ? 'parallel' : 'sequential',
          cleanBlind,
          autoSend,
        })
      }

      onClose()
      onLaunched(result.scene, result.session_id, cleanTitle || result.scene.title)
    } catch (err: any) {
      setError(err?.message || '发起议事厅评审失败')
    } finally {
      setSubmitting(false)
    }
  }

  return createPortal(
    <div
      className="council-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="拉上会评审"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose()
      }}
    >
      <div className="council-modal-card council-modal-card--wide">
        <div className="council-modal-header">
          <div className="council-modal-header-left">
            <span className="council-modal-badge-icon">
              <UsersRound size={15} strokeWidth={1.7} />
            </span>
            <div>
              <h3 className="council-modal-title">把当前议题拉去议事厅评审</h3>
              <p className="council-modal-subtitle">
                自动携带对话摘要与工作区目录，默认开启并行盲答与只读调研护栏
              </p>
            </div>
          </div>
          <button
            type="button"
            className="council-modal-close"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>

        <div className="council-modal-body">
          {workspacePath && (
            <div className="council-modal-workspace-pill" title={workspacePath}>
              <FolderGit2 size={13} />
              <span>将继承工作区：</span>
              <code>{workspacePath}</code>
            </div>
          )}

          <div className="council-modal-field">
            <label className="council-modal-label" htmlFor="chat-to-council-title">
              议题名称
            </label>
            <input
              id="chat-to-council-title"
              type="text"
              className="council-modal-input"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：架构方案盲审 / 性能瓶颈排查"
            />
          </div>

          <div className="council-modal-field">
            <span className="council-modal-label">议事剧本（自动分配差异化审查视角）</span>
            <div className="council-playbook-pill-row">
              {COLLAB_PLAYBOOKS.map((pb) => (
                <button
                  key={pb.id}
                  type="button"
                  className={`council-playbook-pill${playbookId === pb.id ? ' is-active' : ''}`}
                  onClick={() => handleSelectPlaybook(pb.id)}
                  title={pb.desc}
                >
                  {pb.label}
                </button>
              ))}
            </div>
          </div>

          <div className="council-modal-field">
            <div className="council-modal-label-row">
              <span className="council-modal-label">评审成员（已选 {selectedAgents.length} 位，至少 2 位）</span>
              {Object.keys(peerMap).length > 0 && currentAgent?.name && (
                <span className="council-peer-sort-hint">
                  已按 {currentAgent.name} 的合作熟悉度排序
                </span>
              )}
            </div>
            <div className="council-agent-chip-grid">
              {sortedAgents.map((agent) => {
                const active = selectedAgents.includes(agent.id)
                const isCurrent = agent.id === currentAgent?.id
                const assignedRole = active ? roleAssignments[agent.id]?.role : ''
                const peerInfo = !isCurrent ? peerMap[agent.id] : undefined
                const peerMetaLabel = peerInfo
                  ? (peerInfo.co_sessions > 0
                    ? `${peerInfo.stage_label}·${peerInfo.co_sessions}次`
                    : peerInfo.stage_label)
                  : ''
                const peerTooltip = peerInfo
                  ? [
                      `${currentAgent?.name || '当前角色'}眼中的${agent.name}：${peerInfo.stage_label}${peerInfo.co_sessions > 0 ? `（共事 ${peerInfo.co_sessions} 次）` : ''}`,
                      peerInfo.strengths?.length ? `擅长：${peerInfo.strengths.join('、')}` : '',
                      peerInfo.impression || peerInfo.initial_note || '',
                    ].filter(Boolean).join('\n')
                  : undefined
                return (
                  <button
                    key={agent.id}
                    type="button"
                    className={`council-agent-chip${active ? ' is-selected' : ''}`}
                    onClick={() => toggleAgent(agent.id)}
                    onMouseEnter={() => { if (peerInfo) setFocusedPeerId(agent.id) }}
                    onMouseLeave={() => setFocusedPeerId((prev) => (prev === agent.id ? null : prev))}
                    title={peerTooltip}
                  >
                    <span className="council-agent-chip-avatar">
                      <AgentAvatar
                        name={agent.name}
                        src={getAvatarSrc(agent)}
                        avatar={getAvatarFallback(agent, '')}
                        fallbackAvatar={agent.name?.[0] || 'A'}
                        imageClassName="collab-avatar-img"
                        plainClassName="collab-avatar-fallback"
                      />
                    </span>
                    <span className="council-agent-chip-name">{agent.name}</span>
                    {assignedRole ? (
                      <span className="council-agent-chip-tag">{assignedRole}</span>
                    ) : isCurrent ? (
                      <span className="council-agent-chip-tag">当前</span>
                    ) : peerMetaLabel ? (
                      <span className="council-agent-chip-peer-badge">{peerMetaLabel}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            {activePeerPreview && (
              <div className="council-peer-hint-bar">
                <span className="council-peer-hint-name">
                  {currentAgent?.name || '当前角色'}对 {activePeerPreview.peer_name} 的印象
                </span>
                <span className="council-peer-hint-stage">
                  {activePeerPreview.stage_label}
                  {activePeerPreview.co_sessions > 0 ? ` · 共事 ${activePeerPreview.co_sessions} 次` : ''}
                </span>
                {activePeerPreview.strengths?.length > 0 && (
                  <span className="council-peer-hint-strengths">
                    擅长：{activePeerPreview.strengths.slice(0, 3).join(' / ')}
                  </span>
                )}
                {(activePeerPreview.impression || activePeerPreview.initial_note) && (
                  <span className="council-peer-hint-text">
                    {activePeerPreview.impression || activePeerPreview.initial_note}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="council-modal-field">
            <div className="council-modal-label-row council-brief-head-row">
              <label className="council-modal-label" htmlFor="chat-to-council-brief">
                带入议事厅的评审背景与问题（可编辑）
              </label>
              <div className="council-brief-mode-bar" role="group" aria-label="背景提炼范围">
                <button
                  type="button"
                  className={`council-brief-mode-btn${briefScope === 'recent3' ? ' is-active' : ''}`}
                  onClick={() => { void handleSwitchBriefScope('recent3') }}
                  disabled={aiBriefLoading}
                  title="零 Token 快速截取最近 3 轮对话"
                >
                  最近 3 轮
                </button>
                <button
                  type="button"
                  className={`council-brief-mode-btn${briefScope === 'latest1' ? ' is-active' : ''}`}
                  onClick={() => { void handleSwitchBriefScope('latest1') }}
                  disabled={aiBriefLoading}
                  title="零 Token 保留最新一轮完整方案（放宽至 2400 字）"
                >
                  仅最新一轮
                </button>
                <button
                  type="button"
                  className={`council-brief-mode-btn is-ai${briefScope === 'ai_full' ? ' is-active' : ''}`}
                  onClick={() => { void handleSwitchBriefScope('ai_full') }}
                  disabled={aiBriefLoading || !currentSession?.id}
                  title="按需调用当前角色模型，提纯整场单聊为结构化评审题纲"
                >
                  {aiBriefLoading ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                  <span>{aiBriefLoading ? '提炼中…' : 'AI 提炼整场'}</span>
                </button>
              </div>
            </div>
            {aiBriefHint && (
              <div className="council-brief-status-hint">{aiBriefHint}</div>
            )}
            <textarea
              id="chat-to-council-brief"
              className="council-modal-textarea"
              rows={7}
              value={brief}
              onChange={(e) => setBrief(e.target.value)}
              disabled={aiBriefLoading}
              placeholder="输入希望各位角色独立评审的背景与具体问题…"
            />
          </div>

          <div className="council-modal-toggles">
            <label className="council-toggle-pill">
              <input
                type="checkbox"
                checked={parallelMode}
                onChange={(e) => setParallelMode(e.target.checked)}
              />
              <Columns size={12.5} />
              <span>并行盲答多视角</span>
            </label>
            <label className="council-toggle-pill">
              <input
                type="checkbox"
                checked={cleanBlind}
                onChange={(e) => setCleanBlind(e.target.checked)}
              />
              <EyeOff size={12.5} />
              <span>纯净盲审（跳过旧记忆）</span>
            </label>
            <label className="council-toggle-pill">
              <input
                type="checkbox"
                checked={autoSend}
                onChange={(e) => setAutoSend(e.target.checked)}
              />
              <Sparkles size={12.5} />
              <span>进厅后立即发起首轮评审</span>
            </label>
          </div>

          {error && <div className="council-modal-error" role="alert">{error}</div>}
        </div>

        <div className="council-modal-footer">
          <button
            type="button"
            className="council-modal-btn is-secondary"
            onClick={onClose}
            disabled={submitting}
          >
            取消
          </button>
          <button
            type="button"
            className="council-modal-btn is-primary"
            onClick={() => { void handleLaunch() }}
            disabled={submitting || selectedAgents.length < 2}
          >
            {submitting ? '正在开启议事厅…' : (autoSend ? '进入议事厅并开审' : '进入议事厅（填入草稿）')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
