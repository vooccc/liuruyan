// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  installSmartScrollbar,
  SMART_SCROLLBAR_FADE_STEP_MS,
  SMART_SCROLLBAR_HIDE_DELAY_MS,
} from './smartScrollbar'

function mockScrollMetrics(
  el: HTMLElement,
  opts: {
    clientHeight: number
    scrollHeight: number
    scrollTop?: number
    clientWidth?: number
    scrollWidth?: number
    scrollLeft?: number
    rect?: Partial<DOMRect>
  },
) {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: opts.clientHeight })
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: opts.scrollHeight })
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    writable: true,
    value: opts.scrollTop ?? 0,
  })
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: opts.clientWidth ?? 300 })
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: opts.scrollWidth ?? 300 })
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    writable: true,
    value: opts.scrollLeft ?? 0,
  })
  const fullRect: DOMRect = {
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 300,
    bottom: opts.clientHeight,
    width: 300,
    height: opts.clientHeight,
    toJSON: () => ({}),
    ...(opts.rect ?? {}),
  }
  vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(fullRect)
}

describe('smartScrollbar', () => {
  let cleanup: (() => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      return window.setTimeout(() => cb(performance.now()), 16)
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      window.clearTimeout(id)
    })
    document.body.innerHTML = ''
    cleanup = installSmartScrollbar()
  })

  afterEach(() => {
    cleanup?.()
    cleanup = null
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('reveals on capture scroll and smoothly steps through fade classes after 950ms idle', () => {
    const list = document.createElement('div')
    list.style.overflowY = 'auto'
    mockScrollMetrics(list, { clientHeight: 200, scrollHeight: 800, scrollTop: 40 })
    document.body.appendChild(list)

    list.dispatchEvent(new Event('scroll'))
    expect(list.classList.contains('lr-sb-visible')).toBe(true)

    vi.advanceTimersByTime(SMART_SCROLLBAR_HIDE_DELAY_MS - 10)
    expect(list.classList.contains('lr-sb-visible')).toBe(true)

    vi.advanceTimersByTime(10)
    expect(list.classList.contains('lr-sb-visible')).toBe(false)
    expect(list.classList.contains('lr-sb-fade-1')).toBe(true)

    vi.advanceTimersByTime(SMART_SCROLLBAR_FADE_STEP_MS)
    expect(list.classList.contains('lr-sb-fade-2')).toBe(true)

    vi.advanceTimersByTime(SMART_SCROLLBAR_FADE_STEP_MS)
    expect(list.classList.contains('lr-sb-fade-3')).toBe(true)

    vi.advanceTimersByTime(SMART_SCROLLBAR_FADE_STEP_MS)
    expect(list.classList.contains('lr-sb-fade-3')).toBe(false)
    expect(list.classList.contains('lr-sb-visible')).toBe(false)
  })

  it('cancels mid-fade and restores full visibility on renewed scroll', () => {
    const list = document.createElement('div')
    list.style.overflowY = 'auto'
    mockScrollMetrics(list, { clientHeight: 200, scrollHeight: 800, scrollTop: 20 })
    document.body.appendChild(list)

    list.dispatchEvent(new Event('scroll'))
    vi.advanceTimersByTime(SMART_SCROLLBAR_HIDE_DELAY_MS + SMART_SCROLLBAR_FADE_STEP_MS)
    expect(list.classList.contains('lr-sb-fade-2')).toBe(true)

    list.dispatchEvent(new Event('scroll'))
    expect(list.classList.contains('lr-sb-visible')).toBe(true)
    expect(list.classList.contains('lr-sb-fade-2')).toBe(false)

    vi.advanceTimersByTime(SMART_SCROLLBAR_HIDE_DELAY_MS - 100)
    expect(list.classList.contains('lr-sb-visible')).toBe(true)
  })

  it('ignores opted-out containers such as ChatOverlayScrollbar hosts', () => {
    const chat = document.createElement('div')
    chat.className = 'messages-container'
    chat.style.overflowY = 'auto'
    mockScrollMetrics(chat, { clientHeight: 400, scrollHeight: 1600 })
    document.body.appendChild(chat)

    chat.dispatchEvent(new Event('scroll'))
    expect(chat.classList.contains('lr-sb-visible')).toBe(false)

    const customOff = document.createElement('div')
    customOff.dataset.smartScrollbar = 'off'
    customOff.style.overflowY = 'auto'
    mockScrollMetrics(customOff, { clientHeight: 200, scrollHeight: 600 })
    document.body.appendChild(customOff)

    customOff.dispatchEvent(new Event('scroll'))
    expect(customOff.classList.contains('lr-sb-visible')).toBe(false)
  })

  it('pins scrollbar while pointer is near right edge and fades after moving away', () => {
    const list = document.createElement('div')
    list.style.overflowY = 'auto'
    mockScrollMetrics(list, {
      clientHeight: 300,
      scrollHeight: 900,
      rect: { left: 100, right: 400, top: 50, bottom: 350, width: 300, height: 300 },
    })
    const item = document.createElement('div')
    list.appendChild(item)
    document.body.appendChild(list)

    // Move within 28px of right edge (400 - 388 = 12px)
    item.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 388, clientY: 160 }))
    vi.advanceTimersByTime(20)
    expect(list.classList.contains('lr-sb-visible')).toBe(true)

    // Stays pinned indefinitely while cursor stays at edge
    vi.advanceTimersByTime(3000)
    expect(list.classList.contains('lr-sb-visible')).toBe(true)

    // Move to center of list (400 - 220 = 180px) -> unpins and fades after 950ms + 3 steps
    item.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 220, clientY: 160 }))
    vi.advanceTimersByTime(20)
    expect(list.classList.contains('lr-sb-visible')).toBe(true)

    vi.advanceTimersByTime(SMART_SCROLLBAR_HIDE_DELAY_MS + SMART_SCROLLBAR_FADE_STEP_MS * 3 + 10)
    expect(list.classList.contains('lr-sb-visible')).toBe(false)
    expect(list.classList.contains('lr-sb-fade-3')).toBe(false)
  })

  it('reveals outer scroll container on wheel chaining when inner container reaches bottom', () => {
    const outer = document.createElement('div')
    outer.style.overflowY = 'auto'
    mockScrollMetrics(outer, { clientHeight: 500, scrollHeight: 1200, scrollTop: 100 })

    const inner = document.createElement('div')
    inner.style.overflowY = 'auto'
    // Inner is already at bottom (scrollTop + clientHeight === scrollHeight)
    mockScrollMetrics(inner, { clientHeight: 200, scrollHeight: 600, scrollTop: 400 })

    const row = document.createElement('div')
    inner.appendChild(row)
    outer.appendChild(inner)
    document.body.appendChild(outer)

    row.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 }))
    expect(outer.classList.contains('lr-sb-visible')).toBe(true)
    expect(inner.classList.contains('lr-sb-visible')).toBe(false)
  })

  it('cleans up classes and listeners when uninstalled', () => {
    const list = document.createElement('div')
    list.style.overflowY = 'auto'
    mockScrollMetrics(list, { clientHeight: 200, scrollHeight: 600 })
    document.body.appendChild(list)

    list.dispatchEvent(new Event('scroll'))
    expect(list.classList.contains('lr-sb-visible')).toBe(true)

    cleanup?.()
    cleanup = null
    expect(list.classList.contains('lr-sb-visible')).toBe(false)

    list.dispatchEvent(new Event('scroll'))
    expect(list.classList.contains('lr-sb-visible')).toBe(false)
  })
})
