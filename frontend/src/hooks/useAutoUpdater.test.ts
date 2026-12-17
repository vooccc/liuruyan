// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isNewerVersion, useAutoUpdater } from './useAutoUpdater'
import { formatBytes, formatEta, formatSpeed, formatRouteLabel } from '../lib/updateFormat'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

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
})
