import './UpdateModal.css'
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
import { useI18n } from '../i18n'
import {
  formatBytes,
  formatEta,
  formatReleaseDate,
  formatRouteLabel,
  formatSpeed,
} from '../lib/updateFormat'
import { ReleaseNotes } from './ReleaseNotes'

export function UpdateModal() {
  const { locale, t } = useI18n()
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

  const isDownloading = phase === 'downloading'
  const isVerifying = phase === 'verifying'
  const isReady = phase === 'ready'
  const isInstalling = phase === 'installing'
  const routeLabel = formatRouteLabel(telemetry.route, locale)
  const speedStr = formatSpeed(telemetry.speedBps)
  const etaStr = formatEta(telemetry.etaSeconds, locale)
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
                {isReady
                  ? t('update.modal.readyTitle', { version: updateInfo.version })
                  : t('update.modal.foundTitle', { version: updateInfo.version })}
              </h2>
              <p className="update-modal-subtitle">
                {dateStr
                  ? t('update.modal.releasedOn', { date: dateStr })
                  : t('update.modal.officialRelease')}
                {updateInfo.assetSize ? ` · ${formatBytes(updateInfo.assetSize)}` : ''}
                {runtimeInfo.canAutoInstall ? ` · ${t('update.modal.autoInstallTag')}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={closeModal}
            className="update-modal-close-btn"
            title={t('window.close')}
            aria-label={t('update.modal.closeAria')}
          >
            <X size={16} />
          </button>
        </div>

        {/* 版本跃迁对比条 */}
        <div className="update-modal-version-bar">
          <div className="version-pill current">
            <span className="version-label">{t('update.modal.currentVersion')}</span>
            <span className="version-val">v{currentInstalledVersion}</span>
          </div>

          <div className="version-arrow">
            <ArrowRight size={17} />
          </div>

          <div className="version-pill target">
            <span className="version-label">
              {isReady ? t('update.modal.readyToInstall') : t('update.modal.latestRelease')}
            </span>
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
                    {isVerifying
                      ? t('update.modal.verifyingStatus')
                      : t('update.modal.downloadingStatus')}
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
                    {t('update.modal.countdownBefore')}
                    <strong>{autoInstallCountdown}</strong>
                    {t('update.modal.countdownAfter')}
                  </span>
                </div>
                <button type="button" className="upd-chip-btn" onClick={cancelPendingInstall}>
                  {t('update.modal.skipInstall')}
                </button>
              </div>
            )}

            {isReady && autoInstallCountdown === null && (
              <div className="upd-verified-banner">
                <ShieldCheck size={15} className="upd-verified-icon" />
                <span>
                  {telemetry.sha256Verified
                    ? t('update.modal.verifiedReady')
                    : t('update.modal.localReady')}
                </span>
              </div>
            )}

            {isInstalling && (
              <div className="upd-verified-banner">
                <Loader2 size={15} className="animate-spin upd-verified-icon" />
                <span>{t('update.modal.installingBanner')}</span>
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
            <span>{t('update.modal.notesTitle')}</span>
          </div>

          <div className="update-modal-notes-scroll">
            <ReleaseNotes notes={updateInfo.body || ''} />
          </div>
        </div>

        {/* 底部操作栏 */}
        <div className="update-modal-footer">
          <button type="button" onClick={closeModal} className="update-btn-ghost">
            {downloading ? t('update.modal.continueBg') : t('update.modal.later')}
          </button>

          <div className="update-modal-actions">
            <button
              type="button"
              onClick={openManualDownload}
              className="update-btn-outline"
              title={t('update.modal.releasePageTitle')}
            >
              <ExternalLink size={13} />
              <span>{t('update.modal.releasePage')}</span>
            </button>

            {isDownloading ? (
              <button type="button" onClick={cancelDownload} className="update-btn-outline">
                <Pause size={13} />
                <span>{t('update.modal.pauseDownload')}</span>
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
                    <span>{t('update.modal.installingBtn')}</span>
                  </>
                ) : (
                  <>
                    <RotateCw size={14} />
                    <span>{t('update.modal.restartInstall')}</span>
                  </>
                )}
              </button>
            ) : (
              <button
                type="button"
                onClick={startUpdate}
                disabled={phase === 'checking' || downloading || isInstalling}
                className="update-btn-primary is-emerald"
              >
                {isVerifying || phase === 'checking' ? (
                  <>
                    <Loader2 size={14} className="animate-spin" />
                    <span>
                      {isVerifying
                        ? t('update.modal.verifyingBtn')
                        : t('update.modal.checkingPkg')}
                    </span>
                  </>
                ) : (
                  <>
                    <Download size={14} />
                    <span>
                      {runtimeInfo.canAutoInstall
                        ? t('update.modal.oneClickUpdate')
                        : t('update.modal.downloadNew')}
                    </span>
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
