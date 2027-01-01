// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Model } from '../api/chat'
import ChatInputBottomToolbar from './ChatInputBottomToolbar'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const SAMPLE_MODEL: Model = {
  id: 'gemini-helium',
  name: 'Gemini Helium',
  provider: 'antigravity',
  provider_name: 'Antigravity',
  tags: ['vision', 'function_calling', 'reasoning'],
  context_length: 200000,
  reasoning_efforts: ['low', 'medium', 'high', 'xhigh'],
  default_reasoning_effort: 'high',
}

let dispose: (() => void) | undefined
let originalResizeObserver: typeof ResizeObserver | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  if (originalResizeObserver !== undefined) {
    vi.stubGlobal('ResizeObserver', originalResizeObserver)
    originalResizeObserver = undefined
  }
  vi.restoreAllMocks()
})

function makeRect(left: number, width: number, height = 28): DOMRect {
  return {
    x: left,
    y: 0,
    left,
    top: 0,
    width,
    height,
    right: left + width,
    bottom: height,
    toJSON: () => ({}),
  } as DOMRect
}

/**
 * 模拟单聊底栏在各 data-compact 阶梯下的真实几何尺寸：
 * - tier 0: 全展开（+ 28 + 模型胶囊 255 [含 ·Antigravity 80] + gap + 右侧 168 [含 自动执行 98]）≈ 500px
 * - tier 1: 隐藏渠道后缀（-80px），模型胶囊 175px，整体 ≈ 420px
 * - tier 2: 收拢右侧执行权限文字（-66px），右侧降至 102px，整体 ≈ 350px
 * - tier 3: 隐藏思考强度后缀（-40px），模型胶囊 135px，整体 ≈ 310px
 * - tier 4: 超窄兜底，模型名省略号截断，永不换行
 */
function installToolbarGeometryMock(
  toolbarEl: HTMLDivElement,
  leftEl: HTMLDivElement,
  rightEl: HTMLDivElement,
  getWidth: () => number,
) {
  const getLevel = () => Number(toolbarEl.dataset.compact || '0')

  const getMetrics = () => {
    const level = getLevel()
    const totalWidth = getWidth()
    const padLeft = level >= 2 ? 8 : 10
    const padRight = level >= 2 ? 6 : 8
    const toolbarGap = level >= 2 ? 3 : 4
    const leftGap = level >= 4 ? 2 : 4

    const permLabel = rightEl.querySelector('.perm-selector-label')?.textContent || ''
    const isLongPerm = permLabel.length >= 5
    const rightWidth = level >= 2 ? 102 : 168 + (isLongPerm ? 14 : 0)
    const leftWidth = Math.max(0, totalWidth - padLeft - padRight - toolbarGap - rightWidth)

    const naturalModelWidth = level >= 3 ? 135 : level >= 1 ? 175 : 255
    const availableForModel = Math.max(40, leftWidth - 28 - leftGap)
    const renderedModelWidth = Math.min(naturalModelWidth, availableForModel)
    const modelOverflow = naturalModelWidth > availableForModel
    return {
      level,
      totalWidth,
      padLeft,
      toolbarGap,
      leftGap,
      rightWidth,
      leftWidth,
      renderedModelWidth,
      naturalModelWidth,
      modelOverflow,
    }
  }

  vi.spyOn(toolbarEl, 'getBoundingClientRect').mockImplementation(() => makeRect(0, getWidth(), 40))
  vi.spyOn(leftEl, 'getBoundingClientRect').mockImplementation(() => {
    const m = getMetrics()
    return makeRect(m.padLeft, m.leftWidth, 28)
  })
  vi.spyOn(rightEl, 'getBoundingClientRect').mockImplementation(() => {
    const m = getMetrics()
    return makeRect(m.padLeft + m.leftWidth + m.toolbarGap, m.rightWidth, 32)
  })

  Array.from(leftEl.children).forEach((node) => {
    const el = node as HTMLElement
    vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
      const m = getMetrics()
      if (el.classList.contains('input-top-toolbar')) {
        return makeRect(m.padLeft, 28, 28)
      }
      if (el.classList.contains('model-selector-anchor')) {
        return makeRect(m.padLeft + 28 + m.leftGap, m.renderedModelWidth, 28)
      }
      return makeRect(m.padLeft, 0, 28)
    })
  })

  const modelName = leftEl.querySelector('.model-current-name') as HTMLElement | null
  if (modelName) {
    Object.defineProperty(modelName, 'clientWidth', {
      configurable: true,
      get: () => {
        const m = getMetrics()
        return m.modelOverflow ? Math.max(24, 96 - (m.naturalModelWidth - m.renderedModelWidth)) : 96
      },
    })
    Object.defineProperty(modelName, 'scrollWidth', {
      configurable: true,
      get: () => 96,
    })
  }
}

describe('ChatInputBottomToolbar adaptive single-row compaction', () => {
  it('progressively compacts secondary labels instead of wrapping into two lines and recovers when widened', async () => {
    let resizeCallback: ResizeObserverCallback | null = null
    originalResizeObserver = globalThis.ResizeObserver
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)

    let currentWidth = 540
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const modelBtnRef = createRef<HTMLDivElement>()
    const pickerPanelRef = createRef<HTMLDivElement>()

    const renderToolbar = (overrides?: Partial<Parameters<typeof ChatInputBottomToolbar>[0]>) => (
      <ChatInputBottomToolbar
        sessionId="sess-1"
        leftActions={(
          <div className="input-top-toolbar">
            <button type="button" className="input-tool-btn">+</button>
          </div>
        )}
        currentAgent={null}
        selectedInputMode="auto"
        currentModelMeta={SAMPLE_MODEL}
        customModels={[SAMPLE_MODEL]}
        selectedModel={SAMPLE_MODEL.id}
        selectedProvider={SAMPLE_MODEL.provider || ''}
        showModelPicker={false}
        modelBtnRef={modelBtnRef}
        pickerPanelRef={pickerPanelRef}
        getModelProvider={(m) => m?.provider || ''}
        isLoading={false}
        canSubmit
        onToggleModelPicker={vi.fn()}
        onSelectCustomModel={vi.fn()}
        onOpenModelSettings={vi.fn()}
        reasoningEffort="xhigh"
        contextWindow={null}
        onSelectInputMode={vi.fn()}
        onStop={vi.fn()}
        onSubmit={vi.fn()}
        {...overrides}
      />
    )

    await act(async () => {
      root.render(renderToolbar())
    })
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const toolbarEl = container.querySelector('.input-bottom-toolbar') as HTMLDivElement
    const leftEl = container.querySelector('.input-bottom-toolbar-left') as HTMLDivElement
    const rightEl = container.querySelector('.input-right-actions') as HTMLDivElement
    installToolbarGeometryMock(toolbarEl, leftEl, rightEl, () => currentWidth)

    const triggerResize = async (nextWidth: number) => {
      currentWidth = nextWidth
      await act(async () => {
        resizeCallback?.([] as unknown as ResizeObserverEntry[], {} as ResizeObserver)
      })
    }

    // 540px（宽屏无画布分屏）：完整展示（tier 0）
    await triggerResize(540)
    expect(toolbarEl.dataset.compact).toBe('0')

    // 450px（右侧打开共创画布后的典型窄聊栏）：自动收起渠道后缀（tier 1），保留模型名 + 思考强度 + 自动执行文字
    await triggerResize(450)
    expect(toolbarEl.dataset.compact).toBe('1')

    // 370px（画布继续拉宽）：右侧执行权限收拢为盾牌图标（tier 2）
    await triggerResize(370)
    expect(toolbarEl.dataset.compact).toBe('2')

    // 315px（更窄分屏）：隐藏思考强度后缀（tier 3）
    await triggerResize(315)
    expect(toolbarEl.dataset.compact).toBe('3')

    // 250px（超窄兜底）：进入 tier 4 由模型名省略号截断，绝不换行
    await triggerResize(250)
    expect(toolbarEl.dataset.compact).toBe('4')

    // 关掉画布恢复宽屏：平滑回到 tier 0
    await triggerResize(540)
    expect(toolbarEl.dataset.compact).toBe('0')

    // 打开权限浮层（position: absolute）不会误判为底栏溢出
    const permBtn = container.querySelector('.perm-selector') as HTMLButtonElement
    await act(async () => {
      permBtn.click()
    })
    const permPanel = container.querySelector('.mode-picker-panel') as HTMLDivElement
    expect(permPanel).toBeTruthy()
    vi.spyOn(permPanel, 'getBoundingClientRect').mockReturnValue(makeRect(0, 800, 220))
    await triggerResize(535)
    expect(toolbarEl.dataset.compact).toBe('0')
  })
})
