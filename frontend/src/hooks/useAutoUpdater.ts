import { useState, useEffect, useCallback, useRef } from 'react'
import { API_BASE } from '../api/base'
import { openExternal } from '../lib/externalLinks'
import { useI18n } from '../i18n'

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

export type InstallMode = 'passive' | 'silent'

export type DownloadRoute = 'proxy' | 'direct' | 'mirror' | 'cache' | null

export interface UpdaterPrefs {
  autoCheck: boolean
  autoDownload: boolean
  autoRelaunch: boolean
  installMode: InstallMode
}

export interface ReleaseHistoryItem {
  version: string
  name: string
  notes: string
  publishedAt: string
  htmlUrl: string
  downloadUrl: string
  assetName?: string | null
  assetSize?: number | null
  sha256?: string | null
}

export interface UpdateInfo {
  version: string
  currentVersion: string
  releaseName?: string
  body?: string
  date?: string
  downloadUrl?: string
  htmlUrl?: string
  assetName?: string | null
  assetSize?: number | null
  sha256?: string | null
}

export interface DownloadTelemetry {
  downloadedBytes: number
  totalBytes: number
  percent: number
  speedBps: number
  etaSeconds: number | null
  route: DownloadRoute
  installerPath: string | null
  sha256Verified: boolean
  sha256Actual: string | null
}

export interface UpdateRuntimeInfo {
  canAutoInstall: boolean
  isDev: boolean
  platform: string
  updatesDir: string
}

const PREFS_STORAGE_KEY = 'lr:auto-updater-prefs:v1'
const DEFAULT_PREFS: UpdaterPrefs = {
  autoCheck: true,
  autoDownload: false,
  autoRelaunch: true,
  installMode: 'passive',
}
const BACKGROUND_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // 每 6 小时后台静默复检一次

const EMPTY_TELEMETRY: DownloadTelemetry = {
  downloadedBytes: 0,
  totalBytes: 0,
  percent: 0,
  speedBps: 0,
  etaSeconds: null,
  route: null,
  installerPath: null,
  sha256Verified: false,
  sha256Actual: null,
}

const GITHUB_RELEASES_URL = 'https://github.com/vooccc/liuruyan/releases'

export function isNewerVersion(remoteVer: string, localVer: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^[^\d]*/, '')
      .split(/[-+]/)[0]
      .split('.')
      .map((p) => parseInt(p, 10) || 0)
  const r = parse(remoteVer)
  const l = parse(localVer)
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const rv = r[i] || 0
    const lv = l[i] || 0
    if (rv > lv) return true
    if (rv < lv) return false
  }
  return false
}

function installerUrl(value: unknown): string {
  if (typeof value !== 'string' || !value) return ''
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && /\.exe$/i.test(url.pathname) ? value : ''
  } catch {
    return ''
  }
}

function loadStoredPrefs(): UpdaterPrefs {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY)
    if (!raw) return DEFAULT_PREFS
    const parsed = JSON.parse(raw) as Partial<UpdaterPrefs>
    return {
      autoCheck: typeof parsed.autoCheck === 'boolean' ? parsed.autoCheck : DEFAULT_PREFS.autoCheck,
      autoDownload:
        typeof parsed.autoDownload === 'boolean' ? parsed.autoDownload : DEFAULT_PREFS.autoDownload,
      autoRelaunch:
        typeof parsed.autoRelaunch === 'boolean' ? parsed.autoRelaunch : DEFAULT_PREFS.autoRelaunch,
      installMode: parsed.installMode === 'silent' ? 'silent' : 'passive',
    }
  } catch {
    return DEFAULT_PREFS
  }
}

function mapServerTelemetry(data: Record<string, any>): DownloadTelemetry {
  const route =
    data.route === 'proxy' || data.route === 'direct' || data.route === 'mirror' || data.route === 'cache'
      ? data.route
      : null
  return {
    downloadedBytes: Number(data.downloaded_bytes) || 0,
    totalBytes: Number(data.total_bytes) || 0,
    percent: Number(data.percent) || 0,
    speedBps: Number(data.speed_bps) || 0,
    etaSeconds: typeof data.eta_seconds === 'number' ? data.eta_seconds : null,
    route,
    installerPath: typeof data.installer_path === 'string' ? data.installer_path : null,
    sha256Verified: Boolean(data.sha256_verified),
    sha256Actual: typeof data.sha256_actual === 'string' ? data.sha256_actual : null,
  }
}

export function useAutoUpdater() {
  const { t } = useI18n()
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const [updateAvailable, setUpdateAvailable] = useState(false)
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [recentReleases, setRecentReleases] = useState<ReleaseHistoryItem[]>([])
  const [telemetry, setTelemetry] = useState<DownloadTelemetry>(EMPTY_TELEMETRY)
  const [error, setError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [currentInstalledVersion, setCurrentInstalledVersion] = useState<string>('2.0.35')
  const [versionLoaded, setVersionLoaded] = useState(false)
  const [lastCheckedAt, setLastCheckedAt] = useState<number | null>(null)
  const [viaProxy, setViaProxy] = useState(false)
  const [prefs, setPrefs] = useState<UpdaterPrefs>(() => loadStoredPrefs())
  const [runtimeInfo, setRuntimeInfo] = useState<UpdateRuntimeInfo>({
    canAutoInstall: false,
    isDev: false,
    platform: 'web',
    updatesDir: '',
  })
  const [autoInstallCountdown, setAutoInstallCountdown] = useState<number | null>(null)

  const versionRef = useRef(currentInstalledVersion)
  versionRef.current = currentInstalledVersion
  const phaseRef = useRef(phase)
  phaseRef.current = phase
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const runtimeRef = useRef(runtimeInfo)
  runtimeRef.current = runtimeInfo
  const updateInfoRef = useRef(updateInfo)
  updateInfoRef.current = updateInfo
  const telemetryRef = useRef(telemetry)
  telemetryRef.current = telemetry

  const pollTimerRef = useRef<number | null>(null)
  const countdownTimerRef = useRef<number | null>(null)
  const pendingAutoInstallRef = useRef(false)
  const autoDownloadedVersionRef = useRef<string | null>(null)
  const inFlightCheckRef = useRef(false)
  const didInitialCheckRef = useRef(false)

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const clearCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current)
      countdownTimerRef.current = null
    }
    setAutoInstallCountdown(null)
  }, [])

  const updatePrefs = useCallback((patch: Partial<UpdaterPrefs>) => {
    setPrefs((prev) => {
      const next: UpdaterPrefs = {
        ...prev,
        ...patch,
      }
      try {
        localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(next))
      } catch {
        // ignore storage quota errors
      }
      return next
    })
  }, [])

  // 初始化读取本地真实版本与 Tauri 原生安装能力
  useEffect(() => {
    let active = true
    async function initRuntime() {
      try {
        const [{ getVersion }, { invoke }] = await Promise.all([
          import('@tauri-apps/api/app'),
          import('@tauri-apps/api/core'),
        ])
        const [ver, rt] = await Promise.all([
          getVersion().catch(() => null),
          invoke<UpdateRuntimeInfo>('get_update_runtime_info').catch(() => null),
        ])
        if (!active) return
        if (ver) {
          setCurrentInstalledVersion(ver)
          versionRef.current = ver
        }
        if (rt) {
          setRuntimeInfo(rt)
          runtimeRef.current = rt
        }
      } catch {
        // 非 Tauri 环境（纯浏览器 / VSCode Webview）保持默认
      } finally {
        if (active) setVersionLoaded(true)
      }
    }
    void initRuntime()
    return () => {
      active = false
    }
  }, [])

  // 立即拉起已下载安装包的自动覆盖升级
  const installNow = useCallback(async () => {
    clearCountdownTimer()
    pendingAutoInstallRef.current = false
    const info = updateInfoRef.current
    const tel = telemetryRef.current

    if (!runtimeRef.current.canAutoInstall) {
      const fallbackUrl = info?.downloadUrl || info?.htmlUrl || `${GITHUB_RELEASES_URL}/latest`
      await openExternal(fallbackUrl)
      return
    }

    if (!tel.installerPath) {
      setError(t('compute.updater.errNoInstaller'))
      setPhase('available')
      return
    }

    const officialSha256 = (info?.sha256 || '').trim().replace(/^sha256:/i, '').toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(officialSha256)) {
      setError(t('compute.updater.errMissingSha256'))
      setStatusMessage(null)
      setPhase('ready')
      return
    }

    try {
      setPhase('installing')
      setError(null)
      setStatusMessage(t('compute.updater.statusInstalling'))
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('install_downloaded_update', {
        installerPath: tel.installerPath,
        expectedSha256: officialSha256,
        silent: prefsRef.current.installMode === 'silent',
        relaunch: prefsRef.current.autoRelaunch,
      })
      // 成功拉起后 Rust 端会关闭后端并退出当前进程，由 NSIS 完成覆盖与自动重启
    } catch (err: any) {
      const msg = typeof err === 'string' ? err : err?.message || t('compute.updater.errInstallStart')
      setError(msg)
      setStatusMessage(null)
      // 保留 ready 状态以便用户直接重试安装，无需重新下载
      setPhase('ready')
    }
  }, [clearCountdownTimer])

  const beginAutoInstallCountdown = useCallback(() => {
    clearCountdownTimer()
    let remaining = 3
    setAutoInstallCountdown(remaining)
    countdownTimerRef.current = window.setInterval(() => {
      remaining -= 1
      if (remaining <= 0) {
        clearCountdownTimer()
        void installNow()
      } else {
        setAutoInstallCountdown(remaining)
      }
    }, 1000)
  }, [clearCountdownTimer, installNow])

  const cancelPendingInstall = useCallback(() => {
    pendingAutoInstallRef.current = false
    clearCountdownTimer()
  }, [clearCountdownTimer])

  // 启动后台轮询下载/校验进度
  const startPollingDownload = useCallback(() => {
    clearPollTimer()
    pollTimerRef.current = window.setInterval(async () => {
      try {
        const res = await fetch(`${API_BASE}/utility/update/download/status`, {
          signal: AbortSignal.timeout(4000),
        })
        if (!res.ok) return
        const data = await res.json()
        const mapped = mapServerTelemetry(data)
        setTelemetry(mapped)
        telemetryRef.current = mapped

        if (data.state === 'downloading') {
          setPhase('downloading')
        } else if (data.state === 'verifying') {
          setPhase('verifying')
        } else if (data.state === 'ready') {
          clearPollTimer()
          setPhase('ready')
          setError(null)
          setStatusMessage(
            mapped.sha256Verified
              ? t('compute.updater.statusReadyVerified')
              : t('compute.updater.statusReadyUnverified')
          )
          if (pendingAutoInstallRef.current && runtimeRef.current.canAutoInstall) {
            pendingAutoInstallRef.current = false
            beginAutoInstallCountdown()
          }
        } else if (data.state === 'cancelled') {
          clearPollTimer()
          pendingAutoInstallRef.current = false
          setPhase('available')
          setStatusMessage(t('compute.updater.statusPausedResume'))
        } else if (data.state === 'error') {
          clearPollTimer()
          pendingAutoInstallRef.current = false
          setPhase('error')
          setError(data.error || t('compute.updater.errDownloadFailed'))
        }
      } catch {
        // 单次轮询抖动忽略，下个周期继续
      }
    }, 350)
  }, [clearPollTimer, beginAutoInstallCountdown])

  // 触发全自动流式下载（autoInstallAfterDownload=true 时下载校验完自动倒计时安装）
  const startDownload = useCallback(
    async (infoOverride?: UpdateInfo | null, autoInstallAfterDownload = false) => {
      const target = infoOverride || updateInfoRef.current
      if (!target) return

      // 若已就绪且请求立即安装，直接进入安装
      if (
        telemetryRef.current.installerPath &&
        phaseRef.current === 'ready' &&
        autoInstallAfterDownload &&
        runtimeRef.current.canAutoInstall
      ) {
        await installNow()
        return
      }

      if (!installerUrl(target.downloadUrl)) {
        if (!runtimeRef.current.canAutoInstall) {
          await openExternal(target.htmlUrl || `${GITHUB_RELEASES_URL}/latest`)
          return
        }
        setPhase('available')
        setError(t('compute.updater.errNoWinInstaller', { version: target.version }))
        return
      }

      pendingAutoInstallRef.current = autoInstallAfterDownload
      clearCountdownTimer()
      setError(null)
      setStatusMessage(null)
      setPhase('downloading')

      try {
        const res = await fetch(`${API_BASE}/utility/update/download`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            version: target.version,
            download_url: target.downloadUrl,
            asset_name: target.assetName || undefined,
            expected_size: target.assetSize || undefined,
            expected_sha256: target.sha256 || undefined,
          }),
          signal: AbortSignal.timeout(10000),
        })

        if (!res.ok) {
          const detail = await res.json().catch(() => ({}))
          throw new Error(detail?.detail || t('compute.updater.errStartDownloadHttp', { status: res.status }))
        }

        const data = await res.json()
        const mapped = mapServerTelemetry(data)
        setTelemetry(mapped)
        telemetryRef.current = mapped

        if (data.state === 'ready') {
          setPhase('ready')
          setStatusMessage(
            mapped.sha256Verified
              ? t('compute.updater.statusReadyDirectVerified')
              : t('compute.updater.statusReadyDirect')
          )
          if (autoInstallAfterDownload && runtimeRef.current.canAutoInstall) {
            pendingAutoInstallRef.current = false
            beginAutoInstallCountdown()
          }
          return
        }

        startPollingDownload()
      } catch (err: any) {
        pendingAutoInstallRef.current = false
        setPhase('error')
        setError(err?.message || t('compute.updater.errCannotStartDownload'))
      }
    },
    [installNow, clearCountdownTimer, beginAutoInstallCountdown, startPollingDownload]
  )

  // 取消正在进行的下载（保留分片可续传）
  const cancelDownload = useCallback(async () => {
    pendingAutoInstallRef.current = false
    clearCountdownTimer()
    clearPollTimer()
    try {
      await fetch(`${API_BASE}/utility/update/download/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
      })
    } catch {
      // ignore
    }
    setPhase(updateInfoRef.current ? 'available' : 'idle')
    setStatusMessage(t('compute.updater.statusPausedManual'))
  }, [clearCountdownTimer, clearPollTimer])

  // 检查更新（优先走后端智能代理检测，兼容前端直连 GitHub Releases API 降级）
  const checkForUpdates = useCallback(
    async (manual = false, forInstall = false) => {
      if (inFlightCheckRef.current) return
      inFlightCheckRef.current = true
      const localVer = versionRef.current
      try {
        if (manual || phaseRef.current === 'idle' || phaseRef.current === 'error') {
          setPhase((prev) =>
            prev === 'downloading' || prev === 'verifying' || prev === 'installing' || prev === 'ready'
              ? prev
              : 'checking'
          )
        }
        setError(null)
        if (manual) setStatusMessage(null)

        // 1. 优先走后端代理 + 历史版本 + 缓存状态检测
        try {
          const res = await fetch(
            `${API_BASE}/utility/check_update?current_version=${encodeURIComponent(localVer)}`,
            { signal: AbortSignal.timeout(12000) }
          )
          if (res.ok) {
            const data = await res.json()
            setLastCheckedAt(Date.now())
            setViaProxy(Boolean(data.via_proxy))

            if (Array.isArray(data.recent_releases)) {
              setRecentReleases(
                data.recent_releases.map((item: any) => ({
                  version: String(item.version || ''),
                  name: String(item.name || `v${item.version || ''}`),
                  notes: String(item.notes || ''),
                  publishedAt: String(item.published_at || ''),
                  htmlUrl: String(item.html_url || GITHUB_RELEASES_URL),
                  downloadUrl: installerUrl(item.download_url),
                  assetName: item.asset_name ?? null,
                  assetSize: typeof item.asset_size === 'number' ? item.asset_size : null,
                  sha256: item.sha256 ?? null,
                }))
              )
            }

            if (data.success && data.latest_version) {
              const hasNew = isNewerVersion(data.latest_version, localVer)
              if (hasNew) {
                const info: UpdateInfo = {
                  version: data.latest_version,
                  currentVersion: localVer,
                  releaseName: data.release_name || `v${data.latest_version}`,
                  body: data.release_notes || '',
                  date: data.published_at || '',
                  downloadUrl: installerUrl(data.download_url),
                  htmlUrl: data.html_url || GITHUB_RELEASES_URL,
                  assetName: data.asset_name ?? null,
                  assetSize: typeof data.asset_size === 'number' ? data.asset_size : null,
                  sha256: data.sha256 ?? null,
                }
                setUpdateAvailable(true)
                setUpdateInfo(info)
                updateInfoRef.current = info

                // 命中本地已校验缓存 -> 直接就绪
                if (data.cached_ready && data.cached_installer_path) {
                  const readyTel: DownloadTelemetry = {
                    downloadedBytes: info.assetSize || 0,
                    totalBytes: info.assetSize || 0,
                    percent: 100,
                    speedBps: 0,
                    etaSeconds: 0,
                    route: 'cache',
                    installerPath: data.cached_installer_path,
                    sha256Verified: Boolean(data.cached_sha256_verified),
                    sha256Actual: info.sha256 || null,
                  }
                  setTelemetry(readyTel)
                  telemetryRef.current = readyTel
                  setPhase('ready')
                  setStatusMessage(t('compute.updater.statusCachedReady'))
                  return
                }

                // 检查后端是否已在下载中
                try {
                  const stRes = await fetch(`${API_BASE}/utility/update/download/status`, {
                    signal: AbortSignal.timeout(3000),
                  })
                  if (stRes.ok) {
                    const st = await stRes.json()
                    if (
                      st.version === info.version &&
                      (st.state === 'downloading' || st.state === 'verifying')
                    ) {
                      const mapped = mapServerTelemetry(st)
                      setTelemetry(mapped)
                      telemetryRef.current = mapped
                      setPhase(st.state)
                      startPollingDownload()
                      return
                    }
                  }
                } catch {
                  // ignore
                }

                setPhase('available')

                // 开启了自动后台下载 + 桌面端支持自动安装 + 该版本尚未自动触发过 -> 静默后台拉取
                if (
                  !forInstall &&
                  prefsRef.current.autoDownload &&
                  runtimeRef.current.canAutoInstall &&
                  info.downloadUrl &&
                  autoDownloadedVersionRef.current !== info.version
                ) {
                  autoDownloadedVersionRef.current = info.version
                  void startDownload(info, false)
                }
              } else {
                setUpdateAvailable(false)
                setUpdateInfo(null)
                updateInfoRef.current = null
                setPhase('up-to-date')
                setStatusMessage(t('compute.updater.statusUpToDate', { version: localVer }))
              }
              return
            } else if (data.message) {
              setPhase('error')
              if (manual) setError(data.message)
              return
            }
          }
        } catch (backendErr) {
          console.warn('[AutoUpdater] 后端代理检测跳过，尝试直连 GitHub Releases:', backendErr)
        }

        // 2. 前端直连 GitHub Releases API 降级检测
        try {
          const ghRes = await fetch('https://api.github.com/repos/vooccc/liuruyan/releases?per_page=6', {
            headers: { Accept: 'application/vnd.github+json' },
            signal: AbortSignal.timeout(9000),
          })
          if (ghRes.ok) {
            const list = await ghRes.json()
            setLastCheckedAt(Date.now())
            setViaProxy(false)
            const validList = Array.isArray(list) ? list.filter((r: any) => r && !r.draft) : []
            const stableList = validList.filter((r: any) => !r.prerelease)
            const pickedList = stableList.length > 0 ? stableList : validList

            const mappedHistory: ReleaseHistoryItem[] = pickedList.map((r: any) => {
              const ver = String(r.tag_name || '').replace(/^[^\d]*/, '')
              const exeAsset = r.assets?.find(
                (a: any) => a?.state === 'uploaded' && Number.isSafeInteger(a.size) && a.size > 0 && installerUrl(a.browser_download_url)
              )
              const digest =
                typeof exeAsset?.digest === 'string' ? exeAsset.digest.replace(/^sha256:/i, '') : null
              return {
                version: ver,
                name: r.name || `v${ver}`,
                notes: r.body || '',
                publishedAt: r.published_at || '',
                htmlUrl: r.html_url || GITHUB_RELEASES_URL,
                downloadUrl: installerUrl(exeAsset?.browser_download_url),
                assetName: exeAsset?.name || null,
                assetSize: typeof exeAsset?.size === 'number' ? exeAsset.size : null,
                sha256: digest,
              }
            })
            setRecentReleases(mappedHistory)

            const latest = mappedHistory[0]
            if (latest && latest.version) {
              const hasNew = isNewerVersion(latest.version, localVer)
              if (hasNew) {
                const info: UpdateInfo = {
                  version: latest.version,
                  currentVersion: localVer,
                  releaseName: latest.name,
                  body: latest.notes,
                  date: latest.publishedAt,
                  downloadUrl: latest.downloadUrl,
                  htmlUrl: latest.htmlUrl,
                  assetName: latest.assetName,
                  assetSize: latest.assetSize,
                  sha256: latest.sha256,
                }
                setUpdateAvailable(true)
                setUpdateInfo(info)
                updateInfoRef.current = info
                setPhase('available')
              } else {
                setUpdateAvailable(false)
                setUpdateInfo(null)
                updateInfoRef.current = null
                setPhase('up-to-date')
                setStatusMessage(t('compute.updater.statusUpToDate', { version: localVer }))
              }
              return
            }
          } else if (ghRes.status === 404) {
            setPhase('error')
            if (manual) setError(t('compute.updater.errNoGithubRelease'))
            return
          }
        } catch (ghErr) {
          console.warn('[AutoUpdater] 直连 GitHub API 失败:', ghErr)
          setPhase('error')
          if (manual) {
            setError(t('compute.updater.errNetworkLimited'))
          }
        }
      } finally {
        inFlightCheckRef.current = false
        setPhase((prev) => (prev === 'checking' ? 'idle' : prev))
      }
    },
    [startDownload, startPollingDownload]
  )

  const startUpdate = useCallback(async () => {
    const target = updateInfoRef.current
    if (!target || inFlightCheckRef.current) return
    if (phaseRef.current === 'ready' && telemetryRef.current.installerPath) {
      await installNow()
      return
    }
    if (runtimeRef.current.canAutoInstall && !target.downloadUrl) {
      await checkForUpdates(true, true)
      const refreshed = updateInfoRef.current
      if (!refreshed || refreshed === target) return
      if (refreshed.version !== target.version) {
        setError(t('compute.updater.errVersionChanged', { version: refreshed.version }))
        return
      }
    }
    await startDownload(updateInfoRef.current, true)
  }, [checkForUpdates, installNow, startDownload])

  const openManualDownload = useCallback(async () => {
    const url = updateInfoRef.current?.htmlUrl || GITHUB_RELEASES_URL
    await openExternal(url)
  }, [])

  // 等待真实版本号加载完成后：仅触发一次启动静默检测，之后每 6 小时静默复检一次
  useEffect(() => {
    if (!versionLoaded || !prefs.autoCheck) return
    let timer: number | null = null
    if (!didInitialCheckRef.current) {
      didInitialCheckRef.current = true
      timer = window.setTimeout(() => {
        void checkForUpdates(false)
      }, 3000)
    }
    const interval = window.setInterval(() => {
      void checkForUpdates(false)
    }, BACKGROUND_CHECK_INTERVAL_MS)
    return () => {
      if (timer !== null) window.clearTimeout(timer)
      window.clearInterval(interval)
    }
  }, [versionLoaded, prefs.autoCheck, checkForUpdates])

  // 卸载清理定时器
  useEffect(() => {
    return () => {
      clearPollTimer()
      clearCountdownTimer()
    }
  }, [clearPollTimer, clearCountdownTimer])

  const checking = phase === 'checking'
  const downloading = phase === 'downloading' || phase === 'verifying'

  return {
    phase,
    checking,
    updateAvailable,
    updateInfo,
    recentReleases,
    downloading,
    downloadProgress: Math.round(telemetry.percent),
    telemetry,
    error,
    statusMessage,
    currentInstalledVersion,
    lastCheckedAt,
    viaProxy,
    prefs,
    runtimeInfo,
    autoInstallCountdown,
    checkForUpdates,
    startUpdate,
    startDownload,
    cancelDownload,
    installNow,
    cancelPendingInstall,
    updatePrefs,
    openManualDownload,
  }
}
