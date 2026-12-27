// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getVersion } from '@tauri-apps/api/app'
import { invoke } from '@tauri-apps/api/core'
import { openExternal } from '../lib/externalLinks'
import { isNewerVersion, useAutoUpdater } from './useAutoUpdater'
import { formatBytes, formatEta, formatSpeed, formatRouteLabel } from '../lib/updateFormat'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

vi.mock('../lib/externalLinks', () => ({ openExternal: vi.fn() }))

vi.mock('@tauri-apps/api/app', () => ({
  getVersion: vi.fn().mockResolvedValue('2.0.30'),
}))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({
    canAutoInstall: true,
    isDev: false,
    platform: 'windows',
    updatesDir: '~\\AppData\\Local\\liuruyan-updates',
  }),
}))

describe('updater helpers', () => {
  it('compares semantic versions accurately', () => {
    expect(isNewerVersion('2.0.31', '2.0.30')).toBe(true)
    expect(isNewerVersion('v2.1.0', '2.0.30')).toBe(true)
    expect(isNewerVersion('2.0.30', '2.0.30')).toBe(false)
    expect(isNewerVersion('2.0.29', '2.0.30')).toBe(false)
    expect(isNewerVersion('2.0.31-rc.1', '2.0.30')).toBe(true)
  })

  it('formats byte sizes, transfer speed, ETA and route labels', () => {
    expect(formatBytes(0)).toBe('—')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1024 * 1024 * 92.6)).toBe('92.6 MB')
    expect(formatSpeed(1024 * 1024 * 12.5)).toBe('12.5 MB/s')
    expect(formatEta(0.4)).toBe('即将完成')
    expect(formatEta(18)).toBe('约 18 秒')
    expect(formatEta(75)).toBe('约 1 分 15 秒')
    expect(formatRouteLabel('proxy')).toBe('代理加速通道')
    expect(formatRouteLabel('cache')).toBe('本地已校验缓存')
  })
})

describe('useAutoUpdater stability', () => {
  let unmount: (() => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    if (typeof window !== 'undefined' && typeof window.localStorage?.clear === 'function') {
      window.localStorage.clear()
    }
  })

  afterEach(() => {
    if (unmount) {
      unmount()
      unmount = null
    }
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('rechecks a missing installer without opening the browser and installs only after it appears', async () => {
    vi.mocked(getVersion).mockResolvedValueOnce('2.0.33')
    const page = 'https://github.com/vooccc/liuruyan/releases/tag/v2.0.34'
    const name = 'liuruyan_2.0.34_x64-setup.exe'
    const url = `https://github.com/vooccc/liuruyan/releases/download/v2.0.34/${name}`
    const digest = 'a'.repeat(64)
    const release = { success: true, latest_version: '2.0.34', html_url: page, download_url: page }
    const json = (value: unknown) => ({ ok: true, json: async () => value }) as Response
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/check_update?')) return json(release)
      if (String(input).endsWith('/download/status')) return json({ state: 'idle' })
      return json({ state: 'ready', installer_path: name, sha256_verified: true })
    })
    let updater!: ReturnType<typeof useAutoUpdater>
    function Harness() {
      updater = useAutoUpdater()
      return null
    }
    const root = createRoot(document.createElement('div'))
    unmount = () => act(() => root.unmount())
    await act(async () => { root.render(createElement(Harness)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
    expect(updater.currentInstalledVersion).toBe('2.0.33')
    expect(updater.updateAvailable).toBe(true)
    await act(async () => { await updater.startUpdate() })
    expect(openExternal).not.toHaveBeenCalled()
    expect(updater.error).toContain('安装包')
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)

    Object.assign(release, { download_url: url, asset_name: name, asset_size: 118657579, sha256: digest })
    await act(async () => { await updater.startUpdate() })
    const posts = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
    expect(posts).toHaveLength(1)
    expect(posts[0][0]).toMatch(/\/utility\/update\/download$/)
    expect(JSON.parse(String(posts[0][1]?.body))).toMatchObject({
      version: '2.0.34', download_url: url, expected_size: 118657579, expected_sha256: digest,
    })
    expect(updater.autoInstallCountdown).toBe(3)
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })
    expect(invoke).toHaveBeenCalledWith('install_downloaded_update', expect.objectContaining({
      installerPath: name, expectedSha256: digest, relaunch: true,
    }))
    expect(openExternal).not.toHaveBeenCalled()
    await updater.openManualDownload()
    expect(openExternal).toHaveBeenCalledWith(page)
  })

  it('requires a second confirmation if the installer recheck finds a newer version', async () => {
    const releases = 'https://github.com/vooccc/liuruyan/releases'
    const reply = (body: unknown) => ({ ok: true, json: async () => body }) as Response
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(reply({ success: true, latest_version: '2.0.34', download_url: `${releases}/tag/v2.0.34` }))
      .mockResolvedValueOnce(reply({ state: 'idle' }))
      .mockResolvedValueOnce({ ok: false, status: 503 } as Response)
      .mockResolvedValueOnce(reply([{
        tag_name: 'v2.0.35', html_url: `${releases}/tag/v2.0.35`,
        assets: [
          { state: 'starter', size: 128, browser_download_url: `${releases}/download/v2.0.35/pending.exe` },
          { state: 'uploaded', size: 0, browser_download_url: `${releases}/download/v2.0.35/empty.exe` },
          { state: 'uploaded', size: 118657579, browser_download_url: `${releases}/download/v2.0.35/liuruyan_2.0.35_x64-setup.exe` },
        ],
      }]))
    let updater!: ReturnType<typeof useAutoUpdater>
    function Harness() {
      updater = useAutoUpdater()
      return null
    }
    const root = createRoot(document.createElement('div'))
    unmount = () => act(() => root.unmount())
    await act(async () => { root.render(createElement(Harness)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })
    expect(updater.updateInfo?.version).toBe('2.0.34')
    await act(async () => { await updater.startUpdate() })
    expect(updater.updateInfo?.version).toBe('2.0.35')
    expect(updater.updateInfo?.downloadUrl).toBe(`${releases}/download/v2.0.35/liuruyan_2.0.35_x64-setup.exe`)
    expect(updater.error).toContain('确认版本')
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
    expect(openExternal).not.toHaveBeenCalled()
    expect(updater.autoInstallCountdown).toBeNull()
  })

  it('runs startup check only once and does not re-fetch loop on phase changes', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        latest_version: '2.0.30',
        release_name: 'v2.0.30',
        release_notes: '',
        published_at: '2026-12-12T04:51:10Z',
        download_url:
          'https://github.com/vooccc/liuruyan/releases/download/v2.0.30/liuruyan_2.0.30_x64-setup.exe',
        html_url: 'https://github.com/vooccc/liuruyan/releases/tag/v2.0.30',
        recent_releases: [],
      }),
    } as Response)

    let latestState!: ReturnType<typeof useAutoUpdater>
    function Harness() {
      latestState = useAutoUpdater()
      return null
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    unmount = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(createElement(Harness))
      await vi.advanceTimersByTimeAsync(0)
    })

    // 推进超过 3 秒首次静默检测延迟
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500)
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(latestState.phase).toBe('up-to-date')

    // 继续推进 60 秒：严禁再次触发循环拉取
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('refuses auto-install when official release sha256 is missing even if sha256Actual exists', async () => {
    vi.mocked(getVersion).mockResolvedValueOnce('2.0.34')
    const url = 'https://github.com/vooccc/liuruyan/releases/download/v2.0.35/liuruyan_2.0.35_x64-setup.exe'
    const json = (value: unknown) => ({ ok: true, json: async () => value }) as Response
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/check_update?')) {
        return json({
          success: true,
          latest_version: '2.0.35',
          download_url: url,
          html_url: 'https://github.com/vooccc/liuruyan/releases/tag/v2.0.35',
          asset_name: 'liuruyan_2.0.35_x64-setup.exe',
          asset_size: 118657579,
          sha256: null,
          cached_ready: true,
          cached_installer_path: '~\\AppData\\Local\\liuruyan-updates\\liuruyan_2.0.35_x64-setup.exe',
          cached_sha256_verified: false,
        })
      }
      return json({ state: 'idle' })
    })

    let updater!: ReturnType<typeof useAutoUpdater>
    function Harness() {
      updater = useAutoUpdater()
      return null
    }
    const root = createRoot(document.createElement('div'))
    unmount = () => act(() => root.unmount())
    await act(async () => { root.render(createElement(Harness)) })
    await act(async () => { await vi.advanceTimersByTimeAsync(3500) })

    await act(async () => { await updater.installNow() })
    expect(invoke).not.toHaveBeenCalledWith('install_downloaded_update', expect.anything())
    expect(updater.error).toContain('SHA-256')
  })
})
