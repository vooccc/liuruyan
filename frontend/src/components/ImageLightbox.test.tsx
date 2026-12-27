// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearUploadedFileMetaCache,
  rememberUploadedFileMeta,
} from '../api/uploadMeta'
import { getUploadedFileUrl } from './userAttachmentFooter'
import ImageLightbox, {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  clampLightboxZoom,
  computeWheelZoomFactor,
  zoomLightboxAroundPoint,
} from './ImageLightbox'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
  document.body.style.overflow = ''
  clearUploadedFileMetaCache()
  vi.unstubAllGlobals()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.clearAllMocks()
})

function mountLightbox(
  onClose = vi.fn(),
  props?: Partial<{ src: string; caption: string; subCaption: string | undefined }>,
) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const hasExplicitSubCaption = props !== undefined && 'subCaption' in props
  act(() => {
    root.render(
      <ImageLightbox
        src={props?.src ?? 'blob:http://localhost:1420/demo-image'}
        alt={props?.caption ?? 'demo.png'}
        caption={props?.caption ?? 'demo.png'}
        subCaption={hasExplicitSubCaption ? props.subCaption : undefined}
        onClose={onClose}
      />,
    )
  })
  dispose = () => {
    act(() => root.unmount())
    host.remove()
  }
  return { onClose }
}

describe('ImageLightbox zoom helpers', () => {
  it('clamps zoom within [MIN, MAX] and snaps near 1.0', () => {
    expect(clampLightboxZoom(0.05)).toBe(LIGHTBOX_MIN_ZOOM)
    expect(clampLightboxZoom(20)).toBe(LIGHTBOX_MAX_ZOOM)
    expect(clampLightboxZoom(1.005)).toBe(1)
    expect(clampLightboxZoom(0.992)).toBe(1)
    expect(clampLightboxZoom(1.5)).toBe(1.5)
  })

  it('computes wheel zoom factors for discrete mouse wheels and fine trackpads', () => {
    expect(computeWheelZoomFactor(-100)).toBeGreaterThan(1)
    expect(computeWheelZoomFactor(100)).toBeLessThan(1)
    expect(computeWheelZoomFactor(-100) * computeWheelZoomFactor(100)).toBeCloseTo(1, 6)
    expect(computeWheelZoomFactor(-3, 1)).toBeGreaterThan(1)
    expect(computeWheelZoomFactor(-10, 0)).toBeGreaterThan(1)
    expect(computeWheelZoomFactor(0)).toBe(1)
  })

  it('keeps pointer anchor fixed when zooming in and recenters when zooming back to <= 1', () => {
    const rect = { left: 100, top: 100, width: 400, height: 200 } // center = (300, 200)
    const zoomed = zoomLightboxAroundPoint({ scale: 1, x: 0, y: 0 }, 2, 400, 200, rect)
    expect(zoomed.scale).toBe(2)
    expect(zoomed.x).toBe(-100)
    expect(zoomed.y).toBe(0)

    const back = zoomLightboxAroundPoint(zoomed, 0.5, 400, 200, rect)
    expect(back).toEqual({ scale: 1, x: 0, y: 0 })
  })
})

describe('ImageLightbox wheel zoom & interaction', () => {
  it('zooms in/out with mouse wheel and resets via toolbar/keyboard/double-click', () => {
    const { onClose } = mountLightbox()
    const dialog = document.body.querySelector('.lr-image-lightbox') as HTMLDivElement
    const img = document.body.querySelector('.lr-image-lightbox-img') as HTMLImageElement
    const readout = document.body.querySelector('.lr-image-lightbox-zoom-readout') as HTMLButtonElement

    expect(dialog).toBeTruthy()
    expect(img).toBeTruthy()
    expect(readout.textContent).toBe('100%')

    // 向上滚轮放大并阻止默认滚动
    const wheelUp = new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true })
    act(() => {
      dialog.dispatchEvent(wheelUp)
    })
    expect(wheelUp.defaultPrevented).toBe(true)
    expect(readout.textContent).toBe('115%')

    // 向下滚轮缩回 100%
    const wheelDown = new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true })
    act(() => {
      dialog.dispatchEvent(wheelDown)
    })
    expect(readout.textContent).toBe('100%')

    // 继续向下滚轮可缩小到 100% 以下，且缩小后同样可自由拖拽平移
    act(() => {
      dialog.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))
    })
    expect(readout.textContent).toBe('87%')

    const PointerEvt = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent
    act(() => {
      img.dispatchEvent(new PointerEvt('pointerdown', { button: 0, clientX: 200, clientY: 200, bubbles: true }))
    })
    expect(img.classList.contains('is-dragging')).toBe(true)
    act(() => {
      window.dispatchEvent(new PointerEvt('pointermove', { clientX: 260, clientY: 170, bubbles: true }))
      window.dispatchEvent(new PointerEvt('pointerup', { clientX: 260, clientY: 170, bubbles: true }))
    })
    expect(img.classList.contains('is-dragging')).toBe(false)
    expect(img.style.transform).toContain('translate3d(60px, -30px, 0)')

    // 点击百分比按钮复位回居中 100%
    act(() => {
      readout.click()
    })
    expect(readout.textContent).toBe('100%')
    expect(img.style.transform).toContain('translate3d(0px, 0px, 0) scale(1)')

    // 双击图片放大到 200%，再双击复位回 100%
    act(() => {
      img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    expect(readout.textContent).toBe('200%')
    act(() => {
      img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    })
    expect(readout.textContent).toBe('100%')

    // 键盘 + / 0 / Escape
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true }))
    })
    expect(readout.textContent).toBe('125%')
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }))
    })
    expect(readout.textContent).toBe('100%')
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on direct backdrop click but not when clicking the image or toolbar', () => {
    const { onClose } = mountLightbox()
    const dialog = document.body.querySelector('.lr-image-lightbox') as HTMLDivElement
    const img = document.body.querySelector('.lr-image-lightbox-img') as HTMLImageElement
    const zoomInBtn = document.body.querySelector('button[aria-label="放大"]') as HTMLButtonElement

    // 点工具条按钮不关闭
    act(() => {
      zoomInBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      zoomInBtn.click()
    })
    expect(onClose).not.toHaveBeenCalled()

    // 在图片上按下再在蒙层释放（模拟拖出图片边界）不关闭
    act(() => {
      img.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClose).not.toHaveBeenCalled()

    // 直接在蒙层按下并点击才关闭
    act(() => {
      dialog.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('displays cached upload size/mime immediately for Windows paths and appends image dimensions on load', () => {
    const winPath = '~\\.liuruyan-dev\\uploads\\1798216565029_image.png'
    rememberUploadedFileMeta(winPath, { size: 246718, mime: 'image/png' })
    const url = getUploadedFileUrl(winPath)

    mountLightbox(vi.fn(), { src: url, caption: '1798216565029_image.png' })
    const sub = document.body.querySelector('.lr-image-lightbox-caption-sub')
    expect(sub?.textContent).toBe('240.9 KB · image/png')

    const img = document.body.querySelector('.lr-image-lightbox-img') as HTMLImageElement
    Object.defineProperty(img, 'naturalWidth', { value: 1440, configurable: true })
    Object.defineProperty(img, 'naturalHeight', { value: 900, configurable: true })
    act(() => {
      img.dispatchEvent(new Event('load'))
    })
    expect(document.body.querySelector('.lr-image-lightbox-caption-sub')?.textContent).toBe(
      '240.9 KB · image/png · 1440 × 900',
    )
  })

  it('probes file size via HEAD and falls back to GET blob when HEAD fails', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 405 }))
      .mockResolvedValueOnce(new Response(new Uint8Array(2048), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }))
    vi.stubGlobal('fetch', fetchMock)

    const url = getUploadedFileUrl('~\\.liuruyan-dev\\uploads\\history_pic.png')
    mountLightbox(vi.fn(), { src: url, caption: 'history_pic.png' })

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][1]?.method).toBe('HEAD')
    expect(fetchMock.mock.calls[0][1]?.cache).toBe('no-store')
    expect(fetchMock.mock.calls[1][1]?.method).toBe('GET')
    expect(fetchMock.mock.calls[1][1]?.cache).toBe('no-store')
    expect(document.body.querySelector('.lr-image-lightbox-caption-sub')?.textContent).toBe(
      '2.0 KB · image/png',
    )
  })
})
