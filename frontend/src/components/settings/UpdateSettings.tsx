import './UpdateSettings.css'
import { useId, useMemo } from 'react'
import { ReleaseNotes } from '../ReleaseNotes'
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
import { useI18n } from '../../i18n'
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

export default function UpdateSettings() {
  const { locale, t } = useI18n()
  const {
    phase,
    checking,
    updateAvailable,
    updateInfo,
    recentReleases,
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

  const history = recentReleases.filter(item => item.version && (!updateAvailable || item.version !== updateInfo?.version))
  const isDownloading = phase === 'downloading'
  const isVerifying = phase === 'verifying'
  const isReady = phase === 'ready'
  const isInstalling = phase === 'installing'
  const isUpToDate = phase === 'up-to-date' && !updateAvailable

  const routeLabel = formatRouteLabel(telemetry.route, locale)
  const speedStr = formatSpeed(telemetry.speedBps)
  const etaStr = formatEta(telemetry.etaSeconds, locale)

  // 卡片内固定高度的简洁单行状态提示，切换状态零抖动
  const statusLine = useMemo(() => {
    if (checking) {
      return {
        tone: 'muted' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: t('update.settings.statusChecking'),
      }
    }
    if (isInstalling) {
      return {
        tone: 'gold' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: t('update.settings.statusInstalling'),
      }
    }
    if (isDownloading) {
      return {
        tone: 'gold' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: t('update.settings.statusDownloading', {
          version: updateInfo?.version || '',
          progress: downloadProgress,
        }),
      }
    }
    if (isVerifying) {
      return {
        tone: 'gold' as const,
        icon: <Loader2 size={13} className="animate-spin" />,
        text: t('update.settings.statusVerifying'),
      }
    }
    if (isReady) {
      return {
        tone: 'emerald' as const,
        icon: <ShieldCheck size={14} />,
        text: t('update.settings.statusReady', { version: updateInfo?.version || '' }),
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
        text: t('update.settings.statusAvailable', { version: updateInfo.version }),
      }
    }
    if (isUpToDate) {
      return {
        tone: 'emerald' as const,
        icon: <CheckCircle2 size={13} />,
        text: lastCheckedAt
          ? t('update.settings.statusUpToDateChecked', {
              checkedAt: formatRelativeCheckedAt(lastCheckedAt, locale),
            })
          : t('update.settings.statusUpToDate'),
      }
    }
    return {
      tone: 'muted' as const,
      icon: <ShieldCheck size={13} />,
      text: t('update.settings.statusIdle'),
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
    locale,
    t,
  ])

  return (
    <div className="upd-page">
      <header className="upd-page-header">
        <h2 className="upd-page-title">{t('update.settings.title')}</h2>
        <p className="upd-page-subtitle">{t('update.settings.subtitle')}</p>
      </header>

      {/* ============ 主版本卡片 ============ */}
      <section className="upd-hero-card">
        <div className="upd-hero-glow" aria-hidden="true" />

        <div className="upd-hero-main">
          <div className="upd-hero-identity">
            <BrandVesicaEmblem active={checking || downloading || isReady || isInstalling} />

            <div className="upd-hero-text">
              <div className="upd-hero-title-row">
                <span className="upd-app-name">{t('app.name')}</span>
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
                <span>{t('update.settings.cancelDownload')}</span>
              </button>
            ) : isReady ? (
              <button
                type="button"
                className="upd-btn-emerald"
                onClick={installNow}
                disabled={isInstalling}
              >
                <RotateCw size={14} />
                <span>{t('update.settings.restartAndInstall')}</span>
              </button>
            ) : updateAvailable && updateInfo ? (
              <button
                type="button"
                className="upd-btn-emerald"
                onClick={startUpdate}
                disabled={checking || downloading || isInstalling}
              >
                {isVerifying ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>{t('update.modal.verifyingBtn')}</span>
                  </>
                ) : (
                  <>
                    <Download size={14} />
                    <span>{t('update.settings.updateNow')}</span>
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
                <span>
                  {checking ? t('update.settings.checkingBtn') : t('update.settings.checkUpdates')}
                </span>
              </button>
            )}

            <button
              type="button"
              className="upd-btn-secondary"
              onClick={openManualDownload}
              title={t('update.settings.manualDownloadTitle')}
            >
              <ExternalLink size={13} />
              <span>{t('update.settings.manualDownload')}</span>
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
                  {t('update.modal.countdownBefore')}
                  <strong>{autoInstallCountdown}</strong>
                  {t('update.settings.countdownAfter')}
                </span>
              </div>
              <div className="upd-countdown-actions">
                <button type="button" className="upd-chip-btn is-primary" onClick={installNow}>
                  {t('update.settings.installNow')}
                </button>
                <button type="button" className="upd-chip-btn" onClick={cancelPendingInstall}>
                  {t('update.modal.skipInstall')}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 底部极简元信息条 */}
        <div className="upd-hero-meta-strip">
          <div className="upd-meta-item">
            <Cpu size={12.5} />
            <span>{formatPlatformLabel(runtimeInfo.platform, locale)}</span>
          </div>
          <div className="upd-meta-item">
            <ShieldCheck size={12.5} />
            <span>{t('update.settings.sha256Auto')}</span>
          </div>
          <div className="upd-meta-item">
            <Clock size={12.5} />
            <span>
              {t('update.settings.lastChecked', {
                time: formatRelativeCheckedAt(lastCheckedAt, locale),
              })}
            </span>
          </div>
        </div>
      </section>

      {/* ============ 新版本详情卡片（仅在发现新版本时展示） ============ */}
      {updateAvailable && updateInfo && (
        <section className="upd-release-card">
          <div className="upd-release-card-head">
            <div className="upd-release-card-title-row">
              <span className="upd-release-badge">{t('update.settings.newReleaseBadge')}</span>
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
              <span>{t('update.settings.releaseNotesLink')}</span>
              <ExternalLink size={12} />
            </button>
          </div>

          <div className="upd-release-card-body">
            <ReleaseNotes notes={updateInfo.body || ''} />
          </div>
        </section>
      )}

      {history.length > 0 && (
        <section className="upd-release-card update-history" aria-label={t('update.settings.recentUpdates')}>
          <div className="upd-release-card-head">{t('update.settings.recentUpdates')}</div>
          {history.map(item => (
            <details key={item.version}>
              <summary>
                v{item.version}
                {item.version === currentInstalledVersion && ` · ${t('update.settings.currentTag')}`}
                {item.publishedAt && <time>{formatReleaseDate(item.publishedAt)}</time>}
              </summary>
              <div className="upd-release-card-body">
                <ReleaseNotes notes={item.notes} />
              </div>
            </details>
          ))}
        </section>
      )}
    </div>
  )
}
