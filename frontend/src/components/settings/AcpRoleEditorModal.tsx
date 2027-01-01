/**
 * ACP 工作角色创建 / 编辑弹窗。
 *
 * 支持同一引擎创建多个不同职责的工作角色（类似 Antumi 的工位模式）：
 * - 选引擎、名字、头像
 * - 选该引擎官方账号下的默认模型与思考强度（自动跟随实时探测结果）
 * - 写一段可选的工作职责（仅在新会话首轮作为简短工作简报发送，不篡改官方系统提示词）
 * - 选默认权限档位（跟随会话 / 只读 / 变更前确认 / 自动）
 */
import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, ChevronRight, Loader2, LogIn, Plus, RefreshCw, ShieldCheck, X } from 'lucide-react'
import {
  createAcpAccount,
  createAcpRole,
  launchAcpAccountLogin,
  launchAcpEngineLogin,
  probeAcpAccount,
  probeAcpEngine,
  updateAcpRole,
  type AcpEngineRow,
  type AcpInstructionPreset,
  type AcpPermissionMode,
  type AcpRoleRecord,
} from '../../api/acp'
import { invalidateAcpOptionsCache } from '../AcpRoleModelPicker'

import AcpEngineIcon, { LEGACY_ACP_EMOJI_AVATARS, parseAcpAvatarEngine } from '../AcpEngineIcon'
import { useI18n, t as tGlobal } from '../../i18n'

const AVATAR_EMOJI_PRESETS = ['🏗️', '🔍', '🧪', '⚡', '🛠️', '📐', '🧭', '🛡️']

const PERMISSION_OPTIONS: Array<{ value: '' | AcpPermissionMode; label: string; hint: string }> = [
  { value: '', get label() { return tGlobal('settingsConnect.acpRole.perm.inherit.label') }, get hint() { return tGlobal('settingsConnect.acpRole.perm.inherit.hint') } },
  { value: 'readonly', get label() { return tGlobal('settingsConnect.acpRole.perm.readonly.label') }, get hint() { return tGlobal('settingsConnect.acpRole.perm.readonly.hint') } },
  { value: 'confirm', get label() { return tGlobal('settingsConnect.acpRole.perm.confirm.label') }, get hint() { return tGlobal('settingsConnect.acpRole.perm.confirm.hint') } },
  { value: 'auto', get label() { return tGlobal('settingsConnect.acpRole.perm.auto.label') }, get hint() { return tGlobal('settingsConnect.acpRole.perm.auto.hint') } },
]

interface AcpRoleEditorModalProps {
  open: boolean
  engines: AcpEngineRow[]
  presets: AcpInstructionPreset[]
  initialEngineId?: string
  initialAccountId?: string
  editingRole?: AcpRoleRecord | null
  onClose: () => void
  onSaved: (role: AcpRoleRecord) => void
  onEngineUpdated?: (engine: AcpEngineRow) => void
}

export default function AcpRoleEditorModal({
  open,
  engines,
  presets,
  initialEngineId,
  initialAccountId,
  editingRole,
  onClose,
  onSaved,
  onEngineUpdated,
}: AcpRoleEditorModalProps) {
  const { t: tr } = useI18n()
  const isEditing = Boolean(editingRole)

  const defaultEngine = useMemo(() => {
    if (editingRole?.runtime?.engine) return editingRole.runtime.engine
    if (initialEngineId && engines.some((e) => e.id === initialEngineId)) return initialEngineId
    const firstConnected = engines.find(
      (e) => e.status.connected || (e.accounts || []).some((a) => a.status.connected),
    )
    const firstInstalled = engines.find((e) => e.status.installed)
    return firstConnected?.id || firstInstalled?.id || engines[0]?.id || 'antigravity'
  }, [editingRole, initialEngineId, engines])

  const [engineId, setEngineId] = useState(defaultEngine)
  const [accountId, setAccountId] = useState('')
  const [name, setName] = useState('')
  const [avatar, setAvatar] = useState(`acp:${defaultEngine}`)
  const [description, setDescription] = useState('')
  const [model, setModel] = useState('')
  const [thoughtLevel, setThoughtLevel] = useState('')
  const [permissionMode, setPermissionMode] = useState<'' | AcpPermissionMode>('')
  const [instructions, setInstructions] = useState('')
  const [includeCustomizations, setIncludeCustomizations] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)

  const [probingEngine, setProbingEngine] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [addingAccount, setAddingAccount] = useState(false)
  const [newAccountLabel, setNewAccountLabel] = useState('')
  const [creatingAccount, setCreatingAccount] = useState(false)
  const [awaitingLogin, setAwaitingLogin] = useState<{
    engineId: string
    accountId: string
    label: string
    startedAt: number
  } | null>(null)
  const [inlineNotice, setInlineNotice] = useState<string | null>(null)

  const activeEngine = useMemo(
    () => engines.find((e) => e.id === engineId) || engines[0] || null,
    [engines, engineId],
  )

  useEffect(() => {
    if (!open) return
    setError(null)
    setInlineNotice(null)
    setAddingAccount(false)
    setNewAccountLabel('')
    setAwaitingLogin(null)
    setShowAdvanced(false)
    if (editingRole) {
      const rt = editingRole.runtime
      setEngineId(rt.engine)
      setAccountId(rt.account_id || '')
      setName(editingRole.name || '')
      const rawAv = editingRole.avatar || ''
      const normalizedAv = !rawAv || LEGACY_ACP_EMOJI_AVATARS.has(rawAv.trim())
        ? `acp:${rt.engine}`
        : rawAv
      setAvatar(normalizedAv)
      setDescription(editingRole.description || '')
      setModel(rt.model || '')
      setThoughtLevel(rt.thought_level || '')
      setPermissionMode(rt.permission_mode || '')
      setInstructions(rt.instructions || '')
      setIncludeCustomizations(Boolean(rt.include_default_customizations))
    } else {
      const eng = engines.find((e) => e.id === defaultEngine) || engines[0]
      const eid = eng?.id || 'antigravity'
      setEngineId(eid)
      const validInitAcc =
        initialAccountId && (eng?.accounts || []).some((a) => a.id === initialAccountId && !a.is_default)
          ? initialAccountId
          : ''
      setAccountId(validInitAcc)
      setName('')
      setAvatar(`acp:${eid}`)
      setDescription('')
      setModel('')
      setThoughtLevel('')
      setPermissionMode('')
      setInstructions('')
      setIncludeCustomizations(false)
    }
  }, [open, editingRole, defaultEngine, initialAccountId, engines])

  // 打开弹窗、切引擎或切账号时，若目标引擎/账号已安装但尚未探测过，自动轻探测拉一次模型目录
  useEffect(() => {
    if (!open || !activeEngine || !activeEngine.status.installed || probingEngine) return
    const targetAcc = accountId && activeEngine.supports_multi_account
      ? (activeEngine.accounts || []).find((a) => a.id === accountId)
      : null
    if (targetAcc && !targetAcc.is_default && !targetAcc.status.probed) {
      let cancelled = false
      setProbingEngine(true)
      probeAcpAccount(activeEngine.id, targetAcc.id, false)
        .then((res) => {
          if (!cancelled) onEngineUpdated?.(res.engine)
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setProbingEngine(false)
        })
      return () => {
        cancelled = true
      }
    }
    if (!activeEngine.status.probed) {
      let cancelled = false
      setProbingEngine(true)
      probeAcpEngine(activeEngine.id, { includeAccounts: Boolean(activeEngine.supports_multi_account) })
        .then((next) => {
          if (!cancelled) onEngineUpdated?.(next)
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setProbingEngine(false)
        })
      return () => {
        cancelled = true
      }
    }
    return undefined
  }, [open, activeEngine?.id, accountId])

  useEffect(() => {
    if (!open) return undefined
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  // 弹窗内原地拉起官方登录后，自动轮询 + 聚焦探测登录态与模型目录
  useEffect(() => {
    if (!open || !awaitingLogin) return undefined
    let stopped = false
    let inFlight = false
    const { engineId: targetEngineId, accountId: targetAccountId, label, startedAt } = awaitingLogin

    const checkOnce = async (fromFocus: boolean) => {
      if (stopped || inFlight) return
      if (fromFocus && Date.now() - startedAt < 2500) return
      inFlight = true
      try {
        if (targetAccountId && targetAccountId !== 'default') {
          const res = await probeAcpAccount(targetEngineId, targetAccountId, true)
          if (stopped) return
          invalidateAcpOptionsCache(targetEngineId)
          onEngineUpdated?.(res.engine)
          if (res.status.connected) {
            setAwaitingLogin(null)
            setInlineNotice(tr('settingsConnect.acpRole.notice.accountLoggedIn', { label: label }))
          }
        } else {
          const updated = await probeAcpEngine(targetEngineId, { forceQuota: true })
          if (stopped) return
          invalidateAcpOptionsCache(targetEngineId)
          onEngineUpdated?.(updated)
          if (updated.status.connected) {
            setAwaitingLogin(null)
            setInlineNotice(tr('settingsConnect.acpRole.notice.engineLoggedIn', { name: updated.name }))
          }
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
  }, [open, awaitingLogin, onEngineUpdated])

  if (!open) return null

  const engineAccounts = activeEngine?.supports_multi_account ? (activeEngine.accounts || []) : []
  const selectedAccountRow = accountId
    ? engineAccounts.find((a) => a.id === accountId)
    : engineAccounts.find((a) => a.is_default)
  const effectiveStatus = selectedAccountRow?.status?.probed
    ? selectedAccountRow.status
    : activeEngine?.status
  const catalog = effectiveStatus?.catalog
  const models = catalog?.models || []
  const thoughtLevels = catalog?.thought_levels || []

  const handleEnginePick = (nextId: string) => {
    setEngineId(nextId)
    setAccountId('')
    setModel('')
    setThoughtLevel('')
    setAddingAccount(false)
    setNewAccountLabel('')
    setInlineNotice(null)
    if (!isEditing || parseAcpAvatarEngine(avatar)) {
      setAvatar(`acp:${nextId}`)
    }
  }

  const handleCreateAccountInline = async () => {
    const label = newAccountLabel.trim()
    if (!activeEngine || !label || creatingAccount) return
    setCreatingAccount(true)
    setError(null)
    setInlineNotice(null)
    try {
      const res = await createAcpAccount(activeEngine.id, label)
      onEngineUpdated?.(res.engine)
      setAccountId(res.account.id)
      setNewAccountLabel('')
      setAddingAccount(false)
      invalidateAcpOptionsCache(activeEngine.id)
      try {
        await launchAcpAccountLogin(activeEngine.id, res.account.id)
        setAwaitingLogin({
          engineId: activeEngine.id,
          accountId: res.account.id,
          label: res.account.label,
          startedAt: Date.now(),
        })
        setInlineNotice(tr('settingsConnect.acpRole.notice.accountCreatedLogin', { label: res.account.label }))
      } catch (loginExc) {
        const msg = loginExc instanceof Error ? loginExc.message : String(loginExc)
        setInlineNotice(tr('settingsConnect.acpRole.notice.accountCreatedManual', { label: res.account.label, error: msg }))
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setCreatingAccount(false)
    }
  }

  const handleLaunchInlineLogin = async () => {
    if (!activeEngine) return
    setError(null)
    setInlineNotice(null)
    try {
      if (accountId && accountId !== 'default') {
        const acc = engineAccounts.find((a) => a.id === accountId)
        await launchAcpAccountLogin(activeEngine.id, accountId)
        setAwaitingLogin({
          engineId: activeEngine.id,
          accountId,
          label: acc?.label || accountId,
          startedAt: Date.now(),
        })
        setInlineNotice(tr('settingsConnect.acpRole.notice.accountLoginOpened', { label: acc?.label || accountId }))
      } else {
        await launchAcpEngineLogin(activeEngine.id)
        setAwaitingLogin({
          engineId: activeEngine.id,
          accountId: 'default',
          label: activeEngine.name,
          startedAt: Date.now(),
        })
        setInlineNotice(tr('settingsConnect.acpRole.notice.engineLoginOpened', { name: activeEngine.name }))
      }
      invalidateAcpOptionsCache(activeEngine.id)
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    }
  }

  const handleRefreshOptions = async () => {
    if (!activeEngine || probingEngine) return
    setProbingEngine(true)
    setError(null)
    try {
      if (accountId && accountId !== 'default') {
        const res = await probeAcpAccount(activeEngine.id, accountId, false)
        onEngineUpdated?.(res.engine)
      } else {
        const next = await probeAcpEngine(activeEngine.id)
        onEngineUpdated?.(next)
      }
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setProbingEngine(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeEngine) return
    setSaving(true)
    setError(null)
    try {
      const payload = {
        engine: activeEngine.id,
        account_id: accountId || null,
        name: name.trim() || undefined,
        avatar: avatar.trim() || activeEngine.default_avatar,
        description: description.trim() || undefined,
        model: model || null,
        thought_level: thoughtLevel || null,
        permission_mode: permissionMode || null,
        instructions: instructions.trim(),
        include_default_customizations: includeCustomizations,
      }
      const res = editingRole
        ? await updateAcpRole(editingRole.id, payload)
        : await createAcpRole(payload)
      onSaved(res.role)
      onClose()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : String(exc))
    } finally {
      setSaving(false)
    }
  }

  return createPortal(
    <div className="acp-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <form className="acp-modal" onSubmit={handleSubmit}>
        <div className="acp-modal-head">
          <h3 className="acp-modal-title">
            {isEditing ? tr('settingsConnect.acpRole.titleEdit', { name: editingRole?.name }) : tr('settingsConnect.acpRole.titleCreate')}
          </h3>
          <button type="button" className="acp-btn acp-btn-icon acp-btn-soft" onClick={onClose} title={tr('settingsConnect.acpRole.closeTitle')}>
            <X size={15} />
          </button>
        </div>

        <div className="acp-modal-body">
          {error && <div className="acp-error-banner">{error}</div>}

          {/* 1. 选择底层引擎 */}
          <div className="acp-field">
            <span className="acp-label">
              <span>{tr('settingsConnect.acpRole.engineLabel')}</span>
              <span className="acp-label-sub">{tr('settingsConnect.acpRole.engineSub')}</span>
            </span>
            <div className="acp-engine-selector">
              {engines.map((eng) => {
                const selected = eng.id === engineId
                const engConnected = eng.status.connected || (eng.accounts || []).some((a) => a.status.connected)
                return (
                  <button
                    key={eng.id}
                    type="button"
                    className={`acp-engine-option ${selected ? 'is-active' : ''}`}
                    onClick={() => handleEnginePick(eng.id)}
                  >
                    <AcpEngineIcon engineId={eng.id} size={20} />
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 12.5 }}>{eng.name}</div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                        {engConnected
                          ? tr('settingsConnect.acpRole.engineStatus.connected')
                          : eng.status.auth_required
                            ? tr('settingsConnect.acpRole.engineStatus.authRequired')
                            : eng.status.installed
                              ? tr('settingsConnect.acpRole.engineStatus.installed')
                              : tr('settingsConnect.acpRole.engineStatus.missing')}
                      </div>
                    </span>
                  </button>
                )
              })}
            </div>
          </div>

          {/* 1.5 多账号绑定（所有支持目录隔离多账号的引擎：Antigravity / Codex；支持原地新增并登录） */}
          {activeEngine?.supports_multi_account && engineAccounts.length > 0 && (
            <div className="acp-field">
              <span className="acp-label">
                <span>{tr('settingsConnect.acpRole.accountLabel')}</span>
                <span className="acp-label-sub">
                  {tr('settingsConnect.acpRole.accountSub')}
                </span>
              </span>
              <div className="acp-seg-group">
                {engineAccounts.map((acc) => {
                  const val = acc.is_default ? '' : acc.id
                  const isActive = accountId === val
                  const concreteId =
                    acc.status.account_label &&
                    acc.status.account_label !== acc.label &&
                    !acc.status.account_label.includes('官方账号')
                      ? acc.status.account_label
                      : null
                  const subTag = concreteId
                    ? concreteId
                    : acc.status.connected
                      ? (acc.status.account_tier || tr('settingsConnect.acpRole.accountReady'))
                      : acc.status.auth_required
                        ? tr('settingsConnect.acpRole.accountSignedOut')
                        : ''
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      className={`acp-seg-btn ${isActive ? 'is-active' : ''}`}
                      title={concreteId ? `${acc.label}（${concreteId}）` : acc.label}
                      onClick={() => setAccountId(val)}
                    >
                      <span>{acc.label}</span>
                      {subTag ? ` · ${subTag.length > 22 ? `${subTag.slice(0, 20)}…` : subTag}` : ''}
                    </button>
                  )
                })}
                {!addingAccount && (
                  <button
                    type="button"
                    className="acp-seg-btn"
                    style={{ borderStyle: 'dashed', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                    onClick={() => {
                      setAddingAccount(true)
                      setError(null)
                    }}
                  >
                    <Plus size={12} />
                    <span>{tr('settingsConnect.acpRole.addAccount')}</span>
                  </button>
                )}
              </div>

              {addingAccount && (
                <div className="acp-account-add-row" style={{ marginTop: 4 }}>
                  <input
                    type="text"
                    className="acp-input acp-account-add-input"
                    value={newAccountLabel}
                    onChange={(e) => setNewAccountLabel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        void handleCreateAccountInline()
                      } else if (e.key === 'Escape') {
                        e.stopPropagation()
                        setAddingAccount(false)
                        setNewAccountLabel('')
                      }
                    }}
                    placeholder={tr('settingsConnect.acpRole.addAccountPlaceholder')}
                    maxLength={40}
                    autoFocus
                  />
                  <button
                    type="button"
                    className="acp-btn acp-btn-sm acp-btn-primary"
                    style={{ height: 28, padding: '0 10px' }}
                    disabled={!newAccountLabel.trim() || creatingAccount}
                    onClick={() => void handleCreateAccountInline()}
                  >
                    {creatingAccount ? <Loader2 size={11} className="spin" /> : tr('settingsConnect.acpRole.createAndLogin')}
                  </button>
                  <button
                    type="button"
                    className="acp-btn acp-btn-sm acp-btn-soft"
                    style={{ height: 28, padding: '0 8px' }}
                    onClick={() => {
                      setAddingAccount(false)
                      setNewAccountLabel('')
                    }}
                  >
                    {tr('settingsConnect.acpRole.cancel')}
                  </button>
                </div>
              )}

              {inlineNotice && (
                <div className="acp-notice-inline" style={{ marginTop: 4, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span>{inlineNotice}</span>
                  {awaitingLogin && (
                    <button
                      type="button"
                      className="acp-btn acp-btn-sm acp-btn-soft"
                      style={{ height: 22, padding: '0 8px', fontSize: 11, flexShrink: 0 }}
                      onClick={() => void handleRefreshOptions()}
                      disabled={probingEngine}
                    >
                      {probingEngine ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                      <span>{tr('settingsConnect.acpRole.checkNow')}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 2. 名称 & 头像 */}
          <div className="acp-field-row">
            <div className="acp-field">
              <label className="acp-label" htmlFor="acp-role-name">
                <span>{tr('settingsConnect.acpRole.nameLabel')}</span>
                <span className="acp-label-sub">{tr('settingsConnect.acpRole.nameSub')}</span>
              </label>
              <input
                id="acp-role-name"
                className="acp-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={activeEngine ? tr('settingsConnect.acpRole.namePlaceholderWithEngine', { name: activeEngine.name }) : tr('settingsConnect.acpRole.namePlaceholderFallback')}
              />
            </div>

            <div className="acp-field">
              <label className="acp-label" htmlFor="acp-role-desc">
                <span>{tr('settingsConnect.acpRole.descLabel')}</span>
                <span className="acp-label-sub">{tr('settingsConnect.acpRole.optional')}</span>
              </label>
              <input
                id="acp-role-desc"
                className="acp-input"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tr('settingsConnect.acpRole.descPlaceholder')}
              />
            </div>
          </div>

          <div className="acp-field">
            <span className="acp-label">
              <span>{tr('settingsConnect.acpRole.avatarLabel')}</span>
              <span className="acp-label-sub">{tr('settingsConnect.acpRole.avatarSub')}</span>
            </span>
            <div className="acp-avatar-bar">
              <button
                type="button"
                className={`acp-avatar-chip acp-avatar-brand-chip ${Boolean(parseAcpAvatarEngine(avatar)) ? 'is-active' : ''}`}
                onClick={() => setAvatar(`acp:${engineId}`)}
                title={tr('settingsConnect.acpRole.avatarNativeTitle')}
              >
                <AcpEngineIcon engineId={engineId} size={18} />
                <span style={{ fontSize: 11.5, fontWeight: 500 }}>{tr('settingsConnect.acpRole.avatarNative')}</span>
              </button>
              {AVATAR_EMOJI_PRESETS.map((em) => (
                <button
                  key={em}
                  type="button"
                  className={`acp-avatar-chip ${avatar === em ? 'is-active' : ''}`}
                  onClick={() => setAvatar(em)}
                >
                  {em}
                </button>
              ))}
              <input
                className="acp-input"
                style={{ width: 54, textAlign: 'center', padding: '5px 6px' }}
                value={parseAcpAvatarEngine(avatar) ? '' : avatar}
                onChange={(e) => setAvatar(e.target.value || `acp:${engineId}`)}
                placeholder={tr('settingsConnect.acpRole.avatarCustomPlaceholder')}
                maxLength={4}
                title={tr('settingsConnect.acpRole.avatarCustomTitle')}
              />
            </div>
          </div>

          {/* 3. 模型与思考强度 */}
          <div className="acp-field">
            <span className="acp-label">
              <span>{tr('settingsConnect.acpRole.modelLabel')}</span>
              <button
                type="button"
                className="acp-btn acp-btn-sm acp-btn-soft"
                style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                onClick={handleRefreshOptions}
                disabled={probingEngine || !activeEngine?.status.installed}
              >
                {probingEngine ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                <span>{tr('settingsConnect.acpRole.fetchModels')}</span>
              </button>
            </span>

            {models.length > 0 ? (
              <div className="acp-seg-group">
                <button
                  type="button"
                  className={`acp-seg-btn ${model === '' ? 'is-active' : ''}`}
                  onClick={() => setModel('')}
                >
                  {tr('settingsConnect.acpRole.followCliDefault')}
                </button>
                {models.map((m) => (
                  <button
                    key={m.value}
                    type="button"
                    className={`acp-seg-btn ${model === m.value ? 'is-active' : ''}`}
                    onClick={() => setModel(m.value)}
                    title={m.description || m.value}
                  >
                    {m.name}
                  </button>
                ))}
              </div>
            ) : (
              <div className="acp-notice-inline" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <span>
                  {probingEngine
                    ? tr('settingsConnect.acpRole.modelsProbing')
                    : effectiveStatus?.auth_required
                      ? tr('settingsConnect.acpRole.modelsAuthRequired')
                      : tr('settingsConnect.acpRole.modelsEmpty')}
                </span>
                {effectiveStatus?.auth_required && activeEngine?.status.installed && (
                  <button
                    type="button"
                    className="acp-btn acp-btn-sm acp-btn-primary"
                    style={{ height: 24, padding: '0 9px', fontSize: 11, flexShrink: 0 }}
                    onClick={() => void handleLaunchInlineLogin()}
                  >
                    <LogIn size={11} />
                    <span>{tr('settingsConnect.acpRole.officialLogin')}</span>
                  </button>
                )}
              </div>
            )}

            {thoughtLevels.length > 0 && (
              <div style={{ marginTop: 6 }}>
                <div className="acp-label-sub" style={{ marginBottom: 5 }}>{tr('settingsConnect.acpRole.thoughtLabel')}</div>
                <div className="acp-seg-group">
                  <button
                    type="button"
                    className={`acp-seg-btn ${thoughtLevel === '' ? 'is-active' : ''}`}
                    onClick={() => setThoughtLevel('')}
                  >
                    {tr('settingsConnect.acpRole.default')}
                  </button>
                  {thoughtLevels.map((t) => (
                    <button
                      key={t.value}
                      type="button"
                      className={`acp-seg-btn ${thoughtLevel === t.value ? 'is-active' : ''}`}
                      onClick={() => setThoughtLevel(t.value)}
                      title={t.description || t.value}
                    >
                      {t.name}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 4. 工作职责 / 提示词（Antumi 风格，可选） */}
          <div className="acp-field">
            <span className="acp-label">
              <span>{tr('settingsConnect.acpRole.briefLabel')}</span>
              <span className="acp-label-sub">{tr('settingsConnect.acpRole.briefSub')}</span>
            </span>
            <div className="acp-preset-bar">
              {presets.map((p) => {
                const isActive = instructions.trim() === p.instructions.trim()
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`acp-preset-chip ${isActive ? 'is-active' : ''}`}
                    onClick={() => setInstructions(p.instructions)}
                  >
                    {p.label}
                  </button>
                )
              })}
            </div>
            <textarea
              className="acp-textarea"
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={tr('settingsConnect.acpRole.briefPlaceholder')}
            />
            <div className="acp-compliance-strip">
              <ShieldCheck size={13} />
              <span>{tr('settingsConnect.acpRole.complianceNote')}</span>
            </div>
          </div>

          {/* 5. 默认执行权限 */}
          <div className="acp-field">
            <span className="acp-label">
              <span>{tr('settingsConnect.acpRole.permLabel')}</span>
              <span className="acp-label-sub">
                {PERMISSION_OPTIONS.find((o) => o.value === permissionMode)?.hint}
              </span>
            </span>
            <div className="acp-seg-group">
              {PERMISSION_OPTIONS.map((opt) => (
                <button
                  key={opt.value || 'inherit'}
                  type="button"
                  className={`acp-seg-btn ${permissionMode === opt.value ? 'is-active' : ''}`}
                  onClick={() => setPermissionMode(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* 6. 高级项（折叠） */}
          {activeEngine?.supports_include_customizations_flag && (
            <div className="acp-field">
              <button
                type="button"
                className="acp-btn acp-btn-sm acp-btn-soft"
                style={{ alignSelf: 'flex-start' }}
                onClick={() => setShowAdvanced((v) => !v)}
              >
                {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{tr('settingsConnect.acpRole.advancedToggle')}</span>
              </button>
              {showAdvanced && (
                <label className="acp-checkbox-row" style={{ marginTop: 4 }}>
                  <input
                    type="checkbox"
                    checked={includeCustomizations}
                    onChange={(e) => setIncludeCustomizations(e.target.checked)}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    {tr('settingsConnect.acpRole.includeCustomizations')}
                  </span>
                </label>
              )}
            </div>
          )}
        </div>

        <div className="acp-modal-foot">
          <button type="button" className="acp-btn" onClick={onClose} disabled={saving}>
            {tr('settingsConnect.acpRole.cancel')}
          </button>
          <button type="submit" className="acp-btn acp-btn-primary" disabled={saving || !activeEngine}>
            {saving && <Loader2 size={13} className="spin" />}
            <span>{isEditing ? tr('settingsConnect.acpRole.saveEdit') : tr('settingsConnect.acpRole.saveCreate')}</span>
          </button>
        </div>
      </form>
    </div>,
    document.body,
  )
}
