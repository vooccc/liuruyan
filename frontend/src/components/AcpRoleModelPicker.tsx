/**
 * ACP 原生角色模型与思考强度选择器（单聊 + 议事厅共用）。
 *
 * 与普通「模型服务 / 算力账号」的 ChatModelPicker 完全隔离：
 * 只展示该 ACP 角色所属官方 CLI 探测到的原生模型与思考强度，直接持久化到该角色配置。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Loader2, RefreshCw, Settings2 } from 'lucide-react'
import type { Agent } from '../api/chat'
import {
  getAcpEngineBadgeMeta,
  getAcpRoleOptions,
  updateAcpRole,
  type AcpRoleOptionsResponse,
} from '../api/acp'
import AcpEngineIcon from './AcpEngineIcon'
import './settings/AcpSettings.css'

export interface AcpModelOptionPanelProps {
  agentId: string
  currentModel?: string | null
  currentThoughtLevel?: string | null
  onChanged?: (nextModel: string | null, nextThoughtLevel: string | null) => void
  onClose?: () => void
  onOpenAcpSettings?: () => void
}

/**
 * 纯面板视图：可嵌入单聊 Popover，也可直接嵌入议事厅 CollabAgentModelSwitcher。
 */
export function AcpModelOptionPanel({
  agentId,
  currentModel,
  currentThoughtLevel,
  onChanged,
  onClose,
  onOpenAcpSettings,
}: AcpModelOptionPanelProps) {
  const [data, setData] = useState<AcpRoleOptionsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const fetchOptions = useCallback(async (refresh = false) => {
    setLoading(true)
    setError(null)
    try {
      const res = await getAcpRoleOptions(agentId, refresh)
      setData(res)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setLoading(false)
    }
  }, [agentId])

  useEffect(() => {
    void fetchOptions(false)
  }, [fetchOptions])

  const activeModel = data?.runtime?.model ?? currentModel ?? ''
  const activeThought = data?.runtime?.thought_level ?? currentThoughtLevel ?? ''
  const models = data?.status?.catalog?.models ?? []
  const thoughtLevels = data?.status?.catalog?.thought_levels ?? []

  const handleSelectModel = async (nextModel: string | null) => {
    setSaving(true)
    setError(null)
    try {
      await updateAcpRole(agentId, { model: nextModel })
      setData((prev) => (prev ? { ...prev, runtime: { ...prev.runtime, model: nextModel } } : prev))
      onChanged?.(nextModel, activeThought || null)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSaving(false)
    }
  }

  const handleSelectThought = async (nextLevel: string | null) => {
    setSaving(true)
    setError(null)
    try {
      await updateAcpRole(agentId, { thought_level: nextLevel })
      setData((prev) => (prev ? { ...prev, runtime: { ...prev.runtime, thought_level: nextLevel } } : prev))
      onChanged?.(activeModel || null, nextLevel)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSaving(false)
    }
  }

  const badge = getAcpEngineBadgeMeta(data?.runtime?.engine)

  return (
    <div>
      <div className="acp-model-popover-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
          <AcpEngineIcon engineId={data?.runtime?.engine} size={15} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {data?.engine?.name || badge.name} 原生模型
            {data?.account && !data.account.is_default ? ` · ${data.account.label}` : ''}
          </span>
        </span>
        <button
          type="button"
          className="acp-btn acp-btn-icon acp-btn-soft"
          style={{ width: 24, height: 24 }}
          onClick={() => void fetchOptions(true)}
          disabled={loading || saving}
          title="重新向官方 CLI 探测模型列表"
        >
          {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
        </button>
      </div>

      <div className="acp-model-popover-body">
        {error && <div className="acp-error-banner" style={{ marginBottom: 4 }}>{error}</div>}

        {loading && !data ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '14px 8px', fontSize: 12, color: 'var(--text-secondary)' }}>
            <Loader2 size={13} className="spin" />
            <span>读取官方 CLI 模型目录…</span>
          </div>
        ) : data?.status?.auth_required ? (
          <div className="acp-notice-inline is-amber" style={{ margin: 4 }}>
            {data.engine.name} 尚未完成官方登录，请前往「设置 → ACP」完成登录后刷新。
          </div>
        ) : (
          <>
            <button
              type="button"
              className={`acp-model-item ${!activeModel || activeModel === 'default' ? 'is-active' : ''}`}
              disabled={saving}
              onClick={() => {
                void handleSelectModel(null)
                onClose?.()
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div>跟随 CLI 默认</div>
                {data?.status?.catalog?.current_model && (
                  <div className="acp-model-item-desc">当前默认：{data.status.catalog.current_model}</div>
                )}
              </div>
              {(!activeModel || activeModel === 'default') && <Check size={13} />}
            </button>

            {models.map((m) => {
              const selected = activeModel === m.value
              return (
                <button
                  key={m.value}
                  type="button"
                  className={`acp-model-item ${selected ? 'is-active' : ''}`}
                  disabled={saving}
                  onClick={() => {
                    void handleSelectModel(m.value)
                    onClose?.()
                  }}
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div>{m.name}</div>
                    {m.description && <div className="acp-model-item-desc">{m.description}</div>}
                  </div>
                  {selected && <Check size={13} style={{ flexShrink: 0 }} />}
                </button>
              )
            })}

            {models.length === 0 && !loading && (
              <div style={{ padding: '8px 6px', fontSize: 11.5, color: 'var(--text-secondary)' }}>
                该 CLI 未返回可选模型列表，将直接使用官方默认模型。
              </div>
            )}
          </>
        )}
      </div>

      {thoughtLevels.length > 0 && (
        <div className="acp-model-thought-section">
          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)' }}>思考强度</div>
          <div className="acp-seg-group">
            <button
              type="button"
              className={`acp-seg-btn ${!activeThought ? 'is-active' : ''}`}
              style={{ padding: '3px 8px', fontSize: 11 }}
              disabled={saving}
              onClick={() => void handleSelectThought(null)}
            >
              默认
            </button>
            {thoughtLevels.map((t) => (
              <button
                key={t.value}
                type="button"
                className={`acp-seg-btn ${activeThought === t.value ? 'is-active' : ''}`}
                style={{ padding: '3px 8px', fontSize: 11 }}
                disabled={saving}
                onClick={() => void handleSelectThought(t.value)}
              >
                {t.name}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="acp-model-popover-foot">
        <span style={{ fontSize: 11, color: 'var(--text-tertiary, var(--text-secondary))' }}>
          官方原生协议 · 独立于算力账号
        </span>
        {onOpenAcpSettings && (
          <button
            type="button"
            className="acp-btn acp-btn-sm acp-btn-soft"
            style={{ height: 24, padding: '0 8px', fontSize: 11 }}
            onClick={() => {
              onClose?.()
              onOpenAcpSettings()
            }}
          >
            <Settings2 size={11} />
            <span>ACP 设置</span>
          </button>
        )}
      </div>
    </div>
  )
}

interface AcpRoleModelPickerProps {
  agent: Agent
  onOpenAcpSettings?: () => void
}

/**
 * 单聊输入底栏专用的 ACP 模型与思考深度选择器（替换普通 ChatModelPicker）。
 */
export default function AcpRoleModelPicker({ agent, onOpenAcpSettings }: AcpRoleModelPickerProps) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ bottom: number; left: number }>({ bottom: 60, left: 16 })

  const rt = agent.runtime
  const badge = getAcpEngineBadgeMeta(rt?.engine)
  const [localModel, setLocalModel] = useState<string | null>(rt?.model ?? null)
  const [localThought, setLocalThought] = useState<string | null>(rt?.thought_level ?? null)

  useEffect(() => {
    setLocalModel(rt?.model ?? null)
    setLocalThought(rt?.thought_level ?? null)
  }, [agent.id, rt?.model, rt?.thought_level])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 310))
    const bottom = Math.max(12, window.innerHeight - rect.top + 8)
    setPos({ bottom, left })
  }, [open])

  useEffect(() => {
    if (!open) return undefined
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node
      if (
        popoverRef.current && !popoverRef.current.contains(t)
        && triggerRef.current && !triggerRef.current.contains(t)
      ) {
        setOpen(false)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const displayModel = localModel && localModel !== 'default' ? localModel : '默认模型'

  return (
    <div className="model-selector-anchor">
      <div
        ref={triggerRef}
        className={`model-selector ${open ? 'open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setOpen((v) => !v)
          }
        }}
        role="button"
        tabIndex={0}
        title={`切换 ${agent.name} 的官方原生模型与思考强度`}
        aria-expanded={open}
        aria-haspopup="listbox"
      >
        <AcpEngineIcon engineId={rt?.engine} size={15} />
        <span className="model-current-name">{displayModel}</span>
        {localThought && (
          <span className="model-current-context">{localThought}</span>
        )}
        <span className="model-current-provider">· {badge.name}</span>
        <ChevronDown size={12} />
      </div>

      {open && createPortal(
        <div
          ref={popoverRef}
          className="acp-model-popover"
          style={{ bottom: pos.bottom, left: pos.left }}
          role="dialog"
          aria-label="选择 ACP 原生模型"
        >
          <AcpModelOptionPanel
            agentId={agent.id}
            currentModel={localModel}
            currentThoughtLevel={localThought}
            onChanged={(nextM, nextT) => {
              setLocalModel(nextM)
              setLocalThought(nextT)
            }}
            onClose={() => setOpen(false)}
            onOpenAcpSettings={onOpenAcpSettings}
          />
        </div>,
        document.body,
      )}
    </div>
  )
}
