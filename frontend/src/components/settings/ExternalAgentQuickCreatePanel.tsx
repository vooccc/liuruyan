/**
 * 外部智能体快速接入面板（嵌入「+ 新建 Agent」双轨创建入口）。
 *
 * 目标：让用户无需先钻进「设置 → ACP」就能在侧边栏「+ 新建 Agent」直接看到本机
 * Antigravity / Codex / Claude Code / Gemini CLI 等官方引擎状态，实现：
 * - 已就绪引擎：1 键接入默认角色，或打开定制弹窗派生专职角色（支持原地加账号）
 * - 未登录引擎：原地点击「官方登录」拉起终端并自动探测就绪
 * - 未安装引擎：一键复制官方安装命令
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Check,
  Copy,
  Loader2,
  LogIn,
  Plus,
  RefreshCw,
  Settings2,
  SlidersHorizontal,
  Sparkles,
  Zap,
} from 'lucide-react'
import {
  createAcpRole,
  getAcpOverview,
  launchAcpEngineLogin,
  probeAcpEngine,
  type AcpEngineRow,
  type AcpInstructionPreset,
  type AcpRoleRecord,
} from '../../api/acp'
import AcpEngineIcon from '../AcpEngineIcon'
import { invalidateAcpOptionsCache } from '../AcpRoleModelPicker'
import AcpRoleEditorModal from './AcpRoleEditorModal'
import './AcpSettings.css'

interface ExternalAgentQuickCreatePanelProps {
  onCreated: (role: AcpRoleRecord) => void
  onOpenAdvancedSettings?: () => void
}

function isEngineConnected(engine: AcpEngineRow): boolean {
  const accounts = engine.supports_multi_account ? (engine.accounts || []) : []
  return engine.status.connected || accounts.some((a) => a.status.connected)
}

function isEngineAuthRequired(engine: AcpEngineRow): boolean {
  if (isEngineConnected(engine)) return false
  const accounts = engine.supports_multi_account ? (engine.accounts || []) : []
  return accounts.length > 0
    ? accounts.some((a) => a.status.auth_required)
    : engine.status.auth_required
}

export default function ExternalAgentQuickCreatePanel({
  onCreated,
  onOpenAdvancedSettings,
}: ExternalAgentQuickCreatePanelProps) {
  const [engines, setEngines] = useState<AcpEngineRow[]>([])
  const [presets, setPresets] = useState<AcpInstructionPreset[]>([])
  const [loading, setLoading] = useState(true)
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({})
  const [creatingEngineId, setCreatingEngineId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [awaitingLogin, setAwaitingLogin] = useState<{
    engineId: string
    name: string
    startedAt: number
  } | null>(null)

  const [roleModalOpen, setRoleModalOpen] = useState(false)
  const [roleModalEngineId, setRoleModalEngineId] = useState<string | undefined>(undefined)
  const autoProbedRef = useRef(false)

  const loadOverview = useCallback(async () => {
    setError(null)
    try {
      const data = await getAcpOverview()
      const nextEngines = data.engines || []
      setEngines(nextEngines)
      setPresets(data.instruction_presets || [])
      return nextEngines
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
      return []
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadOverview().then((loaded) => {
      if (autoProbedRef.current) return
      const needProbe = loaded.filter((e) => e.status.installed && !e.status.probed)
      if (needProbe.length === 0) return
      autoProbedRef.current = true
      setProbingIds(Object.fromEntries(needProbe.map((e) => [e.id, true])))
      void Promise.allSettled(
        needProbe.map(async (eng) => {
          try {
            const updated = await probeAcpEngine(eng.id, {
              includeAccounts: Boolean(eng.supports_multi_account),
            })
            setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
          } finally {
            setProbingIds((prev) => ({ ...prev, [eng.id]: false }))
          }
        }),
      )
    })
  }, [loadOverview])

  useEffect(() => {
    if (!awaitingLogin) return undefined
    let stopped = false
    let inFlight = false
    const { engineId, name, startedAt } = awaitingLogin

    const checkOnce = async (fromFocus: boolean) => {
      if (stopped || inFlight) return
      if (fromFocus && Date.now() - startedAt < 2500) return
      inFlight = true
      try {
        const updated = await probeAcpEngine(engineId, { forceQuota: true })
        if (stopped) return
        invalidateAcpOptionsCache(engineId)
        setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
        if (updated.status.connected) {
          setAwaitingLogin(null)
          setNotice(`${name} 官方登录成功，现在可以一键接入`)
        }
      } catch {
        // 静默重试
      } finally {
        inFlight = false
      }
    }

    const timer = window.setInterval(() => {
      void checkOnce(false)
    }, 3500)
    const onFocus = () => {
      void checkOnce(true)
    }
    window.addEventListener('focus', onFocus)
    return () => {
      stopped = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [awaitingLogin])

  const handleQuickEnable = async (engine: AcpEngineRow) => {
    if (creatingEngineId) return
    setCreatingEngineId(engine.id)
    setError(null)
    try {
      const res = await createAcpRole({
        engine: engine.id,
        avatar: `acp:${engine.id}`,
      })
      onCreated(res.role)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setCreatingEngineId(null)
    }
  }

  const handleLogin = async (engine: AcpEngineRow) => {
    setError(null)
    setNotice(null)
    try {
      await launchAcpEngineLogin(engine.id)
      invalidateAcpOptionsCache(engine.id)
      setAwaitingLogin({ engineId: engine.id, name: engine.name, startedAt: Date.now() })
      setNotice(`已打开 ${engine.name} 官方登录终端，授权完成后切回此窗口自动就绪`)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleProbe = async (engine: AcpEngineRow) => {
    setProbingIds((prev) => ({ ...prev, [engine.id]: true }))
    setError(null)
    try {
      const updated = await probeAcpEngine(engine.id, {
        forceQuota: true,
        includeAccounts: Boolean(engine.supports_multi_account),
      })
      invalidateAcpOptionsCache(engine.id)
      setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingIds((prev) => ({ ...prev, [engine.id]: false }))
    }
  }

  const handleCopyInstall = (engine: AcpEngineRow) => {
    navigator.clipboard?.writeText(engine.install_hint).catch(() => {})
    setCopiedId(engine.id)
    window.setTimeout(() => setCopiedId((cur) => (cur === engine.id ? null : cur)), 1800)
  }

  if (loading) {
    return (
      <div className="ws-ext-loading">
        <Loader2 size={15} className="spin" />
        <span>正在检测本机官方外部智能体…</span>
      </div>
    )
  }

  return (
    <div className="ws-ext-panel">
      <div className="workshop-step-intro ws-ext-intro">
        <h3 className="workshop-step-title">接入本机外部智能体</h3>
        <p className="workshop-step-hint">
          复用官方 CLI 登录态与原生工具链，接入后可直接单聊或拉进议事厅协作；多账号可在聊天底栏随时手动切换
        </p>
      </div>

      {error && <div className="acp-error-banner">{error}</div>}
      {notice && <div className="acp-notice-inline">{notice}</div>}

      <div className="ws-ext-grid">
        {engines.map((engine) => {
          const connected = isEngineConnected(engine)
          const authRequired = isEngineAuthRequired(engine)
          const installed = engine.status.installed
          const isProbing = Boolean(probingIds[engine.id])
          const isAwaiting = awaitingLogin?.engineId === engine.id
          const isCreating = creatingEngineId === engine.id
          const modelCount = engine.status.catalog?.models?.length || 0

          const pillClass = isAwaiting
            ? 'is-installed'
            : connected
              ? 'is-ready'
              : authRequired
                ? 'is-auth'
                : installed
                  ? 'is-installed'
                  : 'is-missing'
          const pillLabel = isAwaiting
            ? '等待登录…'
            : isProbing && !connected
              ? '检测中…'
              : connected
                ? '已就绪'
                : authRequired
                  ? '需官方登录'
                  : installed
                    ? '已安装'
                    : '未安装'

          return (
            <div key={engine.id} className={`ws-ext-card ${connected ? 'is-ready' : ''}`}>
              <div className="ws-ext-card-top">
                <div className="ws-ext-card-id">
                  <span className="ws-ext-card-icon">
                    <AcpEngineIcon engineId={engine.id} size={20} />
                  </span>
                  <div className="ws-ext-card-titles">
                    <div className="ws-ext-card-name-row">
                      <span className="ws-ext-card-name">{engine.name}</span>
                      <span className="ws-ext-card-vendor">{engine.vendor}</span>
                    </div>
                    <span className="ws-ext-card-tag">{engine.tagline}</span>
                  </div>
                </div>

                <span className={`acp-status-pill ${pillClass}`}>
                  {isProbing || isAwaiting ? (
                    <Loader2 size={10} className="spin" />
                  ) : (
                    <span className="acp-status-dot" />
                  )}
                  <span>{pillLabel}</span>
                </span>
              </div>

              <div className="ws-ext-card-meta">
                {connected && modelCount > 0 && (
                  <span className="acp-meta-chip">
                    <Sparkles size={10.5} />
                    <span>{modelCount} 个模型</span>
                  </span>
                )}
                {engine.supports_multi_account && installed && (
                  <span className="acp-meta-chip">
                    {(engine.accounts || []).length} 个账号
                  </span>
                )}
                {engine.role_count > 0 && (
                  <span className="acp-meta-chip">已接入 {engine.role_count} 个</span>
                )}
              </div>

              {!installed ? (
                <div className="acp-install-cmd" title={engine.install_hint}>
                  <code>{engine.install_hint}</code>
                  <button
                    type="button"
                    className="acp-btn acp-btn-icon acp-btn-soft"
                    style={{ width: 24, height: 24 }}
                    onClick={() => handleCopyInstall(engine)}
                    title="复制安装命令"
                  >
                    {copiedId === engine.id ? <Check size={12} /> : <Copy size={12} />}
                  </button>
                </div>
              ) : (
                <div className="ws-ext-card-actions">
                  <button
                    type="button"
                    className="acp-btn acp-btn-icon acp-btn-soft"
                    style={{ width: 28, height: 28 }}
                    disabled={isProbing}
                    onClick={() => void handleProbe(engine)}
                    title="刷新探测状态"
                  >
                    {isProbing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                  </button>

                  {authRequired && (
                    <button
                      type="button"
                      className="acp-btn acp-btn-sm acp-btn-primary"
                      onClick={() => void handleLogin(engine)}
                    >
                      <LogIn size={12} />
                      <span>官方登录</span>
                    </button>
                  )}

                  {engine.role_count === 0 ? (
                    <button
                      type="button"
                      className={`acp-btn acp-btn-sm ${connected ? 'acp-btn-primary' : ''}`}
                      disabled={Boolean(creatingEngineId)}
                      onClick={() => void handleQuickEnable(engine)}
                    >
                      {isCreating ? <Loader2 size={12} className="spin" /> : <Zap size={12} />}
                      <span>一键接入</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="acp-btn acp-btn-sm acp-btn-primary"
                      onClick={() => {
                        setRoleModalEngineId(engine.id)
                        setRoleModalOpen(true)
                      }}
                    >
                      <Plus size={12} />
                      <span>派生新工位</span>
                    </button>
                  )}

                  <button
                    type="button"
                    className="acp-btn acp-btn-sm acp-btn-soft"
                    onClick={() => {
                      setRoleModalEngineId(engine.id)
                      setRoleModalOpen(true)
                    }}
                    title="自定义名称、职责简报、默认模型或新增隔离账号"
                  >
                    <SlidersHorizontal size={12} />
                    <span>定制</span>
                  </button>
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div className="ws-ext-footer">
        <span className="ws-ext-footer-hint">
          提示：同一引擎默认只需接入 1 个角色，多账号直接在聊天底栏手动切换；仅需分不同职责工位时再「派生新工位」。
        </span>
        {onOpenAdvancedSettings && (
          <button
            type="button"
            className="acp-btn acp-btn-sm acp-btn-soft"
            onClick={onOpenAdvancedSettings}
          >
            <Settings2 size={12} />
            <span>高级设置 / 自定义 CLI</span>
          </button>
        )}
      </div>

      <AcpRoleEditorModal
        open={roleModalOpen}
        engines={engines}
        presets={presets}
        initialEngineId={roleModalEngineId}
        onClose={() => setRoleModalOpen(false)}
        onSaved={(role) => onCreated(role)}
        onEngineUpdated={(updated) => {
          setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
        }}
      />
    </div>
  )
}
