import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, Check, ChevronDown, Cpu, Loader2, RotateCcw, Search, X } from 'lucide-react'
import type { Agent, Model } from '../api/chat'
import type { ActiveModelView } from '../api/providers'
import AgentAvatar from './AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from './avatarUtils'
import { getBrandName } from './BrandIcon'
import { ProviderAvatar, type ProviderLike } from './ProviderAvatar'
import { formatCollabModelShortName } from './collabRuntime'
import { AcpModelOptionPanel } from './AcpRoleModelPicker'
import { useI18n } from '../i18n'

function modelToProviderLike(m: Model | null | undefined): ProviderLike {
  return {
    id: m?.provider || '',
    name: m?.provider_name || '',
    transport: m?.transport || undefined,
  }
}

function tokenizeQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

function matchesModel(m: Model, terms: string[]): boolean {
  if (terms.length === 0) return true
  const hay = [m.id, m.name, m.provider, m.provider_name, getBrandName(m.provider)]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return terms.every((t) => hay.includes(t))
}

function groupModelsByProvider(models: Model[]) {
  const order: string[] = []
  const map = new Map<string, { provider: string; providerName: string; items: Model[] }>()
  for (const m of models) {
    const key = m.provider || 'other'
    let group = map.get(key)
    if (!group) {
      group = {
        provider: key,
        providerName: m.provider_name || getBrandName(key) || key,
        items: [],
      }
      order.push(key)
      map.set(key, group)
    }
    group.items.push(m)
  }
  return order.map((k) => map.get(k)!)
}

interface SearchableModelListProps {
  models: Model[]
  loading?: boolean
  loadError?: string | null
  onRefresh?: () => void
  currentModel?: string
  currentProvider?: string
  saving?: boolean
  onSelect: (model: string, providerId: string) => void
  onResetDefault?: () => void
  onCancel?: () => void
}

function SearchableModelList({
  models,
  loading = false,
  loadError = null,
  onRefresh,
  currentModel,
  currentProvider,
  saving = false,
  onSelect,
  onResetDefault,
  onCancel,
}: SearchableModelListProps) {
  const { t } = useI18n()
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)

  const filtered = useMemo(() => {
    const terms = tokenizeQuery(query)
    return models.filter((m) => matchesModel(m, terms))
  }, [models, query])

  const grouped = useMemo(() => groupModelsByProvider(filtered), [filtered])
  const flatItems = useMemo(() => grouped.flatMap((g) => g.items), [grouped])

  useEffect(() => {
    setHighlight(0)
  }, [query])

  useEffect(() => {
    const timer = setTimeout(() => {
      searchRef.current?.focus({ preventScroll: true })
    }, 10)
    return () => clearTimeout(timer)
  }, [])

  const isSelected = useCallback((m: Model) => {
    if (!currentModel || m.id !== currentModel) return false
    if (currentProvider && m.provider) return m.provider === currentProvider
    return true
  }, [currentModel, currentProvider])

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      onCancel?.()
      return
    }
    if (flatItems.length === 0) return
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setHighlight((idx) => (idx + 1) % flatItems.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setHighlight((idx) => (idx - 1 + flatItems.length) % flatItems.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const target = flatItems[highlight]
      if (target && !saving) onSelect(target.id, target.provider || '')
    }
  }

  let runningIdx = 0

  return (
    <div className="collab-model-picker-body">
      <div className="collab-model-search-row">
        <Search size={13} className="collab-model-search-icon" />
        <input
          ref={searchRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('collab.model.searchPlaceholder')}
          className="collab-model-search-input"
          aria-label={t('collab.model.searchAria')}
        />
        {query && (
          <button
            type="button"
            className="collab-model-search-clear"
            onClick={() => setQuery('')}
            aria-label={t('collab.model.clearSearchAria')}
          >
            <X size={12} />
          </button>
        )}
      </div>

      <div className="collab-model-list" role="listbox">
        {flatItems.length === 0 ? (
          <div className="collab-model-empty">
            {loading && models.length === 0 ? (
              <span className="collab-model-loading-row">
                <Loader2 size={13} className="animate-spin" />
                <span>{t('collab.model.loading')}</span>
              </span>
            ) : models.length === 0 ? (
              <div className="collab-model-empty-stack">
                <span>
                  {loadError ? t('collab.model.loadFailed') : t('collab.model.emptyCatalog')}
                </span>
                {onRefresh && (
                  <button
                    type="button"
                    className="collab-model-retry-btn"
                    onClick={onRefresh}
                  >
                    <RotateCcw size={11.5} />
                    <span>{t('collab.model.retryFetch')}</span>
                  </button>
                )}
              </div>
            ) : (
              t('collab.model.noMatch')
            )}
          </div>
        ) : (
          grouped.map((group) => (
            <div key={group.provider} className="collab-model-group">
              <div className="collab-model-group-head">
                <ProviderAvatar provider={modelToProviderLike(group.items[0])} size={14} badge={false} />
                <span>{group.providerName}</span>
                <span className="collab-model-group-count">{group.items.length}</span>
              </div>
              {group.items.map((m) => {
                const idx = runningIdx
                runningIdx += 1
                const active = isSelected(m)
                const isHl = idx === highlight
                return (
                  <button
                    key={`${group.provider}::${m.id}`}
                    type="button"
                    role="option"
                    aria-selected={active}
                    disabled={saving}
                    className={`collab-model-option${active ? ' is-active' : ''}${isHl ? ' is-highlighted' : ''}`}
                    onMouseEnter={() => setHighlight(idx)}
                    onClick={() => onSelect(m.id, m.provider || '')}
                  >
                    <span className="collab-model-option-main">
                      <span className="collab-model-option-name" title={m.id}>
                        {m.name || formatCollabModelShortName(m.id)}
                      </span>
                      {m.name && m.name !== m.id && (
                        <span className="collab-model-option-id">{formatCollabModelShortName(m.id)}</span>
                      )}
                    </span>
                    {active && <Check size={13} className="collab-model-option-check" />}
                  </button>
                )
              })}
            </div>
          ))
        )}
      </div>

      {onResetDefault && (
        <div className="collab-model-footer">
          <button
            type="button"
            className="collab-model-reset-btn"
            disabled={saving}
            onClick={onResetDefault}
            title={t('collab.model.resetDefaultTitle')}
          >
            <RotateCcw size={12} />
            <span>{t('collab.model.resetDefault')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

/* ----------------------------------------------------------------------------
 * 1. 单角色模型快速切换浮层（供泳道顶栏模型标签原地点击弹出）
 * ------------------------------------------------------------------------- */

export interface CollabSingleAgentModelPopoverProps {
  agentId: string
  agentName: string
  anchorEl: HTMLElement | null
  models: Model[]
  loading?: boolean
  loadError?: string | null
  onRefresh?: () => void
  currentModel?: string
  currentProvider?: string
  saving?: boolean
  onSelect: (agentId: string, model: string, providerId: string) => void
  onClose: () => void
}

export function CollabSingleAgentModelPopover({
  agentId,
  agentName,
  anchorEl,
  models,
  loading = false,
  loadError = null,
  onRefresh,
  currentModel,
  currentProvider,
  saving = false,
  onSelect,
  onClose,
}: CollabSingleAgentModelPopoverProps) {
  const { t } = useI18n()
  const popoverRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; openUp: boolean }>({
    top: 0,
    left: 0,
    openUp: false,
  })

  useLayoutEffect(() => {
    if (!anchorEl) return
    const rect = anchorEl.getBoundingClientRect()
    const panelWidth = 308
    const panelEstHeight = 320
    const vw = window.innerWidth
    const vh = window.innerHeight
    const left = Math.max(12, Math.min(rect.left, vw - panelWidth - 12))
    const spaceBelow = vh - rect.bottom
    const openUp = spaceBelow < panelEstHeight && rect.top > spaceBelow
    if (openUp) {
      setPos({
        bottom: Math.max(12, vh - rect.top + 6),
        left,
        openUp: true,
      })
    } else {
      setPos({
        top: Math.min(vh - 12, rect.bottom + 6),
        left,
        openUp: false,
      })
    }
  }, [anchorEl])

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (target instanceof Element && target.closest('[data-acp-model-flyout="true"]')) {
        return
      }
      if (
        popoverRef.current
        && !popoverRef.current.contains(target)
        && (!anchorEl || !anchorEl.contains(target))
      ) {
        onClose()
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('[data-acp-model-flyout="true"]')) return
        onClose()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [anchorEl, onClose])

  useEffect(() => {
    if (anchorEl && models.length === 0 && !loading && onRefresh) {
      onRefresh()
    }
  }, [anchorEl, models.length, loading, onRefresh])

  if (!anchorEl) return null

  return createPortal(
    <div
      ref={popoverRef}
      className={`collab-model-popover is-single${pos.openUp ? ' is-open-up' : ''}`}
      style={pos.openUp ? { bottom: pos.bottom, left: pos.left } : { top: pos.top, left: pos.left }}
      role="dialog"
      aria-label={t('collab.model.switchAgentTitle', { agentName })}
    >
      <div className="collab-model-popover-head">
        <span className="collab-model-popover-title">{t('collab.model.switchAgentTitle', { agentName })}</span>
        <button
          type="button"
          className="collab-model-popover-close"
          onClick={onClose}
          aria-label={t('collab.ui.closeLabel')}
        >
          <X size={13} />
        </button>
      </div>
      {currentProvider?.startsWith('acp:') ? (
        <AcpModelOptionPanel
          agentId={agentId}
          currentModel={currentModel}
          embedded
          onChanged={(nextModel) => {
            onSelect(agentId, nextModel || '', currentProvider)
          }}
          onClose={onClose}
          onOpenAcpSettings={() => window.dispatchEvent(new CustomEvent('liuruyan:open-acp-settings'))}
        />
      ) : (
        <SearchableModelList
          models={models}
          loading={loading}
          loadError={loadError}
          onRefresh={onRefresh}
          currentModel={currentModel}
          currentProvider={currentProvider}
          saving={saving}
          onSelect={(modelId, providerId) => {
            onSelect(agentId, modelId, providerId)
            onClose()
          }}
          onResetDefault={() => {
            onSelect(agentId, '', '')
            onClose()
          }}
          onCancel={onClose}
        />
      )}
    </div>,
    document.body,
  )
}

/* ----------------------------------------------------------------------------
 * 2. 本场全部参与角色模型调配入口（放在托盘顶部右侧，点击查看并一键切换任意角色）
 * ------------------------------------------------------------------------- */

export interface CollabTeamModelsButtonProps {
  participants: string[]
  agents: Agent[]
  models: Model[]
  loading?: boolean
  loadError?: string | null
  onRefresh?: () => void
  agentModels: Record<string, ActiveModelView>
  savingAgentId?: string | null
  disabled?: boolean
  onSelectAgentModel: (agentId: string, model: string, providerId: string) => void
}

export function CollabTeamModelsButton({
  participants,
  agents,
  models,
  loading = false,
  loadError = null,
  onRefresh,
  agentModels,
  savingAgentId = null,
  disabled = false,
  onSelectAgentModel,
}: CollabTeamModelsButtonProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [editingAgentId, setEditingAgentId] = useState<string | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ bottom: number; right: number }>({ bottom: 0, right: 16 })

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const right = Math.max(12, window.innerWidth - rect.right)
    const bottom = Math.max(12, window.innerHeight - rect.top + 8)
    setPos({ bottom, right })
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (target instanceof Element && target.closest('[data-acp-model-flyout="true"]')) {
        return
      }
      if (
        popoverRef.current
        && !popoverRef.current.contains(target)
        && (!triggerRef.current || !triggerRef.current.contains(target))
      ) {
        setOpen(false)
        setEditingAgentId(null)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (document.querySelector('[data-acp-model-flyout="true"]')) return
        if (editingAgentId) {
          setEditingAgentId(null)
        } else {
          setOpen(false)
        }
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, editingAgentId])

  if (participants.length === 0) return null

  const editingAgent = editingAgentId
    ? agents.find((a) => a.id === editingAgentId)
    : null
  const editingModelInfo = editingAgentId ? agentModels[editingAgentId] : undefined

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`collab-tray-models-btn${open ? ' is-open' : ''}`}
        disabled={disabled}
        onClick={() => {
          setOpen((prev) => {
            const next = !prev
            if (!next) {
              setEditingAgentId(null)
            } else if (models.length === 0 && !loading && onRefresh) {
              onRefresh()
            }
            return next
          })
        }}
        title={t('collab.model.teamBtnTitle')}
        aria-expanded={open}
      >
        <Cpu size={13} />
        <span>{t('collab.model.teamBtnLabel')}</span>
        <ChevronDown size={11.5} className={`collab-tray-models-arrow${open ? ' is-open' : ''}`} />
      </button>

      {open && createPortal(
        <div
          ref={popoverRef}
          className="collab-model-popover is-team"
          style={{ bottom: pos.bottom, right: pos.right }}
          role="dialog"
          aria-label={t('collab.model.teamDialogAria')}
        >
          {editingAgentId ? (
            <>
              <div className="collab-model-popover-head">
                <button
                  type="button"
                  className="collab-model-back-btn"
                  onClick={() => setEditingAgentId(null)}
                >
                  <ArrowLeft size={13} />
                  <span>{editingAgent?.name || editingAgentId}</span>
                </button>
                <button
                  type="button"
                  className="collab-model-popover-close"
                  onClick={() => {
                    setOpen(false)
                    setEditingAgentId(null)
                  }}
                  aria-label={t('collab.ui.closeLabel')}
                >
                  <X size={13} />
                </button>
              </div>
              {editingAgent?.runtime?.type === 'acp' || editingModelInfo?.provider_id?.startsWith('acp:') ? (
                <AcpModelOptionPanel
                  agentId={editingAgentId}
                  currentModel={editingAgent?.runtime?.model ?? editingModelInfo?.model}
                  currentThoughtLevel={editingAgent?.runtime?.thought_level}
                  embedded
                  onChanged={(nextModel) => {
                    onSelectAgentModel(
                      editingAgentId,
                      nextModel || '',
                      editingModelInfo?.provider_id || `acp:${editingAgent?.runtime?.engine || ''}`,
                    )
                  }}
                  onClose={() => setEditingAgentId(null)}
                  onOpenAcpSettings={() => {
                    setOpen(false)
                    setEditingAgentId(null)
                    window.dispatchEvent(new CustomEvent('liuruyan:open-acp-settings'))
                  }}
                />
              ) : (
                <SearchableModelList
                  models={models}
                  loading={loading}
                  loadError={loadError}
                  onRefresh={onRefresh}
                  currentModel={editingModelInfo?.model}
                  currentProvider={editingModelInfo?.provider_id}
                  saving={savingAgentId === editingAgentId}
                  onSelect={(modelId, providerId) => {
                    onSelectAgentModel(editingAgentId, modelId, providerId)
                    setEditingAgentId(null)
                  }}
                  onResetDefault={() => {
                    onSelectAgentModel(editingAgentId, '', '')
                    setEditingAgentId(null)
                  }}
                  onCancel={() => setEditingAgentId(null)}
                />
              )}
            </>
          ) : (
            <>
              <div className="collab-model-popover-head">
                <span className="collab-model-popover-title">{t('collab.model.teamDialogTitle')}</span>
                <button
                  type="button"
                  className="collab-model-popover-close"
                  onClick={() => setOpen(false)}
                  aria-label={t('collab.ui.closeLabel')}
                >
                  <X size={13} />
                </button>
              </div>
              <div className="collab-team-model-rows">
                {participants.map((aid) => {
                  const agent = agents.find((item) => item.id === aid)
                  const name = agent?.name || aid
                  const active = agentModels[aid]
                  const shortModel = formatCollabModelShortName(active?.model)
                  const isSaving = savingAgentId === aid
                  return (
                    <button
                      key={aid}
                      type="button"
                      className="collab-team-model-row"
                      disabled={isSaving}
                      onClick={() => {
                        setEditingAgentId(aid)
                        if (models.length === 0 && !loading && onRefresh) {
                          onRefresh()
                        }
                      }}
                      title={t('collab.model.teamRowTitle', { name })}
                    >
                      <span className="collab-team-model-agent">
                        <span className="collab-team-model-avatar">
                          <AgentAvatar
                            name={name}
                            src={getAvatarSrc(agent)}
                            avatar={getAvatarFallback(agent, '')}
                            fallbackAvatar="AI"
                            imageClassName="collab-avatar-img"
                            plainClassName="collab-avatar-fallback"
                          />
                        </span>
                        <span className="collab-team-model-name">{name}</span>
                        {agent?.runtime?.type === 'acp' && (
                          <span className="acp-inline-tag">ACP</span>
                        )}
                      </span>
                      <span className="collab-team-model-pill" title={active?.model || t('collab.model.followDefault')}>
                        <span>
                          {isSaving
                            ? t('collab.model.saving')
                            : agent?.runtime?.type === 'acp'
                              ? (agent.runtime.model && agent.runtime.model !== 'default' ? agent.runtime.model : t('collab.model.cliDefault'))
                              : shortModel || t('collab.model.defaultModel')}
                        </span>
                        <ChevronDown size={11} />
                      </span>
                    </button>
                  )
                })}
              </div>
            </>
          )}
        </div>,
        document.body,
      )}
    </>
  )
}
