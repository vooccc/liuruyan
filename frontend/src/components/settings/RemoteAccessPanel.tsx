/**
 * 设置 → 远程访问 面板（v2 极简卡片布局）。
 *
 * 1 行顶栏（监听态胶囊 + 拨动总开关）+ 服务状态与令牌卡 + 快速接入步骤卡 + 折叠安全机制说明，
 * 与辅助功能 / 长期记忆 / 权限管理保持一致的视觉密度与质感。
 */
import './RemoteAccessPanel.css'
import { useCallback, useEffect, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  RefreshCw,
  RotateCcw,
  Shield,
  Smartphone,
} from 'lucide-react'

import {
  getRemoteAdminConfig,
  getRemoteStatus,
  rotateRemoteAuthToken,
  updateRemoteConfig,
  type RemoteStatus,
} from '../../api/remote'
import { useConfirmDialog } from '../ConfirmDialog'
import { useI18n } from '../../i18n'

export default function RemoteAccessPanel() {
  const { t } = useI18n()
  const [status, setStatus] = useState<RemoteStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [restartHint, setRestartHint] = useState(false)

  const [remoteToken, setRemoteToken] = useState<string>('')
  const [showToken, setShowToken] = useState(false)
  const [tokenCopied, setTokenCopied] = useState(false)
  const [rotatingToken, setRotatingToken] = useState(false)
  const [securityOpen, setSecurityOpen] = useState(false)

  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const s = await getRemoteStatus()
      setStatus(s)
      if (s.enabled) {
        try {
          const adminCfg = await getRemoteAdminConfig()
          setRemoteToken(adminCfg.remote_auth_token || '')
        } catch {
          // 远端访问时 /remote/admin/config 返回 403，静默隐藏令牌
          setRemoteToken('')
        }
      } else {
        setRemoteToken('')
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const handleToggleEnabled = useCallback(async () => {
    if (!status || busy) return
    const nextEnabled = !status.enabled
    const ok = await confirm(
      nextEnabled ? t('settingsConnect.remote.confirmEnableTitle') : t('settingsConnect.remote.confirmDisableTitle'),
      nextEnabled
        ? t('settingsConnect.remote.confirmEnableBody')
        : t('settingsConnect.remote.confirmDisableBody'),
      nextEnabled ? 'warning' : 'danger',
      nextEnabled ? t('settingsConnect.remote.confirmEnableBtn') : t('settingsConnect.remote.confirmDisableBtn'),
    )
    if (!ok) return

    setBusy(true)
    setError(null)
    try {
      const result = await updateRemoteConfig({
        enabled: nextEnabled,
        host: nextEnabled ? '0.0.0.0' : '127.0.0.1',
      })
      setRestartHint(result.needs_restart)
      await load()
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }, [status, busy, confirm, load])

  const handleCopyToken = useCallback(async () => {
    if (!remoteToken) return
    try {
      await navigator.clipboard.writeText(remoteToken)
      setTokenCopied(true)
      window.setTimeout(() => setTokenCopied(false), 1800)
    } catch {
      setError(t('settingsConnect.remote.copyFailed'))
    }
  }, [remoteToken])

  const handleRotateToken = useCallback(async () => {
    const ok = await confirm(
      t('settingsConnect.remote.confirmRotateTitle'),
      t('settingsConnect.remote.confirmRotateBody'),
      'danger',
      t('settingsConnect.remote.confirmRotateBtn'),
    )
    if (!ok) return
    setRotatingToken(true)
    setError(null)
    try {
      const res = await rotateRemoteAuthToken()
      setRemoteToken(res.remote_auth_token || '')
      setShowToken(true)
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setRotatingToken(false)
    }
  }, [confirm])

  if (loading) {
    return (
      <div className="tts-v2-state">
        <Loader2 size={16} className="spin" />
        <span>{t('settingsConnect.remote.loading')}</span>
      </div>
    )
  }

  const enabled = Boolean(status?.enabled)
  const host = status?.host ?? '127.0.0.1'

  return (
    <div className="tts-v2 remote-v2">
      {/* ── 紧凑单行顶栏：标题 + 监听状态胶囊 + 拨动总开关 ── */}
      <header className="tts-v2-head">
        <div className="tts-v2-head-left">
          <span className="tts-v2-head-icon">
            <Smartphone size={17} />
          </span>
          <div>
            <h2>{t('settingsConnect.remote.title')}</h2>
            <p>{t('settingsConnect.remote.subtitle')}</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          <span className={`remote-v2-host-pill ${enabled ? 'is-on' : ''}`}>
            <span className="remote-v2-dot" />
            {enabled ? t('settingsConnect.remote.hostListening', { host: host }) : t('settingsConnect.remote.hostLocalOnly', { host: host })}
          </span>
          <label className="tts-v2-switch" title={enabled ? t('settingsConnect.remote.switchDisableTitle') : t('settingsConnect.remote.switchEnableTitle')}>
            <input
              type="checkbox"
              checked={enabled}
              disabled={busy}
              onChange={() => void handleToggleEnabled()}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{enabled ? t('settingsConnect.remote.enabled') : t('settingsConnect.remote.disabled')}</span>
          </label>
        </div>
      </header>

      {error && (
        <div className="tts-v2-err-pill" onClick={() => setError(null)} title={t('settingsConnect.remote.dismissTitle')}>
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{error}</span>
        </div>
      )}

      {restartHint && (
        <div className="tts-v2-warn-pill">
          <RotateCcw size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>
            <strong>{t('settingsConnect.remote.restartStrong')}</strong>{t('settingsConnect.remote.restartBody')}
          </span>
        </div>
      )}

      {/* ── 卡片 1：运行状态与远程访问令牌 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <span className="tts-v2-card-title">{t('settingsConnect.remote.statusCardTitle')}</span>
          <button
            type="button"
            className="tts-v2-btn"
            style={{ height: 28, padding: '0 10px', fontSize: 11.5 }}
            onClick={() => void load()}
            disabled={loading || busy}
            title={t('settingsConnect.remote.refreshTitle')}
          >
            <RefreshCw size={12} />
            {t('settingsConnect.remote.refresh')}
          </button>
        </div>

        <div className="remote-v2-meta-grid">
          <div className="remote-v2-meta-tile">
            <span className="remote-v2-meta-label">{t('settingsConnect.remote.listenAddrLabel')}</span>
            <div className="remote-v2-meta-value">
              <code>{host}:8001</code>
              <span className={enabled ? 'tts-v2-badge-ok' : 'tts-v2-badge-warn'}>
                {enabled ? t('settingsConnect.remote.listenReachable') : t('settingsConnect.remote.listenLoopback')}
              </span>
            </div>
            <span className="remote-v2-meta-sub">
              {enabled ? t('settingsConnect.remote.listenSubOn') : t('settingsConnect.remote.listenSubOff')}
            </span>
          </div>

          <div className="remote-v2-meta-tile">
            <span className="remote-v2-meta-label">{t('settingsConnect.remote.distLabel')}</span>
            <div className="remote-v2-meta-value">
              {status?.dist_mounted ? (
                <span className="tts-v2-status-ok">
                  <CheckCircle2 size={14} /> {t('settingsConnect.remote.distMounted')}
                </span>
              ) : (
                <span className="tts-v2-sync-pill is-err">
                  <AlertCircle size={14} /> {t('settingsConnect.remote.distNotMounted')}
                </span>
              )}
            </div>
            <span
              className="remote-v2-meta-sub"
              title={status?.dist_path || status?.mount_skip_reason || undefined}
            >
              {status?.dist_mounted
                ? status.dist_path || t('settingsConnect.remote.distServingFallback')
                : status?.mount_skip_reason === 'dist_not_found'
                ? t('settingsConnect.remote.distNotFound')
                : status?.mount_skip_reason || t('settingsConnect.remote.distCheckBuild')}
            </span>
          </div>
        </div>

        {enabled && remoteToken && (
          <>
            <div className="tts-v2-card-divider" />
            <div className="tts-v2-form">
              <div className="tts-v2-row-between">
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <KeyRound size={14} style={{ color: 'var(--primary-color)' }} />
                  <span className="tts-v2-sub-title">{t('settingsConnect.remote.tokenTitle')}</span>
                  <span className="tts-v2-badge-ok">{t('settingsConnect.remote.tokenLocalOnly')}</span>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="tts-v2-btn tts-v2-try-btn is-primary"
                    style={{ height: 30, minWidth: 0, padding: '0 11px', fontSize: 12 }}
                    onClick={() => void handleCopyToken()}
                  >
                    {tokenCopied ? <Check size={13} /> : <Copy size={13} />}
                    {tokenCopied ? t('settingsConnect.remote.tokenCopied') : t('settingsConnect.remote.tokenCopy')}
                  </button>
                  <button
                    type="button"
                    className="tts-v2-btn remote-v2-btn-danger"
                    style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                    onClick={() => void handleRotateToken()}
                    disabled={rotatingToken}
                  >
                    <RefreshCw size={12} className={rotatingToken ? 'spin' : undefined} />
                    {rotatingToken ? t('settingsConnect.remote.tokenRotating') : t('settingsConnect.remote.tokenRotate')}
                  </button>
                </div>
              </div>

              <div className="remote-v2-token-box">
                <input
                  type={showToken ? 'text' : 'password'}
                  className="tts-v2-input remote-v2-token-input"
                  value={remoteToken}
                  readOnly
                  onFocus={(e) => e.currentTarget.select()}
                  aria-label={t('settingsConnect.remote.tokenTitle')}
                />
                <button
                  type="button"
                  className="tts-v2-icon-btn"
                  onClick={() => setShowToken((v) => !v)}
                  title={showToken ? t('settingsConnect.remote.tokenHideTitle') : t('settingsConnect.remote.tokenShowTitle')}
                >
                  {showToken ? <Eye size={14} /> : <EyeOff size={14} />}
                </button>
              </div>

              <span className="tts-v2-field-hint">
                {t('settingsConnect.remote.tokenHint')}
              </span>
            </div>
          </>
        )}
      </section>

      {/* ── 卡片 2：快速接入步骤 ── */}
      <section className="tts-v2-card">
        <span className="tts-v2-card-title">{t('settingsConnect.remote.quickTitle')}</span>
        <ol className="remote-v2-steps">
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">1</span>
            <span>
              <strong>{t('settingsConnect.remote.step1Strong')}</strong>{t('settingsConnect.remote.step1Pre')}{' '}
              <a
                href="https://tailscale.com/download"
                target="_blank"
                rel="noopener noreferrer"
                className="remote-v2-link"
              >
                Tailscale <ExternalLink size={11} />
              </a>{' '}
              {t('settingsConnect.remote.step1Post')}
            </span>
          </li>
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">2</span>
            <span>
              <strong>{t('settingsConnect.remote.step2Strong')}</strong>{t('settingsConnect.remote.step2Pre')}{' '}
              <code className="remote-v2-code">allow_ips: ["100.0.0.0/8"]</code>。
            </span>
          </li>
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">3</span>
            <span>
              <strong>{t('settingsConnect.remote.step3Strong')}</strong>{t('settingsConnect.remote.step3Pre')}{' '}
              <code className="remote-v2-code">{t('settingsConnect.remote.step3Code')}</code>{t('settingsConnect.remote.step3Post')}
            </span>
          </li>
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">4</span>
            <span>
              <strong>{t('settingsConnect.remote.step4Strong')}</strong>{t('settingsConnect.remote.step4Body')}
            </span>
          </li>
        </ol>
      </section>

      {/* ── 折叠卡：安全防护机制 ── */}
      <section className="tts-v2-card tts-v2-card--accordion">
        <button
          type="button"
          className="tts-v2-acc-head"
          onClick={() => setSecurityOpen((v) => !v)}
          aria-expanded={securityOpen}
        >
          <span className="tts-v2-acc-title">
            <Shield size={14} />
            <span>{t('settingsConnect.remote.securityTitle')}</span>
          </span>
          {securityOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>

        {securityOpen && (
          <div className="tts-v2-acc-body">
            <div className="remote-v2-security-list">
              <div className="remote-v2-security-item">
                <span className="remote-v2-security-title">{t('settingsConnect.remote.sec1Title')}</span>
                <span className="remote-v2-security-desc">
                  {t('settingsConnect.remote.sec1Desc')}
                </span>
              </div>
              <div className="remote-v2-security-item">
                <span className="remote-v2-security-title">{t('settingsConnect.remote.sec2Title')}</span>
                <span className="remote-v2-security-desc">
                  {t('settingsConnect.remote.sec2Desc')}
                </span>
              </div>
              <div className="remote-v2-security-item">
                <span className="remote-v2-security-title">{t('settingsConnect.remote.sec3Title')}</span>
                <span className="remote-v2-security-desc">
                  {t('settingsConnect.remote.sec3Pre')}<code className="remote-v2-code">/remote/admin/*</code>{t('settingsConnect.remote.sec3Post')}
                </span>
              </div>
            </div>
          </div>
        )}
      </section>

      {confirmDialog}
    </div>
  )
}
