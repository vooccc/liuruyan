import { useEffect } from 'react'
import {
  ArrowRight,
  CheckCircle2,
  Download,
  ExternalLink,
  Loader2,
  Pause,
  RotateCw,
  ShieldCheck,
  Sparkles,
  X,
  AlertCircle,
} from 'lucide-react'
import { useUpdaterContext } from '../context/UpdaterContext'
import {
  formatBytes,
  formatEta,
  formatReleaseDate,
  formatRouteLabel,
  formatSpeed,
} from '../lib/updateFormat'

function renderFormattedText(text: string) {
  const parts = text.split(/(\*\*.*?\*\*|`[^`]+`)/g)
  return parts.map((part, i) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return (
        <strong key={i} className="upd-md-strong">
          {part.slice(2, -2)}
        </strong>
      )
    }
    if (part.startsWith('`') && part.endsWith('`')) {
      return (
        <code key={i} className="upd-md-code">
          {part.slice(1, -1)}
        </code>
      )
    }
    return part
  })
}

export function UpdateModal() {
  const {
    phase,
    showModal,
    closeModal,
    updateInfo,
    currentInstalledVersion,
    downloading,
    downloadProgress,
    telemetry,
    error,
    runtimeInfo,
    autoInstallCountdown,
    startUpdate,
    cancelDownload,
    installNow,
    cancelPendingInstall,
    openManualDownload,
  } = useUpdaterContext()

  useEffect(() => {
    if (!showModal) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeModal()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [showModal, closeModal])

  if (!showModal || !updateInfo) {
    return null
  }

  const notes = updateInfo.body || '本次更新包含多项稳定性改进与体验优化。'
  const isDownloading = phase === 'downloading'
  const isVerifying = phase === 'verifying'
  const isReady = phase === 'ready'
  const isInstalling = phase === 'installing'
  const routeLabel = formatRouteLabel(telemetry.route)
  const speedStr = formatSpeed(telemetry.speedBps)
  const etaStr = formatEta(telemetry.etaSeconds)
  const dateStr = formatReleaseDate(updateInfo.date)

  return (
    <div
      className="update-modal-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeModal()
      }}
    >
      <div className="update-modal-container" onClick={(e) => e.stopPropagation()}>
        {/* 顶部光泽发丝线 */}
        <div className="update-modal-topline" />

        {/* 弹窗头部 */}
        <div className="update-modal-header">
          <div className="update-modal-title-group">
            <div className={`update-modal-icon-badge ${isReady ? 'is-ready' : ''}`}>
              {isReady ? <RotateCw size={19} /> : <Sparkles size={19} />}
            </div>
            <div>
              <h2 className="update-modal-title">
                {isReady ? `新版本 v${updateInfo.version} 已准备就绪` : `发现新版本 v${updateInfo.version}`}
              </h2>
              <p className="update-modal-subtitle">
                {dateStr ? `发布于 ${dateStr}` : '官方正式版'}
                {updateInfo.assetSize ? ` · ${formatBytes(updateInfo.assetSize)}` : ''}
                {runtimeInfo.canAutoInstall ? ' · 全自动覆盖升级' : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeModal}
            className="update-modal-close-btn"
            title="关闭"
            aria-label="关闭更新弹窗"
          >
            <X size={16} />
          </button>
        </div>

        {/* 版本跃迁对比条 */}
        <div className="update-modal-version-bar">
          <div className="version-pill current">
            <span className="version-label">当前运行</span>
            <span className="version-val">v{currentInstalledVersion}</span>
          </div>

          <div className="version-arrow">
            <ArrowRight size={17} />
          </div>

          <div className="version-pill target">
            <span className="version-label">{isReady ? '已就绪待安装' : '最新正式版'}</span>
            <span className="version-val">v{updateInfo.version}</span>
          </div>
        </div>

        {/* 实时进度 / 校验 / 倒计时区 */}
        {(isDownloading || isVerifying || isReady || isInstalling || error) && (
          <div className="update-modal-live-strip">
            {(isDownloading || isVerifying) && (
              <div className="upd-progress-block">
                <div className="upd-progress-head">
                  <span className="upd-progress-status">
                    <Loader2 size={13} className="animate-spin" />
                    {isVerifying ? '正在核验 SHA-256 官方安全摘要…' : '正在后台高速下载更新包…'}
                  </span>
                  <span className="upd-progress-pct">{downloadProgress}%</span>
                </div>
                <div className="upd-progress-track">
                  <div
                    className={`upd-progress-fill ${isVerifying ? 'is-verifying' : 'is-active'}`}
                    style={{ width: `${Math.max(2, downloadProgress)}%` }}
                  />
                </div>
                <div className="upd-progress-meta">
                  <span>
                    {formatBytes(telemetry.downloadedBytes)} /{' '}
                    {formatBytes(telemetry.totalBytes || updateInfo.assetSize)}
                    {speedStr ? ` · ${speedStr}` : ''}
                    {etaStr ? ` · ${etaStr}` : ''}
                  </span>
                  {routeLabel && <span className="upd-route-chip">{routeLabel}</span>}
                </div>
              </div>
            )}

            {isReady && autoInstallCountdown !== null && (
              <div className="upd-countdown-banner">
                <div className="upd-countdown-text">
                  <RotateCw size={14} className="animate-spin" />
                  <span>
                    将在 <strong>{autoInstallCountdown}</strong> 秒后自动关闭并安装更新，完成后自动重启柳如烟
                  </span>
                </div>
                <button type="button" className="upd-chip-btn" onClick={cancelPendingInstall}>
                  暂不安装
                </button>
              </div>
            )}

            {isReady && autoInstallCountdown === null && (
              <div className="upd-verified-banner">
                <ShieldCheck size={15} className="upd-verified-icon" />
                <span>
                  {telemetry.sha256Verified
                    ? '官方 SHA-256 摘要校验通过 · 点击下方按钮立即静默覆盖升级并自动重启（保留全部数据）'
                    : '安装包已在本地准备就绪 · 点击下方按钮立即覆盖升级并自动重启'}
                </span>
              </div>
            )}

            {isInstalling && (
              <div className="upd-verified-banner">
                <Loader2 size={15} className="animate-spin upd-verified-icon" />
                <span>正在启动自动安装程序，应用即将关闭并在升级完成后自动重启…</span>
              </div>
            )}

            {error && (
              <div className="upd-inline-error">
                <AlertCircle size={14} />
                <span>{error}</span>
              </div>
            )}
          </div>
        )}

        {/* 更新日志 */}
        <div className="update-modal-body">
          <div className="update-modal-section-title">
            <CheckCircle2 size={14} style={{ color: 'var(--accent-green)' }} />
            <span>更新日志与特性</span>
          </div>

          <div className="update-modal-notes-scroll">
            {notes.split('\n').map((line, idx) => {
              const trimmed = line.trim()
              if (!trimmed) return <div key={idx} style={{ height: '7px' }} />
              if (trimmed.startsWith('###') || trimmed.startsWith('##') || trimmed.startsWith('#')) {
                return (
                  <h4 key={idx} className="update-note-heading">
                    {renderFormattedText(trimmed.replace(/^#+\s*/, ''))}
                  </h4>
                )
              }
              if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
                return (
                  <div key={idx} className="update-note-bullet">
                    <span className="bullet-dot" />
                    <span>{renderFormattedText(trimmed.replace(/^[-*]\s*/, ''))}</span>
                  </div>
                )
              }
              return (
                <p key={idx} className="update-note-text">
                  {renderFormattedText(trimmed)}
                </p>
              )
            })}
          </div>
        </div>

        {/* 底部操作栏 */}
        <div className="update-modal-footer">
          <button type="button" onClick={closeModal} className="update-btn-ghost">
            {downloading ? '转入后台继续' : '稍后再说'}
          </button>

          <div className="update-modal-actions">
            <button
              type="button"
              onClick={openManualDownload}
              className="update-btn-outline"
              title="前往 GitHub Releases 官方发布页"
            >
              <ExternalLink size={13} />
              <span>Release 页面</span>
            </button>

            {isDownloading ? (
              <button type="button" onClick={cancelDownload} className="update-btn-outline">
                <Pause size={13} />
                <span>暂停下载</span>
              </button>
            ) : isReady ? (
              <button
                type="button"
                onClick={installNow}
                disabled={isInstalling}
                className="update-btn-primary is-emerald"
              >
                {isInstalling ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>正在安装…</span>
                  </>
                ) : (
                  <>
                    <RotateCw size={14} />
                    <span>立即重启并安装</span>
                  </>
                )}
              </button>
            ) : (
              <button
                type="button"
                onClick={startUpdate}
                disabled={downloading || isInstalling}
                className="update-btn-primary is-emerald"
              >
                {isVerifying ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>校验中…</span>
                  </>
                ) : (
                  <>
                    <Download size={14} />
                    <span>{runtimeInfo.canAutoInstall ? '一键自动更新并重启' : '下载新版本'}</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default UpdateModal
