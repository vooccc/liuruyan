/**
 * 设置 → ACP 原生智能体工作区。
 *
 * 定位（与「算力账号」彻底隔离）：
 * - 直接以官方 Agent Client Protocol (ACP) 驱动本机官方 CLI：
 *   Antigravity (`agy acp`) / Claude Code / Codex / Gemini CLI / 自定义 CLI。
 * - 复用官方登录态与自带工具链，不抽取 OAuth 凭据、不篡改官方系统提示词、零风控。
 * - 支持同一引擎创建多个不同职责的工作角色，直接参与单聊与议事厅。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Loader2,
  LogIn,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react'
import {
  createAcpAccount,
  deleteAcpAccount,
  deleteAcpRole,
  deleteCustomAcpEngine,
  getAcpEngineBadgeMeta,
  getAcpOverview,
  launchAcpAccountLogin,
  launchAcpEngineLogin,
  probeAcpAccount,
  probeAcpEngine,
  probeAllAcpEngines,
  type AcpAccountRow,
  type AcpEngineRow,
  type AcpInstructionPreset,
  type AcpRoleRecord,
} from '../../api/acp'
import AcpEngineIcon, { LEGACY_ACP_EMOJI_AVATARS, parseAcpAvatarEngine } from '../AcpEngineIcon'
import AcpRoleEditorModal from './AcpRoleEditorModal'
import AcpCustomEngineModal from './AcpCustomEngineModal'
import './AcpSettings.css'

const PERM_BADGE_LABELS: Record<string, string> = {
  readonly: '仅只读',
  confirm: '变更前确认',
  auto: '自动执行',
}

export default function AcpSettings() {
  const [engines, setEngines] = useState<AcpEngineRow[]>([])
  const [roles, setRoles] = useState<AcpRoleRecord[]>([])
  const [presets, setPresets] = useState<AcpInstructionPreset[]>([])
  const [loading, setLoading] = useState(true)
  const [probingAll, setProbingAll] = useState(false)
  const [probingIds, setProbingIds] = useState<Record<string, boolean>>({})
  const [probingAccounts, setProbingAccounts] = useState<Record<string, boolean>>({})
  const [expandedDetails, setExpandedDetails] = useState<Record<string, boolean>>({})
  const [awaitingLoginTarget, setAwaitingLoginTarget] = useState<{
    engineId: string
    accountId: string
    label: string
  } | null>(null)
  const [addingAccountEngineId, setAddingAccountEngineId] = useState<string | null>(null)
  const [newAccountLabel, setNewAccountLabel] = useState('')
  const [creatingAccount, setCreatingAccount] = useState(false)
  const [copiedCmdId, setCopiedCmdId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)

  const [roleModalOpen, setRoleModalOpen] = useState(false)
  const [roleModalEngineId, setRoleModalEngineId] = useState<string | undefined>(undefined)
  const [editingRole, setEditingRole] = useState<AcpRoleRecord | null>(null)
  const [customModalOpen, setCustomModalOpen] = useState(false)

  const autoProbedRef = useRef(false)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => {
      setToast((cur) => (cur === msg ? null : cur))
    }, 4500)
  }, [])

  const loadOverview = useCallback(async () => {
    setError(null)
    try {
      const data = await getAcpOverview()
      setEngines(data.engines || [])
      setRoles(data.roles || [])
      setPresets(data.instruction_presets || [])
      return data.engines || []
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
      return []
    } finally {
      setLoading(false)
    }
  }, [])

  // 首屏立即渲染快检结果，随后后台无感探测所有已安装但尚未探测的引擎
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
            const updated = await probeAcpEngine(eng.id)
            setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
          } finally {
            setProbingIds((prev) => ({ ...prev, [eng.id]: false }))
          }
        }),
      )
    })
  }, [loadOverview])

  const handleProbeOne = async (engineId: string) => {
    setProbingIds((prev) => ({ ...prev, [engineId]: true }))
    setError(null)
    try {
      const updated = await probeAcpEngine(engineId, { forceQuota: true })
      setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
      if (updated.status.connected) {
        showToast(`${updated.name} 已就绪（发现 ${updated.status.catalog.models.length} 个原生模型）`)
      } else if (updated.status.auth_required) {
        showToast(`${updated.name} 需要完成官方登录`)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingIds((prev) => ({ ...prev, [engineId]: false }))
    }
  }

  const handleProbeAll = async () => {
    setProbingAll(true)
    setError(null)
    try {
      const res = await probeAllAcpEngines(true)
      setEngines(res.engines || [])
      const ready = (res.engines || []).filter((e) => e.status.connected).length
      showToast(`探测完成：${ready} 个引擎已就绪`)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingAll(false)
    }
  }

  // 点击「官方登录」后自动轮询 + 窗口切回焦点即刻检测（支持默认账号与隔离多账号）
  useEffect(() => {
    if (!awaitingLoginTarget) return undefined
    let stopped = false
    let inFlight = false
    const deadline = Date.now() + 3 * 60 * 1000 // 最长自动等待 3 分钟
    const { engineId, accountId, label } = awaitingLoginTarget

    const checkOnce = async () => {
      if (stopped || inFlight) return
      if (Date.now() > deadline) {
        setAwaitingLoginTarget(null)
        return
      }
      inFlight = true
      try {
        if (accountId && accountId !== 'default') {
          const res = await probeAcpAccount(engineId, accountId, false)
          if (stopped) return
          setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
          if (res.status.connected) {
            setAwaitingLoginTarget(null)
            const tierSuffix = res.status.account_tier ? `（${res.status.account_tier}）` : ''
            showToast(`✓ 账号「${label}」官方登录成功${tierSuffix}，已就绪`)
          }
        } else {
          const updated = await probeAcpEngine(engineId, { forceQuota: false })
          if (stopped) return
          setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
          if (updated.status.connected) {
            setAwaitingLoginTarget(null)
            const tierSuffix = updated.status.account_tier ? `（${updated.status.account_tier}）` : ''
            showToast(`✓ ${updated.name} 官方登录成功${tierSuffix}，已就绪`)
          }
        }
      } catch {
        // 静默等待下一次检测
      } finally {
        inFlight = false
      }
    }

    const timer = window.setInterval(() => {
      void checkOnce()
    }, 3000)
    const onFocus = () => {
      void checkOnce()
    }
    window.addEventListener('focus', onFocus)

    return () => {
      stopped = true
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [awaitingLoginTarget, showToast])

  const handleOfficialLogin = async (engine: AcpEngineRow) => {
    setError(null)
    try {
      const res = await launchAcpEngineLogin(engine.id)
      setAwaitingLoginTarget({ engineId: engine.id, accountId: 'default', label: engine.name })
      showToast(`已打开 ${engine.name} 官方登录终端（${res.command}），完成授权后会自动检测并切换为「已就绪」。`)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleCreateAccount = async (engine: AcpEngineRow) => {
    const label = newAccountLabel.trim()
    if (!label || creatingAccount) return
    setCreatingAccount(true)
    setError(null)
    try {
      const res = await createAcpAccount(engine.id, label)
      setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
      setNewAccountLabel('')
      setAddingAccountEngineId(null)
      showToast(`已创建隔离账号「${res.account.label}」，点击右侧「登录」即可用另一个 Google 账号独立授权。`)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setCreatingAccount(false)
    }
  }

  const handleProbeAccount = async (engineId: string, account: AcpAccountRow) => {
    const key = `${engineId}:${account.id}`
    setProbingAccounts((prev) => ({ ...prev, [key]: true }))
    setError(null)
    try {
      const res = await probeAcpAccount(engineId, account.id, true)
      setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
      if (res.status.connected) {
        showToast(`账号「${account.label}」已就绪`)
      } else if (res.status.auth_required) {
        showToast(`账号「${account.label}」尚未登录`)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingAccounts((prev) => ({ ...prev, [key]: false }))
    }
  }

  const handleLoginAccount = async (engine: AcpEngineRow, account: AcpAccountRow) => {
    setError(null)
    try {
      const res = account.is_default
        ? await launchAcpEngineLogin(engine.id)
        : await launchAcpAccountLogin(engine.id, account.id)
      setAwaitingLoginTarget({
        engineId: engine.id,
        accountId: account.id,
        label: account.label,
      })
      showToast(
        account.is_default
          ? `已打开 ${engine.name} 官方登录终端，完成授权后会自动检测。`
          : `已为「${account.label}」打开独立登录终端：${res.hint}`,
      )
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleDeleteAccount = async (engine: AcpEngineRow, account: AcpAccountRow) => {
    if (account.is_default) return
    setError(null)
    try {
      const res = await deleteAcpAccount(engine.id, account.id)
      setEngines((prev) => prev.map((x) => (x.id === res.engine.id ? res.engine : x)))
      if (res.reset_roles > 0) {
        await loadOverview()
        showToast(`已移除账号「${account.label}」，${res.reset_roles} 个关联角色已自动切回本机默认账号`)
      } else {
        showToast(`已移除隔离账号「${account.label}」`)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleCopyInstall = (engine: AcpEngineRow) => {
    navigator.clipboard?.writeText(engine.install_hint).catch(() => {})
    setCopiedCmdId(engine.id)
    window.setTimeout(() => setCopiedCmdId((cur) => (cur === engine.id ? null : cur)), 1800)
  }

  const handleOpenCreateRole = (engineId?: string) => {
    setEditingRole(null)
    setRoleModalEngineId(engineId)
    setRoleModalOpen(true)
  }

  const handleOpenEditRole = (role: AcpRoleRecord) => {
    setEditingRole(role)
    setRoleModalEngineId(role.runtime.engine)
    setRoleModalOpen(true)
  }

  const handleRoleSaved = async (saved: AcpRoleRecord) => {
    showToast(editingRole ? `已更新角色「${saved.name}」` : `已创建「${saved.name}」，现在可在单聊与议事厅直接选用`)
    await loadOverview()
  }

  const handleDeleteRole = async (role: AcpRoleRecord) => {
    try {
      await deleteAcpRole(role.id)
      showToast(`已移除 ACP 角色「${role.name}」`)
      await loadOverview()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleDeleteCustomEngine = async (engine: AcpEngineRow) => {
    try {
      await deleteCustomAcpEngine(engine.id)
      showToast(`已移除自定义引擎「${engine.name}」`)
      await loadOverview()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const connectedCount = engines.filter((e) => e.status.connected).length
  const installedCount = engines.filter((e) => e.status.installed).length

  if (loading) {
    return (
      <div className="acp-page">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 24, color: 'var(--text-secondary)', fontSize: 13 }}>
          <Loader2 size={15} className="spin" />
          <span>正在检测本机 ACP 官方引擎…</span>
        </div>
      </div>
    )
  }

  return (
    <div className="acp-page">
      {/* 顶部工作区头 */}
      <header className="acp-hero">
        <div className="acp-hero-left">
          <div className="acp-hero-title-row">
            <h2 className="acp-hero-title">ACP 原生智能体</h2>
            <span className="acp-hero-pill">
              {connectedCount} 已就绪 · {installedCount} / {engines.length} 已安装
            </span>
            {roles.length > 0 && (
              <span className="acp-hero-pill">
                {roles.length} 个工作角色
              </span>
            )}
          </div>
          <p className="acp-hero-sub">
            通过官方 Agent Client Protocol 将 Antigravity、Claude Code、Codex、Gemini CLI 接入为柳如烟的原生工作角色，
            直接参与单聊与议事厅并行协作。
          </p>
          <div className="acp-compliance-strip">
            <ShieldCheck size={13.5} />
            <span>原厂 CLI 直连 · 沿用本机官方登录与原生工具 · 不提取凭据、不替换官方系统提示词，与「算力账号」完全隔离</span>
          </div>
        </div>

        <div className="acp-hero-actions">
          <button
            type="button"
            className="acp-btn"
            onClick={() => void handleProbeAll()}
            disabled={probingAll}
          >
            {probingAll ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
            <span>探测全部</span>
          </button>
          <button
            type="button"
            className="acp-btn acp-btn-primary"
            onClick={() => handleOpenCreateRole()}
          >
            <UserPlus size={13.5} />
            <span>新建 ACP 角色</span>
          </button>
        </div>
      </header>

      {error && <div className="acp-error-banner">{error}</div>}
      {toast && (
        <div className="acp-toast">
          <span>{toast}</span>
          <button
            type="button"
            style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 11, opacity: 0.75 }}
            onClick={() => setToast(null)}
          >
            知道了
          </button>
        </div>
      )}

      {/* 区块一：官方 ACP 引擎矩阵 */}
      <section className="acp-section">
        <div className="acp-section-head">
          <div className="acp-section-title-group">
            <h3 className="acp-section-title">本机 ACP 引擎</h3>
            <span className="acp-section-hint">同一引擎可创建多个不同职责的工作角色</span>
          </div>
          <button
            type="button"
            className="acp-btn acp-btn-sm acp-btn-soft"
            onClick={() => setCustomModalOpen(true)}
          >
            <Plus size={13} />
            <span>自定义 CLI 引擎</span>
          </button>
        </div>

        <div className="acp-engine-grid">
          {engines.map((engine) => {
            const st = engine.status
            const isAwaitingLogin = awaitingLoginTarget?.engineId === engine.id
            const isProbing = Boolean(probingIds[engine.id]) || probingAll
            const detailsOpen = Boolean(expandedDetails[engine.id])
            const modelCount = st.catalog?.models?.length || 0
            const thoughtCount = st.catalog?.thought_levels?.length || 0
            const accounts = engine.accounts || []
            const showMultiAccountPanel = Boolean(engine.supports_multi_account && st.installed)

            const pillClass = isAwaitingLogin
              ? 'is-installed'
              : st.connected
                ? 'is-ready'
                : st.auth_required
                  ? 'is-auth'
                  : st.installed
                    ? 'is-installed'
                    : 'is-missing'
            const pillLabel = isAwaitingLogin
              ? '等待完成登录…'
              : isProbing
                ? '探测中…'
                : st.connected
                  ? '已就绪'
                  : st.auth_required
                    ? '需官方登录'
                    : st.installed
                      ? '已安装'
                      : '未安装'

            return (
              <article
                key={engine.id}
                className={`acp-engine-card ${st.connected ? 'is-connected' : ''}`}
              >
                <div className="acp-engine-top">
                  <div className="acp-engine-identity">
                    <div className="acp-engine-icon">
                      <AcpEngineIcon engineId={engine.id} size={22} />
                    </div>
                    <div className="acp-engine-name-wrap">
                      <div className="acp-engine-name-line">
                        <span className="acp-engine-name">{engine.name}</span>
                        <span className="acp-engine-vendor">{engine.vendor}</span>
                        {st.cli_version && (
                          <span className="acp-version-tag">v{st.cli_version}</span>
                        )}
                      </div>
                      <p className="acp-engine-tagline">{engine.tagline}</p>
                    </div>
                  </div>

                  <span className={`acp-status-pill ${pillClass}`}>
                    {isProbing || isAwaitingLogin ? (
                      <Loader2 size={10} className="spin" />
                    ) : (
                      <span className="acp-status-dot" />
                    )}
                    <span>{pillLabel}</span>
                  </span>
                </div>

                {/* 已登录账号 / 套餐 / 额度摘要（单账号引擎展示简版；多账号引擎由下方账号列表展示） */}
                {!showMultiAccountPanel && st.connected && (st.account_label || st.account_tier || (st.quota_buckets && st.quota_buckets.length > 0)) && (
                  <div className="acp-account-strip">
                    <div className="acp-account-main">
                      <Check size={12} className="acp-account-check" />
                      <span>{st.account_label || '已通过官方认证'}</span>
                      {st.account_tier && (
                        <span className="acp-tier-pill">{st.account_tier}</span>
                      )}
                    </div>
                    {st.quota_buckets && st.quota_buckets.length > 0 && (
                      <div className="acp-quota-row">
                        {st.quota_buckets.map((b) => (
                          <span key={b.id} className="acp-quota-pill" title={b.reset_time ? `重置时间：${b.reset_time}` : undefined}>
                            {b.label} {b.remaining_percent}%
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* 多账号隔离面板（Antigravity 官方 --gemini-dir 目录隔离，零凭据提取） */}
                {showMultiAccountPanel && (
                  <div className="acp-accounts-box">
                    <div className="acp-accounts-head">
                      <span className="acp-accounts-title">
                        <Users size={12} />
                        <span>账号档案 ({accounts.length})</span>
                      </span>
                      {addingAccountEngineId === engine.id ? (
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm acp-btn-soft"
                          style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                          onClick={() => {
                            setAddingAccountEngineId(null)
                            setNewAccountLabel('')
                          }}
                        >
                          取消
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm acp-btn-soft"
                          style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                          onClick={() => {
                            setAddingAccountEngineId(engine.id)
                            setNewAccountLabel('')
                          }}
                        >
                          <Plus size={11} />
                          <span>添加账号</span>
                        </button>
                      )}
                    </div>

                    {addingAccountEngineId === engine.id && (
                      <div className="acp-account-add-row">
                        <input
                          className="acp-input acp-account-add-input"
                          value={newAccountLabel}
                          onChange={(e) => setNewAccountLabel(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              void handleCreateAccount(engine)
                            }
                          }}
                          placeholder="输入区分备注，如：工作号 / 备用号"
                          maxLength={40}
                          autoFocus
                        />
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm acp-btn-primary"
                          style={{ height: 28, padding: '0 10px' }}
                          disabled={!newAccountLabel.trim() || creatingAccount}
                          onClick={() => void handleCreateAccount(engine)}
                        >
                          {creatingAccount ? <Loader2 size={11} className="spin" /> : '创建'}
                        </button>
                      </div>
                    )}

                    <div className="acp-accounts-list">
                      {accounts.map((acc) => {
                        const accSt = acc.status
                        const accKey = `${engine.id}:${acc.id}`
                        const accProbing = Boolean(probingAccounts[accKey]) || (acc.is_default && isProbing) || probingAll
                        const accAwaiting =
                          awaitingLoginTarget?.engineId === engine.id &&
                          awaitingLoginTarget?.accountId === acc.id
                        const dotCls = accAwaiting
                          ? 'is-installed'
                          : accSt.connected
                            ? 'is-ready'
                            : accSt.auth_required
                              ? 'is-auth'
                              : 'is-installed'

                        return (
                          <div key={acc.id} className="acp-account-item">
                            <div className="acp-account-item-info">
                              <div className="acp-account-item-top">
                                <span className={`acp-account-dot ${dotCls}`} />
                                <span className="acp-account-item-label">{acc.label}</span>
                                {accSt.account_tier && (
                                  <span className="acp-tier-pill">{accSt.account_tier}</span>
                                )}
                                {!accSt.connected && (
                                  <span className="acp-account-state-text">
                                    {accAwaiting
                                      ? '等待登录…'
                                      : accProbing
                                        ? '检测中…'
                                        : accSt.auth_required
                                          ? '未登录'
                                          : '待检测'}
                                  </span>
                                )}
                              </div>
                              {accSt.connected && accSt.quota_buckets && accSt.quota_buckets.length > 0 && (
                                <div className="acp-quota-row">
                                  {accSt.quota_buckets.map((b) => (
                                    <span
                                      key={b.id}
                                      className="acp-quota-pill"
                                      title={b.reset_time ? `重置时间：${b.reset_time}` : undefined}
                                    >
                                      {b.label} {b.remaining_percent}%
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>

                            <div className="acp-account-item-actions">
                              <button
                                type="button"
                                className="acp-btn acp-btn-icon acp-btn-soft"
                                style={{ width: 24, height: 24 }}
                                disabled={accProbing}
                                onClick={() => void handleProbeAccount(engine.id, acc)}
                                title="刷新该账号登录态与额度"
                              >
                                {accProbing ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                              </button>
                              <button
                                type="button"
                                className={`acp-btn acp-btn-sm ${!accSt.connected ? 'acp-btn-primary' : 'acp-btn-soft'}`}
                                style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                                onClick={() => void handleLoginAccount(engine, acc)}
                                title={accSt.connected ? '重新登录或切换该目录的官方账号' : '在终端中登录该账号'}
                              >
                                <LogIn size={11} />
                                <span>{accSt.connected ? '重登' : '登录'}</span>
                              </button>
                              {!acc.is_default && (
                                <button
                                  type="button"
                                  className="acp-btn acp-btn-danger-ghost"
                                  style={{ width: 24, height: 24 }}
                                  onClick={() => void handleDeleteAccount(engine, acc)}
                                  title="删除该隔离账号档案"
                                >
                                  <Trash2 size={11.5} />
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>

                    {accounts.length > 1 && (
                      <div className="acp-accounts-footnote">
                        各账号目录物理隔离，在角色编辑页按需手动绑定（不自动轮询切号）；试用或活动号请避免高并发同时刷额度。
                      </div>
                    )}
                  </div>
                )}

                {isAwaitingLogin && (
                  <div className="acp-notice-inline" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <span>
                      已在终端拉起「{awaitingLoginTarget?.label}」官方登录，完成授权后切回此窗口会自动更新状态…
                    </span>
                    <button
                      type="button"
                      className="acp-btn acp-btn-sm acp-btn-soft"
                      style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                      onClick={() => setAwaitingLoginTarget(null)}
                    >
                      停止等待
                    </button>
                  </div>
                )}

                {/* 能力摘要 chips */}
                <div className="acp-engine-meta">
                  {st.connected && modelCount > 0 && (
                    <span className="acp-meta-chip">
                      <Sparkles size={11} />
                      <span>{modelCount} 个原生模型</span>
                    </span>
                  )}
                  {st.connected && thoughtCount > 0 && (
                    <span className="acp-meta-chip">思考强度可调</span>
                  )}
                  {st.capabilities?.resume_session && (
                    <span className="acp-meta-chip">断线续接</span>
                  )}
                  {st.capabilities?.steering && (
                    <span className="acp-meta-chip">支持实时插话</span>
                  )}
                  {engine.role_count > 0 && (
                    <span className="acp-meta-chip">已建 {engine.role_count} 个角色</span>
                  )}
                </div>

                {/* 需登录或异常提示（克制简洁，不堆红框） */}
                {st.auth_required && (
                  <div className="acp-notice-inline is-amber">
                    {st.auth_message && st.auth_message.includes('migrate to the Antigravity')
                      ? 'Google 个人账号已统一迁移至 Antigravity，建议直接使用 Antigravity 卡片；企业 / GCP 账号可完成登录后使用。'
                      : `尚未登录官方账号。点击下方「官方登录」在终端完成授权，柳如烟不触碰任何凭据。`}
                  </div>
                )}

                {!st.installed && (
                  <div className="acp-install-cmd" title={engine.install_hint}>
                    <code>{engine.install_hint}</code>
                    <button
                      type="button"
                      className="acp-btn acp-btn-icon acp-btn-soft"
                      style={{ width: 24, height: 24 }}
                      onClick={() => handleCopyInstall(engine)}
                      title="复制安装命令"
                    >
                      {copiedCmdId === engine.id ? <Check size={12} /> : <Copy size={12} />}
                    </button>
                  </div>
                )}

                {st.installed && st.error && !st.auth_required && (
                  <div className="acp-notice-inline">{st.error}</div>
                )}

                {/* 可折叠技术细节 */}
                {detailsOpen && (
                  <div className="acp-engine-details">
                    <div>启动命令：<code>{engine.primary_command}</code></div>
                    {st.resolved_command && (
                      <div>解析路径：<code>{st.resolved_command}</code></div>
                    )}
                    <div>登录命令：<code>{engine.login_command_display}</code></div>
                    {st.installed && st.connected && (
                      <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', gap: 8 }}>
                        <button
                          type="button"
                          className="acp-btn acp-btn-sm"
                          style={{ height: 24, padding: '0 8px', fontSize: 11 }}
                          onClick={() => void handleOfficialLogin(engine)}
                        >
                          <LogIn size={11} />
                          <span>切换 / 重新登录</span>
                        </button>
                      </div>
                    )}
                    {engine.docs_url && (
                      <div>
                        <a
                          href={engine.docs_url}
                          target="_blank"
                          rel="noreferrer"
                          style={{ color: 'var(--primary-color)', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                        >
                          <span>官方文档</span>
                          <ExternalLink size={11} />
                        </a>
                      </div>
                    )}
                  </div>
                )}

                {/* 底部操作栏 */}
                <div className="acp-engine-foot">
                  <div className="acp-engine-foot-left">
                    {st.installed && (
                      <button
                        type="button"
                        className="acp-btn acp-btn-sm acp-btn-soft"
                        onClick={() => void handleProbeOne(engine.id)}
                        disabled={isProbing}
                        title="重新探测登录态与原生模型列表"
                      >
                        {isProbing ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                        <span>刷新</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="acp-btn acp-btn-sm acp-btn-soft"
                      onClick={() =>
                        setExpandedDetails((prev) => ({ ...prev, [engine.id]: !prev[engine.id] }))
                      }
                    >
                      {detailsOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                      <span>详情</span>
                    </button>
                    {!engine.builtin && (
                      <button
                        type="button"
                        className="acp-btn acp-btn-danger-ghost"
                        onClick={() => void handleDeleteCustomEngine(engine)}
                        title="删除自定义引擎"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>

                  <div className="acp-engine-foot-right">
                    {st.installed && (st.auth_required || !st.connected) && (
                      <button
                        type="button"
                        className={`acp-btn acp-btn-sm ${st.auth_required ? 'acp-btn-primary' : ''}`}
                        onClick={() => void handleOfficialLogin(engine)}
                      >
                        <LogIn size={12} />
                        <span>官方登录</span>
                      </button>
                    )}
                    {st.installed && (
                      <button
                        type="button"
                        className={`acp-btn acp-btn-sm ${st.connected ? 'acp-btn-primary' : ''}`}
                        onClick={() => handleOpenCreateRole(engine.id)}
                      >
                        <Plus size={12.5} />
                        <span>创建角色</span>
                      </button>
                    )}
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      </section>

      {/* 区块二：我的 ACP 工作角色 */}
      <section className="acp-section">
        <div className="acp-section-head">
          <div className="acp-section-title-group">
            <h3 className="acp-section-title">我的 ACP 工作角色</h3>
            <span className="acp-section-hint">创建后自动出现在单聊角色列表与议事厅选人面板</span>
          </div>
          {roles.length > 0 && (
            <button
              type="button"
              className="acp-btn acp-btn-sm"
              onClick={() => handleOpenCreateRole()}
            >
              <Plus size={12.5} />
              <span>新增角色</span>
            </button>
          )}
        </div>

        {roles.length === 0 ? (
          <div className="acp-roles-empty">
            <div className="acp-roles-empty-title">还没有创建 ACP 工作角色</div>
            <div className="acp-roles-empty-sub">
              点击上方任意引擎卡片的「创建角色」，即可把它接入为正式角色——可以给同一个引擎配置不同工作职责（例如「架构评审」「工程实现」「严格审校」），拉进议事厅并行盲答或在独立 Worktree 沙箱里写代码。
            </div>
            <button
              type="button"
              className="acp-btn acp-btn-primary"
              onClick={() => handleOpenCreateRole()}
            >
              <UserPlus size={13.5} />
              <span>立即创建第一个 ACP 角色</span>
            </button>
          </div>
        ) : (
          <div className="acp-role-list">
            {roles.map((role) => {
              const badge = getAcpEngineBadgeMeta(role.runtime.engine)
              const permLabel = role.runtime.permission_mode
                ? PERM_BADGE_LABELS[role.runtime.permission_mode]
                : '跟随会话权限'
              const roleEngine = engines.find((e) => e.id === role.runtime.engine)
              const boundAccount = role.runtime.account_id
                ? roleEngine?.accounts?.find((a) => a.id === role.runtime.account_id)
                : null

              const useBrandIcon =
                !role.avatar
                || Boolean(parseAcpAvatarEngine(role.avatar))
                || LEGACY_ACP_EMOJI_AVATARS.has(role.avatar.trim())

              return (
                <div key={role.id} className="acp-role-row">
                  <div className="acp-role-avatar">
                    {useBrandIcon ? (
                      <AcpEngineIcon engineId={parseAcpAvatarEngine(role.avatar) || role.runtime.engine} size={22} />
                    ) : (
                      <span>{role.avatar}</span>
                    )}
                  </div>
                  <div className="acp-role-body">
                    <div className="acp-role-title-line">
                      <span className="acp-role-name">{role.name}</span>
                      <span className="acp-engine-badge">
                        <AcpEngineIcon engineId={role.runtime.engine} size={12} />
                        <span>ACP · {badge.name}</span>
                      </span>
                    </div>
                    <div className="acp-role-brief">
                      {role.runtime.instructions
                        ? role.runtime.instructions
                        : role.description || '纯原生模式（零附加提示词）'}
                    </div>
                    <div className="acp-role-chips">
                      {boundAccount && !boundAccount.is_default && (
                        <span className="acp-meta-chip">
                          账号：{boundAccount.label}
                        </span>
                      )}
                      <span className="acp-meta-chip">
                        模型：{role.runtime.model || 'CLI 默认'}
                      </span>
                      {role.runtime.thought_level && (
                        <span className="acp-meta-chip">
                          思考：{role.runtime.thought_level}
                        </span>
                      )}
                      <span className="acp-meta-chip">{permLabel}</span>
                    </div>
                  </div>
                  <div className="acp-role-actions">
                    <button
                      type="button"
                      className="acp-btn acp-btn-icon acp-btn-soft"
                      onClick={() => handleOpenEditRole(role)}
                      title="编辑角色"
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      className="acp-btn acp-btn-danger-ghost"
                      onClick={() => void handleDeleteRole(role)}
                      title="删除角色"
                    >
                      <Trash2 size={13.5} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      <AcpRoleEditorModal
        open={roleModalOpen}
        engines={engines}
        presets={presets}
        initialEngineId={roleModalEngineId}
        editingRole={editingRole}
        onClose={() => setRoleModalOpen(false)}
        onSaved={(role) => void handleRoleSaved(role)}
        onEngineUpdated={(updated) => {
          setEngines((prev) => prev.map((x) => (x.id === updated.id ? updated : x)))
        }}
      />

      <AcpCustomEngineModal
        open={customModalOpen}
        onClose={() => setCustomModalOpen(false)}
        onAdded={(added) => {
          setEngines((prev) => [...prev, added])
          showToast(`已添加自定义引擎「${added.name}」`)
        }}
      />
    </div>
  )
}
