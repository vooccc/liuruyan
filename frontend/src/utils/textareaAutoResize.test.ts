// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { syncTextareaAutoHeight } from './textareaAutoResize'

afterEach(() => {
  document.body.innerHTML = ''
})

describe('syncTextareaAutoHeight', () => {
  it('locks parent minHeight during scrollHeight measurement and restores it afterwards', () => {
    const parent = document.createElement('form')
    const textarea = document.createElement('textarea')
    parent.appendChild(textarea)
    document.body.appendChild(parent)

    parent.style.minHeight = '10px'
    parent.getBoundingClientRect = () => ({
      width: 600,
      height: 150.5,
      top: 0,
      left: 0,
      right: 600,
      bottom: 150.5,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    textarea.value = 'line1\nline2\nline3\nline4\nline5'
    textarea.style.height = '132px'

    let observedParentMinHeight = ''
    let observedHeightDuringRead = ''
    let observedOverflowDuringRead = ''

    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get() {
        observedParentMinHeight = parent.style.minHeight
        observedHeightDuringRead = textarea.style.height
        observedOverflowDuringRead = textarea.style.overflowY
        return 132
      },
    })

    syncTextareaAutoHeight(textarea, { maxHeight: 150 })

    expect(observedParentMinHeight).toBe('150.5px')
    expect(observedHeightDuringRead).toBe('0px')
    expect(observedOverflowDuringRead).toBe('hidden')
    expect(parent.style.minHeight).toBe('10px')
    expect(textarea.style.height).toBe('132px')
    expect(textarea.style.overflowY).toBe('hidden')
  })

  it('caps height at maxHeight, switches overflowY to auto, and preserves internal scrollTop', () => {
    const parent = document.createElement('form')
    const textarea = document.createElement('textarea')
    parent.appendChild(textarea)
    document.body.appendChild(parent)

    textarea.value = 'a\nb\nc\nd\ne\nf\ng'
    textarea.style.height = '132px'
    textarea.scrollTop = 48

    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => 176,
    })

    syncTextareaAutoHeight(textarea, { maxHeight: 150 })

    expect(textarea.style.height).toBe('150px')
    expect(textarea.style.overflowY).toBe('auto')
    expect(textarea.scrollTop).toBe(48)
  })

  it('scrolls caret into view when newly entering overflow with caret at the end', () => {
    const parent = document.createElement('form')
    const textarea = document.createElement('textarea')
    parent.appendChild(textarea)
    document.body.appendChild(parent)

    textarea.value = 'long text crossing max height'
    textarea.focus()
    textarea.setSelectionRange(textarea.value.length, textarea.value.length)
    textarea.scrollTop = 0

    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => 168,
    })

    syncTextareaAutoHeight(textarea, { maxHeight: 150 })

    expect(textarea.style.height).toBe('150px')
    expect(textarea.style.overflowY).toBe('auto')
    expect(textarea.scrollTop).toBe(168)
  })

  it('uses deep-overflow fast path without collapsing height or touching parent minHeight', () => {
    const parent = document.createElement('form')
    const textarea = document.createElement('textarea')
    parent.appendChild(textarea)
    document.body.appendChild(parent)

    let rectReads = 0
    parent.getBoundingClientRect = () => {
      rectReads += 1
      return {
        width: 600,
        height: 150,
        top: 0,
        left: 0,
        right: 600,
        bottom: 150,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }
    }

    textarea.value = 'line\n'.repeat(12)
    textarea.style.height = '150px'
    textarea.scrollTop = 90

    const heightsWritten: string[] = []
    const origSetProperty = CSSStyleDeclaration.prototype.setProperty
    const heightDescriptor = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, 'height')
    Object.defineProperty(textarea.style, 'height', {
      configurable: true,
      get: () => '150px',
      set: (v: string) => {
        heightsWritten.push(v)
      },
    })
    Object.defineProperty(textarea, 'scrollHeight', {
      configurable: true,
      get: () => 240,
    })

    syncTextareaAutoHeight(textarea, { maxHeight: 150 })

    expect(rectReads).toBe(0)
    expect(heightsWritten).toEqual([])
    expect(textarea.style.overflowY).toBe('auto')
    expect(textarea.scrollTop).toBe(90)
    void origSetProperty
    void heightDescriptor
  })

  it('resets inline height and hides vertical overflow when value is cleared', () => {
    const textarea = document.createElement('textarea')
    textarea.style.height = '150px'
    textarea.style.overflowY = 'auto'
    textarea.value = ''

    syncTextareaAutoHeight(textarea, { maxHeight: 150 })

    expect(textarea.style.height).toBe('')
    expect(textarea.style.overflowY).toBe('hidden')

    syncTextareaAutoHeight(textarea, { maxHeight: 96, minHeight: 24 })
    expect(textarea.style.height).toBe('24px')
    expect(textarea.style.overflowY).toBe('hidden')
  })
})
