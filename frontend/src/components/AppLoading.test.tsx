// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AppLoading, { VesicaLoadingLogo } from './AppLoading'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllMocks()
})

describe('AppLoading & VesicaLoadingLogo (Option A Vesica Prism)', () => {
  it('renders true Vesica Piscis almond intersection clipPath, dual rings, and unique SVG ids', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    act(() => {
      root.render(
        <div>
          <VesicaLoadingLogo size={88} />
          <VesicaLoadingLogo size={54} />
        </div>,
      )
    })

    const clipPaths = Array.from(container.querySelectorAll('clipPath'))
    expect(clipPaths).toHaveLength(2)
    expect(clipPaths[0].id).not.toBe(clipPaths[1].id)

    expect(container.querySelectorAll('.vesica-lens')).toHaveLength(2)
    expect(container.querySelectorAll('.vesica-ring-draw')).toHaveLength(4)
    expect(container.querySelectorAll('.vesica-spec-left')).toHaveLength(2)
    expect(container.querySelectorAll('.vesica-spec-right')).toHaveLength(2)
    expect(container.querySelectorAll('.vesica-core-dot')).toHaveLength(2)
  })

  it('supports determinate progress bar and custom subtitle/title', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    act(() => {
      root.render(<AppLoading title="柳 如 烟" subtitle="连接本地协同引擎" progress={64} />)
    })

    expect(container.querySelector('.loading-brand-title')?.textContent).toBe('柳 如 烟')
    expect(container.querySelector('.loading-status-swap')?.textContent).toBe('连接本地协同引擎')
    const bar = container.querySelector('.loading-progress-bar')
    expect(bar?.classList.contains('is-determinate')).toBe(true)
    const fill = container.querySelector('.loading-progress-fill') as HTMLElement | null
    expect(fill?.style.width).toBe('64%')
  })

  it('inline #boot-splash SVG uses CSP-safe classes instead of inline style attributes on <stop>', () => {
    const html = readFileSync(resolve(__dirname, '../../index.html'), 'utf-8')
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const splash = doc.getElementById('boot-splash')
    expect(splash).not.toBeNull()

    const styledNodes = splash!.querySelectorAll('[style]')
    expect(styledNodes).toHaveLength(0)

    const styleText = doc.getElementById('boot-splash-style')?.textContent ?? ''
    for (const cls of [
      'bs-gold-stop-a',
      'bs-gold-stop-b',
      'bs-gold-stop-c',
      'bs-lens-mid',
      'bs-lens-edge',
    ]) {
      expect(splash!.querySelector(`.${cls}`)).not.toBeNull()
      expect(styleText).toContain(`.${cls}`)
    }
  })
})
