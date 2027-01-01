import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AlertCircle, CheckCircle2, Loader2, RotateCcw, ShieldCheck } from 'lucide-react'
import {
  getGuardianConfig,
  setGuardianConfig,
  type GuardianConfig,
  type GuardianConfigResponse,
} from '../../api/guardian'
import GuardianConfigPanel from '../GuardianConfigPanel'
import { useI18n } from '../../i18n'

interface PermissionsSettingsProps {
  /** 由外部传入：从主聊天跳过来时聚焦该 agent；为 null/undefined 则停在「全局默认」 */
  focusAgentId?: string | null
}

/**
 * 设置 → 权限 tab。
 *
 * 顶部 hero（介绍 + 摘要）→ 中部 panel（左 scope 列表 + 右规则详情）→ 底部 sticky action bar。
 * 表单与服务端值的 diff 用 JSON.stringify 浅比，足够（结构稳定 + 不大）。
 */
export default function PermissionsSettings({ focusAgentId }: PermissionsSettingsProps) {
  const { t } = useI18n()
  const [serverState, setServerState] = useState<GuardianConfigResponse | null>(null)
  const [form, setForm] = useState<GuardianConfig>({})
  const [activeAgentId, setActiveAgentId] = useState<string | null>(focusAgentId ?? null)

  const [loading, setLoading] = useState(true)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [savedToastVisible, setSavedToastVisible] = useState(false)

  // 读：进 tab 立刻拉一次
  const refresh = useCallback(async () => {
    setLoading(true)
    setLoadErr(null)
    try {
      const data = await getGuardianConfig()
      setServerState(data)
      setForm(data.config ?? {})
    } catch (exc) {
      setLoadErr(exc instanceof Error ? exc.message : t('settingsCore.perm.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh()
  }, [refresh])

  // 外部 focusAgentId 变化时（用户重新点权限按钮）→ 切到对应 agent
  // 用 ref 避免初次 mount 时被覆盖（mount 已经在 state 初始值里处理过）
  const focusAppliedRef = useRef(false)
  useEffect(() => {
    if (!focusAgentId) return
    if (focusAppliedRef.current) {
      setActiveAgentId(focusAgentId)
    } else {
      focusAppliedRef.current = true
    }
  }, [focusAgentId])

  // 服务端拉到后，如 focusAgentId 不在 agents 列表里就回退到全局默认
  useEffect(() => {
    if (!serverState || !activeAgentId) return
    const exists = serverState.agents.some((a) => a.id === activeAgentId)
    if (!exists) setActiveAgentId(null)
  }, [serverState, activeAgentId])

  // 是否有未保存修改
  const hasDirty = useMemo(() => {
    if (!serverState) return false
    return JSON.stringify(form) !== JSON.stringify(serverState.config ?? {})
  }, [form, serverState])

  // 摘要：N 个角色已自定义
  const overrideAgentCount = useMemo(() => {
    const overrides = form.overrides ?? {}
    return Object.keys(overrides).filter((k) => Object.keys(overrides[k] ?? {}).length > 0).length
  }, [form])

  const handleSave = async () => {
    setSaving(true)
    setSaveErr(null)
    try {
      const data = await setGuardianConfig(form)
      setServerState(data)
      setForm(data.config ?? {})
      setSavedToastVisible(true)
      setTimeout(() => setSavedToastVisible(false), 2500)
    } catch (exc) {
      setSaveErr(exc instanceof Error ? exc.message : t('settingsCore.perm.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleReset = () => {
    if (serverState) {
      setForm(serverState.config ?? {})
      setSaveErr(null)
    }
  }

  return (
    <div className="settings-permissions">
      {/* ======= 紧凑单行顶栏 ======= */}
      <header className="settings-permissions-hero">
        <div className="settings-permissions-hero-icon">
          <ShieldCheck size={17} />
        </div>
        <div className="settings-permissions-hero-text">
          <h2>{t('settingsCore.perm.title')}</h2>
          <p>
            {t('settingsCore.perm.subtitle')}
          </p>
        </div>
        <div className="settings-permissions-hero-stats">
          <span className="settings-permissions-pill">
            <strong>{serverState?.agents.length ?? '—'}</strong> {t('settingsCore.perm.agentsUnit')}
          </span>
          <span className={`settings-permissions-pill ${overrideAgentCount > 0 ? 'active' : ''}`}>
            <strong>{overrideAgentCount}</strong> {t('settingsCore.perm.customizedUnit')}
          </span>
        </div>
      </header>

      {/* ======= 中部主体 ======= */}
      <section className="settings-permissions-body">
        {loading && (
          <div className="settings-permissions-loading">
            <Loader2 size={14} className="spin" /> {t('settingsCore.perm.loading')}
          </div>
        )}
        {loadErr && (
          <div className="settings-permissions-load-err">
            <AlertCircle size={14} /> {loadErr}
            <button type="button" className="guardian-bar-btn" onClick={refresh}>{t('settingsCore.common.retry')}</button>
          </div>
        )}
        {!loading && !loadErr && (
          <GuardianConfigPanel
            form={form}
            setForm={setForm}
            serverState={serverState}
            activeAgentId={activeAgentId}
            onChangeActiveAgent={setActiveAgentId}
            variant="page"
          />
        )}
      </section>

      {/* ======= 底部 sticky action bar ======= */}
      {!loading && !loadErr && (
        <footer className="settings-permissions-actions" data-dirty={hasDirty || undefined}>
          <div className="settings-permissions-actions-status">
            {saveErr ? (
              <span className="settings-permissions-status err">
                <AlertCircle size={14} /> {saveErr}
              </span>
            ) : hasDirty ? (
              <span className="settings-permissions-status dirty">
                {t('settingsCore.perm.unsavedChanges')}
              </span>
            ) : (
              <span className="settings-permissions-status idle">
                <CheckCircle2 size={14} /> {t('settingsCore.perm.synced')}
              </span>
            )}
          </div>
          <div className="settings-permissions-actions-btns">
            <button
              type="button"
              className="guardian-bar-btn"
              onClick={handleReset}
              disabled={!hasDirty || saving}
            >
              <RotateCcw size={13} /> {t('settingsCore.perm.revert')}
            </button>
            <button
              type="button"
              className="guardian-bar-btn primary"
              onClick={handleSave}
              disabled={!hasDirty || saving}
            >
              {saving ? <Loader2 size={13} className="spin" /> : <CheckCircle2 size={13} />}
              {saving ? t('settingsCore.perm.saving') : t('settingsCore.perm.saveApply')}
            </button>
          </div>
        </footer>
      )}

      {savedToastVisible && (
        <div className="settings-permissions-toast">
          <CheckCircle2 size={14} /> {t('settingsCore.perm.savedToast')}
        </div>
      )}
    </div>
  )
}
