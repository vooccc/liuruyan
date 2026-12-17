import { useId, useMemo } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Cpu,
  Download,
  ExternalLink,
  Loader2,
  Pause,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { useUpdaterContext } from '../../context/UpdaterContext'
import { openExternal } from '../../lib/externalLinks'
import {
  formatBytes,
  formatEta,
  formatPlatformLabel,
  formatRelativeCheckedAt,
  formatReleaseDate,
  formatRouteLabel,
  formatSpeed,
} from '../../lib/updateFormat'

/**
 * 紧凑静态版品牌几何智核（Vesica Piscis），呼应柳如烟品牌规范。
 */
function BrandVesicaEmblem({ active = false }: { active?: boolean }) {
  const uid = useId().replace(/:/g, '')
  const goldId = `updGold-${uid}`
  const lensId = `updLens-${uid}`
  const clipId = `updClip-${uid}`

  return (
    <div className={`upd-brand-emblem ${active ? 'is-active' : ''}`} aria-hidden="true">
      <svg viewBox="0 0 100 100" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id={goldId} x1="12%" y1="6%" x2="88%" y2="94%">
            <stop offset="0%" stopColor="#d8bc8e" />
            <stop offset="50%" stopColor="var(--primary-color)" />
            <stop offset="100%" stopColor="#7a5b2e" />
          </linearGradient>
          <radialGradient id={lensId} cx="50%" cy="44%" r="60%">
            <stop offset="0%" stopColor="#ffffff" stopOpacity="0.95" />
            <stop offset="45%" stopColor="#bae0ff" stopOpacity="0.65" />
            <stop offset="100%" stopColor="#3b82c4" stopOpacity="0.18" />
          </radialGradient>
          <clipPath id={clipId}>
            <circle cx="38.5" cy="50" r="23" />
          </clipPath>
        </defs>
        <g clipPath={`url(#${clipId})`}>
          <circle cx="61.5" cy="50" r="23" fill={`url(#${lensId})`} />
        </g>
        <circle cx="38.5" cy="50" r="23" stroke={`url(#${goldId})`} strokeWidth="3.1" />
        <circle cx="61.5" cy="50" r="23" stroke={`url(#${goldId})`} strokeWidth="3.1" />
        <circle cx="50" cy="50" r="3.4" fill="#5aa8e6" opacity="0.45" />
        <circle cx="50" cy="50" r="1.7" fill="#ffffff" />
      </svg>
    </div>
  )
}

function renderFormattedInline(text: string) {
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

function ReleaseNotesBlock({ notes }: { notes: string }) {
  const lines = useMemo(() => (notes || '').split('\n'), [notes])
  if (!notes.trim()) {
    return <p className="upd-notes-empty">本次更新包含常规稳定性改进与体验优化。</p>
  }

  return (
    <div className="upd-notes-content">
      {lines.map((line, idx) => {
        const trimmed = line.trim()
        if (!trimmed) return <div key={idx} className="upd-notes-spacer" />
        if (trimmed.startsWith('###') || trimmed.startsWith('##') || trimmed.startsWith('#')) {
          return (
            <h4 key={idx} className="upd-notes-heading">
              {renderFormattedInline(trimmed.replace(/^#+\s*/, ''))}
            </h4>
          )
        }
        if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
          return (
            <div key={idx} className="upd-notes-bullet">
              <span className="upd-notes-dot" />
              <span>{renderFormattedInline(trimmed.replace(/^[-*]\s*/, ''))}</span>
            </div>
          )
        }
        return (
          <p key={idx} className="upd-notes-line">
            {renderFormattedInline(trimmed)}
          </p>
        )
      })}
    </div>
  )
}

export default function UpdateSettings() {
  const {
    phase,
    checking,
    updateAvailable,
    updateInfo,
    downloading,
    downloadProgress,
    telemetry,
    error,
    currentInstalledVersion,
    lastCheckedAt,
    runtimeInfo,
    autoInstallCountdown,
    checkForUpdates,
    startUpdate,
    cancelDownload,
    installNow,
    cancelPendingInstall,
    openManualDownload,
  } = useUpdaterContext()

  const isDownloading = phase === 'downloading'
  const isVerifying = phase === 'verifying'
  const isReady = phase === 'ready'
  const isInstalling = phase === 'installing'
  const isUpToDate = phase === 'up-to-date' && !updateAvailable

  const routeLabel = formatRouteLabel(telemetry.route)
  const speedStr = formatSpeed(telemetry.speedBps)
  const etaStr = formatEta(telemetry.etaSeconds)

  // 卡片内固定高度的简洁单行状态提示，切换状态零抖动
  const statusLine = useMemo(() => {
    if (checking) {
      return {
        tone: 'muted' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: '正在检查新版本…',
      }
    }
    if (isInstalling) {
      return {
        tone: 'gold' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: '正在启动自动安装，完成后将自动重启柳如烟…',
      }
    }
    if (isDownloading) {
      return {
        tone: 'gold' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: `正在下载 v${updateInfo?.version || ''} · ${downloadProgress}%`,
      }
    }
    if (isVerifying) {
      return {
        tone: 'gold' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: '正在核验官方 SHA-256 安全摘要…',
      }
    }
    if (isReady) {
      return {
        tone: 'emerald' as const,
        icon: <ShieldCheck size={14} />,
        text: `v${updateInfo?.version || ''} 已通过安全校验并就绪，点击即可重启升级`,
      }
    }
    if (error) {
      return {
        tone: 'danger' as const,
        icon: <AlertCircle size={13} />,
        text: error,
      }
    }
    if (updateAvailable && updateInfo) {
      return {
        tone: 'gold' as const,
        icon: <Sparkles size={13} />,
        text: `发现新版本 v${updateInfo.version}，点击「立即更新」即可自动下载并安装`,
      }
    }
    if (isUpToDate) {
      return {
        tone: 'emerald' as const,
        icon: <CheckCircle2 size={13} />,
        text: `当前已是最新版本${lastCheckedAt ? ` · ${formatRelativeCheckedAt(lastCheckedAt)}检查` : ''}`,
      }
    }
    return {
      tone: 'muted' as const,
      icon: <ShieldCheck size={13} />,
      text: '通过 GitHub Releases 官方安全分发，支持一键自动更新',
    }
  }, [
    checking,
    isInstalling,
    isDownloading,
    isVerifying,
    isReady,
    error,
    updateAvailable,
    updateInfo,
    downloadProgress,
    isUpToDate,
    lastCheckedAt,
  ])

  return (
    <div className="upd-page">
      <header className="upd-page-header">
        <h2 className="upd-page-title">软件版本与更新</h2>
        <p className="upd-page-subtitle">
          支持应用内自动检测、一键下载与无缝覆盖安装，完整保留全部本地对话与记忆数据。
        </p>
      </header>

      {/* ============ 主版本卡片 ============ */}
      <section className="upd-hero-card">
        <div className="upd-hero-glow" aria-hidden="true" />

        <div className="upd-hero-main">
          <div className="upd-hero-identity">
            <BrandVesicaEmblem active={checking || downloading || isReady || isInstalling} />

            <div className="upd-hero-text">
              <div className="upd-hero-title-row">
                <span className="upd-app-name">柳如烟</span>
                <span className="upd-version-current">v{currentInstalledVersion}</span>
                <span className="upd-channel-tag">Stable</span>
              </div>

              <div className={`upd-status-line tone-${statusLine.tone}`}>
                {statusLine.icon}
                <span>{statusLine.text}</span>
              </div>
            </div>
          </div>

          <div className="upd-hero-actions">
            {isDownloading ? (
              <button type="button" className="upd-btn-secondary" onClick={cancelDownload}>
                <Pause size={14} />
                <span>取消下载</span>
              </button>
            ) : isReady ? (
              <button
                type="button"
                className="upd-btn-emerald"
                onClick={installNow}
                disabled={isInstalling}
              >
                <RotateCw size={14} />
                <span>重启并安装</span>
              </button>
            ) : updateAvailable && updateInfo ? (
              <button
                type="button"
                className="upd-btn-emerald"
                onClick={startUpdate}
                disabled={downloading || isInstalling}
              >
                {isVerifying ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>校验中…</span>
                  </>
                ) : (
                  <>
                    <Download size={14} />
                    <span>立即更新</span>
                  </>
                )}
              </button>
            ) : (
              <button
                type="button"
                className="upd-btn-primary"
                onClick={() => checkForUpdates(true)}
                disabled={checking || downloading || isInstalling}
              >
                <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
                <span>{checking ? '检查中…' : '检查更新'}</span>
              </button>
            )}

            <button
              type="button"
              className="upd-btn-secondary"
              onClick={openManualDownload}
              title="前往 GitHub Releases 页面查看或手动下载"
            >
              <ExternalLink size={13} />
              <span>手动下载</span>
            </button>
          </div>
        </div>

        {/* 下载 / 校验实时进度条（仅在下载或校验期间自然展开于卡片内） */}
        {(isDownloading || isVerifying) && (
          <div className="upd-card-progress-wrap">
            <div className="upd-progress-track">
              <div
                className={`upd-progress-fill ${isVerifying ? 'is-verifying' : 'is-active'}`}
                style={{ width: `${Math.max(2, downloadProgress)}%` }}
              />
            </div>
            <div className="upd-progress-meta">
              <span>
                {formatBytes(telemetry.downloadedBytes)} /{' '}
                {formatBytes(telemetry.totalBytes || updateInfo?.assetSize)}
                {speedStr ? ` · ${speedStr}` : ''}
                {etaStr ? ` · ${etaStr}` : ''}
              </span>
              <span className="upd-progress-right-meta">
                {routeLabel && <span className="upd-route-chip">{routeLabel}</span>}
                <strong className="upd-progress-pct">{downloadProgress}%</strong>
              </span>
            </div>
          </div>
        )}

        {/* 下载完成后的自动安装 3 秒倒计时条 */}
        {isReady && autoInstallCountdown !== null && (
          <div className="upd-card-countdown-wrap">
            <div className="upd-countdown-banner">
              <div className="upd-countdown-text">
                <RotateCw size={14} className="animate-spin" />
                <span>
                  将在 <strong>{autoInstallCountdown}</strong> 秒后自动关闭并完成升级，完成后自动重启柳如烟
                </span>
              </div>
              <div className="upd-countdown-actions">
                <button type="button" className="upd-chip-btn is-primary" onClick={installNow}>
                  立即安装
                </button>
                <button type="button" className="upd-chip-btn" onClick={cancelPendingInstall}>
                  暂不安装
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 底部极简元信息条 */}
        <div className="upd-hero-meta-strip">
          <div className="upd-meta-item">
            <Cpu size={12.5} />
            <span>{formatPlatformLabel(runtimeInfo.platform)}</span>
          </div>
          <div className="upd-meta-item">
            <ShieldCheck size={12.5} />
            <span>SHA-256 自动校验</span>
          </div>
          <div className="upd-meta-item">
            <Clock size={12.5} />
            <span>上次检查：{formatRelativeCheckedAt(lastCheckedAt)}</span>
          </div>
        </div>
      </section>

      {/* ============ 新版本详情卡片（仅在发现新版本时展示） ============ */}
      {updateAvailable && updateInfo && (
        <section className="upd-release-card">
          <div className="upd-release-card-head">
            <div className="upd-release-card-title-row">
              <span className="upd-release-badge">新版本</span>
              <span className="upd-release-ver">v{updateInfo.version}</span>
              {updateInfo.date && (
                <span className="upd-release-date">{formatReleaseDate(updateInfo.date)}</span>
              )}
              {updateInfo.assetSize ? (
                <span className="upd-release-size">{formatBytes(updateInfo.assetSize)}</span>
              ) : null}
            </div>

            <button
              type="button"
              className="upd-inline-link"
              onClick={() => openExternal(updateInfo.htmlUrl || 'https://github.com/vooccc/liuruyan/releases')}
            >
              <span>Release 说明</span>
              <ExternalLink size={12} />
            </button>
          </div>

          <div className="upd-release-card-body">
            <ReleaseNotesBlock notes={updateInfo.body || ''} />
          </div>
        </section>
      )}
    </div>
  )
}
