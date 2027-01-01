import React, { createContext, useContext, useState, useCallback, useMemo, useRef, useEffect } from 'react'
import {
  useAutoUpdater,
  type UpdateInfo,
  type UpdatePhase,
  type UpdaterPrefs,
  type DownloadTelemetry,
  type ReleaseHistoryItem,
  type UpdateRuntimeInfo,
} from '../hooks/useAutoUpdater'
import { openExternal } from '../lib/externalLinks'
import { useI18n } from '../i18n'

interface UpdaterContextType {
  phase: UpdatePhase
  checking: boolean
  updateAvailable: boolean
  updateInfo: UpdateInfo | null
  recentReleases: ReleaseHistoryItem[]
  downloading: boolean
  downloadProgress: number
  telemetry: DownloadTelemetry
  error: string | null
  statusMessage: string | null
  currentInstalledVersion: string
  lastCheckedAt: number | null
  viaProxy: boolean
  prefs: UpdaterPrefs
  runtimeInfo: UpdateRuntimeInfo
  autoInstallCountdown: number | null
  showModal: boolean
  isSimulated: boolean
  openModal: () => void
  closeModal: () => void
  checkForUpdates: (manual?: boolean) => Promise<void>
  startUpdate: () => Promise<void>
  cancelDownload: () => Promise<void>
  installNow: () => Promise<void>
  cancelPendingInstall: () => void
  updatePrefs: (patch: Partial<UpdaterPrefs>) => void
  openManualDownload: () => Promise<void>
  simulateUpdate: () => void
  clearSimulatedUpdate: () => void
}

const UpdaterContext = createContext<UpdaterContextType | null>(null)

const SIMULATED_TOTAL_BYTES = 97_120_400

export function UpdaterProvider({ children }: { children: React.ReactNode }) {
  const { t } = useI18n()
  const realUpdater = useAutoUpdater()
  const [showModal, setShowModal] = useState(false)
  const [simulatedUpdateInfo, setSimulatedUpdateInfo] = useState<UpdateInfo | null>(null)
  const [simPhase, setSimPhase] = useState<UpdatePhase>('available')
  const [simTelemetry, setSimTelemetry] = useState<DownloadTelemetry>({
    downloadedBytes: 0,
    totalBytes: SIMULATED_TOTAL_BYTES,
    percent: 0,
    speedBps: 0,
    etaSeconds: null,
    route: 'proxy',
    installerPath: null,
    sha256Verified: false,
    sha256Actual: null,
  })
  const simTimerRef = useRef<number | null>(null)

  const clearSimTimer = useCallback(() => {
    if (simTimerRef.current !== null) {
      window.clearInterval(simTimerRef.current)
      simTimerRef.current = null
    }
  }, [])

  useEffect(() => () => clearSimTimer(), [clearSimTimer])

  const isSimulated = simulatedUpdateInfo !== null
  const updateAvailable = isSimulated ? true : realUpdater.updateAvailable
  const updateInfo = isSimulated ? simulatedUpdateInfo : realUpdater.updateInfo
  const phase: UpdatePhase = isSimulated ? simPhase : realUpdater.phase
  const telemetry = isSimulated ? simTelemetry : realUpdater.telemetry
  const downloading = isSimulated
    ? simPhase === 'downloading' || simPhase === 'verifying'
    : realUpdater.downloading
  const downloadProgress = isSimulated ? Math.round(simTelemetry.percent) : realUpdater.downloadProgress

  const openModal = useCallback(() => {
    setShowModal(true)
  }, [])

  const closeModal = useCallback(() => {
    setShowModal(false)
  }, [])

  // 模拟新版本与全自动下载流水线（便于开发与离线体验自动更新流程）
  const simulateUpdate = useCallback(() => {
    clearSimTimer()
    const cur = realUpdater.currentInstalledVersion || '2.0.30'
    const parts = cur.split('.').map((p) => parseInt(p, 10) || 0)
    const nextVer = `${parts[0] || 2}.${parts[1] || 0}.${(parts[2] || 30) + 1}`

    setSimulatedUpdateInfo({
      version: nextVer,
      currentVersion: cur,
      releaseName: t('compute.updater.simReleaseName', { version: nextVer }),
      date: new Date().toISOString(),
      assetName: `liuruyan_${nextVer}_x64-setup.exe`,
      assetSize: SIMULATED_TOTAL_BYTES,
      sha256: 'cb2d9d70406b3bbe8acb9c51de97da0ce57815dd9406dfb447110e7c18162613',
      downloadUrl: `https://github.com/vooccc/liuruyan/releases/download/v${nextVer}/liuruyan_${nextVer}_x64-setup.exe`,
      htmlUrl: 'https://github.com/vooccc/liuruyan/releases',
      body: t('compute.updater.simReleaseNotes', { version: nextVer }),
    })
    setSimPhase('available')
    setSimTelemetry({
      downloadedBytes: 0,
      totalBytes: SIMULATED_TOTAL_BYTES,
      percent: 0,
      speedBps: 0,
      etaSeconds: null,
      route: 'proxy',
      installerPath: null,
      sha256Verified: false,
      sha256Actual: null,
    })
  }, [clearSimTimer, realUpdater.currentInstalledVersion])

  const clearSimulatedUpdate = useCallback(() => {
    clearSimTimer()
    setSimulatedUpdateInfo(null)
    setSimPhase('available')
  }, [clearSimTimer])

  const startUpdate = useCallback(async () => {
    if (isSimulated) {
      if (simPhase === 'ready') {
        setSimPhase('installing')
        window.setTimeout(() => {
          setSimPhase('ready')
        }, 1200)
        return
      }
      clearSimTimer()
      setSimPhase('downloading')
      let pct = 0
      simTimerRef.current = window.setInterval(() => {
        pct = Math.min(100, pct + 12)
        const downloaded = Math.round((pct / 100) * SIMULATED_TOTAL_BYTES)
        const speed = 28_500_000
        const eta = Math.max(0, Math.ceil((SIMULATED_TOTAL_BYTES - downloaded) / speed))
        if (pct < 100) {
          setSimTelemetry((prev) => ({
            ...prev,
            downloadedBytes: downloaded,
            percent: pct,
            speedBps: speed,
            etaSeconds: eta,
          }))
        } else {
          clearSimTimer()
          setSimPhase('verifying')
          setSimTelemetry((prev) => ({
            ...prev,
            downloadedBytes: SIMULATED_TOTAL_BYTES,
            percent: 100,
            speedBps: 0,
            etaSeconds: 0,
          }))
          window.setTimeout(() => {
            setSimPhase('ready')
            setSimTelemetry((prev) => ({
              ...prev,
              installerPath: '~\\AppData\\Local\\liuruyan-updates\\simulated.exe',
              sha256Verified: true,
              sha256Actual: 'cb2d9d70406b3bbe8acb9c51de97da0ce57815dd9406dfb447110e7c18162613',
            }))
          }, 700)
        }
      }, 220)
      return
    }
    return realUpdater.startUpdate()
  }, [isSimulated, simPhase, clearSimTimer, realUpdater])

  const cancelDownload = useCallback(async () => {
    if (isSimulated) {
      clearSimTimer()
      setSimPhase('available')
      return
    }
    return realUpdater.cancelDownload()
  }, [isSimulated, clearSimTimer, realUpdater])

  const installNow = useCallback(async () => {
    if (isSimulated) {
      setSimPhase('installing')
      window.setTimeout(() => setSimPhase('ready'), 1200)
      return
    }
    return realUpdater.installNow()
  }, [isSimulated, realUpdater])

  const openManualDownload = useCallback(async () => {
    if (isSimulated) {
      await openExternal('https://github.com/vooccc/liuruyan/releases')
      return
    }
    return realUpdater.openManualDownload()
  }, [isSimulated, realUpdater])

  const value = useMemo(
    () => ({
      phase,
      checking: isSimulated ? false : realUpdater.checking,
      updateAvailable,
      updateInfo,
      recentReleases: realUpdater.recentReleases,
      downloading,
      downloadProgress,
      telemetry,
      error: isSimulated ? null : realUpdater.error,
      statusMessage: isSimulated
        ? simPhase === 'ready'
          ? t('compute.updater.simReady')
          : null
        : realUpdater.statusMessage,
      currentInstalledVersion: realUpdater.currentInstalledVersion,
      lastCheckedAt: realUpdater.lastCheckedAt,
      viaProxy: realUpdater.viaProxy,
      prefs: realUpdater.prefs,
      runtimeInfo: realUpdater.runtimeInfo,
      autoInstallCountdown: isSimulated ? null : realUpdater.autoInstallCountdown,
      showModal,
      isSimulated,
      openModal,
      closeModal,
      checkForUpdates: realUpdater.checkForUpdates,
      startUpdate,
      cancelDownload,
      installNow,
      cancelPendingInstall: realUpdater.cancelPendingInstall,
      updatePrefs: realUpdater.updatePrefs,
      openManualDownload,
      simulateUpdate,
      clearSimulatedUpdate,
    }),
    [
      phase,
      isSimulated,
      realUpdater.checking,
      updateAvailable,
      updateInfo,
      realUpdater.recentReleases,
      downloading,
      downloadProgress,
      telemetry,
      realUpdater.error,
      simPhase,
      realUpdater.statusMessage,
      realUpdater.currentInstalledVersion,
      realUpdater.lastCheckedAt,
      realUpdater.viaProxy,
      realUpdater.prefs,
      realUpdater.runtimeInfo,
      realUpdater.autoInstallCountdown,
      showModal,
      openModal,
      closeModal,
      realUpdater.checkForUpdates,
      startUpdate,
      cancelDownload,
      installNow,
      realUpdater.cancelPendingInstall,
      realUpdater.updatePrefs,
      openManualDownload,
      simulateUpdate,
      clearSimulatedUpdate,
    ]
  )

  return <UpdaterContext.Provider value={value}>{children}</UpdaterContext.Provider>
}

export function useUpdaterContext() {
  const ctx = useContext(UpdaterContext)
  if (!ctx) {
    throw new Error('useUpdaterContext must be used within an UpdaterProvider')
  }
  return ctx
}
