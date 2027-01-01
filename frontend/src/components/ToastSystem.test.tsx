// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as externalLinks from '../lib/externalLinks'
import { ToastProvider } from './ToastSystem'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let capturedHandler: ((event: { payload: { path?: string | null; file_name?: string; success: boolean } }) => void) | null = null

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_eventName: string, handler: typeof capturedHandler) => {
    capturedHandler = handler
    return () => {
      capturedHandler = null
    }
  }),
}))

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  capturedHandler = null
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__
  vi.restoreAllMocks()
})

describe('ToastProvider Tauri webview-download-finished notifications', () => {
  it('shows download toast with Open File and Show in Folder actions when a WebView download completes', async () => {
    ;(window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {}
    const openSpy = vi.spyOn(externalLinks, 'openLocalFile').mockResolvedValue(true)
    const revealSpy = vi.spyOn(externalLinks, 'revealLocalFile').mockResolvedValue(true)

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    await act(async () => {
      root.render(
        <ToastProvider>
          <div>app</div>
        </ToastProvider>,
      )
      await Promise.resolve()
    })
    dispose = () => {
      act(() => root.unmount())
      host.remove()
    }

    expect(capturedHandler).not.toBeNull()

    const savedPath = '~\\Downloads\\自主协作观察笔记.txt'
    await act(async () => {
      capturedHandler?.({
        payload: {
          path: savedPath,
          file_name: '自主协作观察笔记.txt',
          success: true,
        },
      })
    })

    expect(host.textContent).toContain('已下载 · 自主协作观察笔记.txt')
    expect(host.textContent).toContain(savedPath)

    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('.toast-action-btn'))
    expect(buttons.map((b) => b.textContent)).toEqual(['打开文件', '打开文件夹'])

    await act(async () => {
      buttons[0].click()
      buttons[1].click()
    })
    expect(openSpy).toHaveBeenCalledWith(savedPath)
    expect(revealSpy).toHaveBeenCalledWith(savedPath)
  })
})
