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

export default function RemoteAccessPanel() {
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
      nextEnabled ? '启用远程访问？' : '关闭远程访问？',
      nextEnabled
        ? '启用后柳如烟将监听 0.0.0.0:8001，同一局域网或 Tailscale 私网内的设备均可访问。\n\n建议配合 Tailscale 私网使用，并在「模型共享」里为外部令牌配置 100.0.0.0/8 IP 白名单。保存后需重启柳如烟主进程生效。'
        : '关闭后柳如烟将恢复仅监听 127.0.0.1，外部设备将无法访问。保存后需重启柳如烟主进程生效。',
      nextEnabled ? 'warning' : 'danger',
      nextEnabled ? '确认启用' : '确认关闭',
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
      setError('复制失败，请点击眼睛图标显示后手动复制')
    }
  }, [remoteToken])

  const handleRotateToken = useCallback(async () => {
    const ok = await confirm(
      '重置远程访问令牌？',
      '生成新令牌后，所有已登录的手机或远端浏览器会话会立即失效，需要使用新令牌重新认证。',
      'danger',
      '重置令牌',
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
        <span>加载远程访问状态…</span>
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
            <h2>远程访问</h2>
            <p>通过 Tailscale 等私网从手机或外部设备访问完整柳如烟工作台（支持 PWA 添加到主屏）。</p>
          </div>
        </div>
        <div className="tts-v2-head-right">
          <span className={`remote-v2-host-pill ${enabled ? 'is-on' : ''}`}>
            <span className="remote-v2-dot" />
            {enabled ? `监听 ${host}` : `仅本机 ${host}`}
          </span>
          <label className="tts-v2-switch" title={enabled ? '点击关闭远程访问' : '点击启用远程访问'}>
            <input
              type="checkbox"
              checked={enabled}
              disabled={busy}
              onChange={() => void handleToggleEnabled()}
            />
            <span className="tts-v2-switch-track" />
            <span className="tts-v2-switch-text">{enabled ? '已启用' : '未启用'}</span>
          </label>
        </div>
      </header>

      {error && (
        <div className="tts-v2-err-pill" onClick={() => setError(null)} title="点击关闭">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{error}</span>
        </div>
      )}

      {restartHint && (
        <div className="tts-v2-warn-pill">
          <RotateCcw size={14} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>
            <strong>配置已保存，需重启生效：</strong>请关闭柳如烟主进程后重新启动，新的监听地址才会生效。
          </span>
        </div>
      )}

      {/* ── 卡片 1：运行状态与远程访问令牌 ── */}
      <section className="tts-v2-card">
        <div className="tts-v2-row-between">
          <span className="tts-v2-card-title">服务状态</span>
          <button
            type="button"
            className="tts-v2-btn"
            style={{ height: 28, padding: '0 10px', fontSize: 11.5 }}
            onClick={() => void load()}
            disabled={loading || busy}
            title="刷新状态"
          >
            <RefreshCw size={12} />
            刷新
          </button>
        </div>

        <div className="remote-v2-meta-grid">
          <div className="remote-v2-meta-tile">
            <span className="remote-v2-meta-label">监听地址</span>
            <div className="remote-v2-meta-value">
              <code>{host}:8001</code>
              <span className={enabled ? 'tts-v2-badge-ok' : 'tts-v2-badge-warn'}>
                {enabled ? '局域网 / 私网可达' : '仅本机回环'}
              </span>
            </div>
            <span className="remote-v2-meta-sub">
              {enabled ? '外部设备可通过私网地址访问工作台' : '开启上方开关并重启后对外开放'}
            </span>
          </div>

          <div className="remote-v2-meta-tile">
            <span className="remote-v2-meta-label">前端界面挂载（frontend/dist）</span>
            <div className="remote-v2-meta-value">
              {status?.dist_mounted ? (
                <span className="tts-v2-status-ok">
                  <CheckCircle2 size={14} /> 已挂载就绪
                </span>
              ) : (
                <span className="tts-v2-sync-pill is-err">
                  <AlertCircle size={14} /> 未挂载
                </span>
              )}
            </div>
            <span
              className="remote-v2-meta-sub"
              title={status?.dist_path || status?.mount_skip_reason || undefined}
            >
              {status?.dist_mounted
                ? status.dist_path || '已提供静态界面服务'
                : status?.mount_skip_reason === 'dist_not_found'
                ? '未找到 frontend/dist，请先执行 npm run build'
                : status?.mount_skip_reason || '请检查前端构建产物'}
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
                  <span className="tts-v2-sub-title">远程访问令牌</span>
                  <span className="tts-v2-badge-ok">仅本机可见</span>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className="tts-v2-btn tts-v2-try-btn is-primary"
                    style={{ height: 30, minWidth: 0, padding: '0 11px', fontSize: 12 }}
                    onClick={() => void handleCopyToken()}
                  >
                    {tokenCopied ? <Check size={13} /> : <Copy size={13} />}
                    {tokenCopied ? '已复制' : '复制令牌'}
                  </button>
                  <button
                    type="button"
                    className="tts-v2-btn remote-v2-btn-danger"
                    style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                    onClick={() => void handleRotateToken()}
                    disabled={rotatingToken}
                  >
                    <RefreshCw size={12} className={rotatingToken ? 'spin' : undefined} />
                    {rotatingToken ? '重置中' : '重置'}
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
                  aria-label="远程访问令牌"
                />
                <button
                  type="button"
                  className="tts-v2-icon-btn"
                  onClick={() => setShowToken((v) => !v)}
                  title={showToken ? '隐藏令牌' : '显示令牌'}
                >
                  {showToken ? <Eye size={14} /> : <EyeOff size={14} />}
                </button>
              </div>

              <span className="tts-v2-field-hint">
                手机或外部浏览器首次打开页面时需输入此令牌；重置后所有旧远程会话立即失效。
              </span>
            </div>
          </>
        )}
      </section>

      {/* ── 卡片 2：快速接入步骤 ── */}
      <section className="tts-v2-card">
        <span className="tts-v2-card-title">快速接入</span>
        <ol className="remote-v2-steps">
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">1</span>
            <span>
              <strong>组建私网：</strong>在电脑与手机上安装{' '}
              <a
                href="https://tailscale.com/download"
                target="_blank"
                rel="noopener noreferrer"
                className="remote-v2-link"
              >
                Tailscale <ExternalLink size={11} />
              </a>{' '}
              并登录同一账号。
            </span>
          </li>
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">2</span>
            <span>
              <strong>开启并重启：</strong>打开右上角「远程访问」开关并重启柳如烟主进程；建议在「模型共享 → 令牌管理」限制{' '}
              <code className="remote-v2-code">allow_ips: ["100.0.0.0/8"]</code>。
            </span>
          </li>
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">3</span>
            <span>
              <strong>打开工作台：</strong>手机浏览器访问{' '}
              <code className="remote-v2-code">http://&lt;电脑名&gt;.&lt;tailnet&gt;.ts.net:8001</code>，输入上方访问令牌完成登录。
            </span>
          </li>
          <li className="remote-v2-step">
            <span className="remote-v2-step-num">4</span>
            <span>
              <strong>添加到主屏：</strong>在 Safari / Chrome 菜单点击「添加到主屏幕」，即可作为独立 PWA 应用使用。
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
            <span>安全机制说明（三道防护）</span>
          </span>
          {securityOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>

        {securityOpen && (
          <div className="tts-v2-acc-body">
            <div className="remote-v2-security-list">
              <div className="remote-v2-security-item">
                <span className="remote-v2-security-title">1. Tailscale 网络层加密</span>
                <span className="remote-v2-security-desc">
                  基于 WireGuard 端到端加密与账号认证，非同网设备无法触达你的私网端口。
                </span>
              </div>
              <div className="remote-v2-security-item">
                <span className="remote-v2-security-title">2. 访问令牌 + IP 白名单</span>
                <span className="remote-v2-security-desc">
                  远端设备需凭令牌认证；配合 Gateway IP 白名单限定调用来源，即使泄露到公网也无法滥用。
                </span>
              </div>
              <div className="remote-v2-security-item">
                <span className="remote-v2-security-title">3. 管理接口仅限本机回环</span>
                <span className="remote-v2-security-desc">
                  远程开关与令牌重置接口（<code className="remote-v2-code">/remote/admin/*</code>）强制仅允许本机回环调用，远端请求一律 403 拦截。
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
