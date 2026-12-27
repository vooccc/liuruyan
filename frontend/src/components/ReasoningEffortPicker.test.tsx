// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendMessage, type Model } from '../api/chat'
import ChatInputBottomToolbar from './ChatInputBottomToolbar'
import ChatModelPicker from './ChatModelPicker'
import {
  getDefaultReasoningEffort,
  getModelContextWindowOptions,
  getModelReasoningEffortOptions,
  loadModelContextWindow,
  loadModelReasoningEffort,
  saveModelContextWindow,
  saveModelReasoningEffort,
} from './reasoningEffort'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const memoryStorage = new Map<string, string>()
const fakeLocalStorage = {
  getItem: (key: string) => (memoryStorage.has(key) ? memoryStorage.get(key)! : null),
  setItem: (key: string, value: string) => {
    memoryStorage.set(key, String(value))
  },
  removeItem: (key: string) => {
    memoryStorage.delete(key)
  },
  clear: () => {
    memoryStorage.clear()
  },
}
Object.defineProperty(window, 'localStorage', {
  value: fakeLocalStorage,
  configurable: true,
})

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  fakeLocalStorage.clear()
  vi.restoreAllMocks()
})

const ASTRA_MODEL: Model = {
  id: 'gpt-6.3-astra',
  name: 'GPT-6.3-Astra',
  provider: 'codex',
  provider_name: 'OpenAI Codex',
  tags: ['vision', 'function_calling', 'reasoning'],
  context_length: 272000,
  reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
}

const QODER_MULTI_WINDOW_MODEL: Model = {
  id: 'minimax-m4',
  name: 'MiniMax-M4',
  provider: 'qoder',
  provider_name: 'Qoder',
  tags: ['function_calling', 'reasoning'],
  context_length: 1000000,
  reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  default_reasoning_effort: 'xhigh',
  context_windows: [200000, 400000, 1000000],
  default_context_window: 200000,
}

const GPT4O_MODEL: Model = {
  id: 'gpt-4o',
  name: 'GPT-4o',
  provider: 'openai',
  provider_name: 'OpenAI',
  tags: ['vision', 'function_calling'],
  context_length: 128000,
}

const WB_GLM54_MODEL: Model = {
  id: 'glm-5.4',
  name: 'GLM-5.4',
  provider: 'workbuddy',
  provider_name: 'Liuruyan (国服)',
  tags: ['vision', 'function_calling', 'reasoning'],
  context_length: 1000000,
  reasoning_efforts: ['low', 'high', 'max'],
  default_reasoning_effort: 'high',
  context_windows: [300000, 600000, 1000000],
  default_context_window: 300000,
}

describe('Cascade ChatModelPicker tuning (thinking effort + conditional context windows)', () => {
  it('resolves model effort and multi-window options with clean validation & persistence', () => {
    const astraOpts = getModelReasoningEffortOptions(ASTRA_MODEL)
    expect(astraOpts.map((o) => o.value)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(getDefaultReasoningEffort(ASTRA_MODEL, astraOpts)).toBe('medium')
    expect(getModelContextWindowOptions(ASTRA_MODEL)).toEqual([])

    expect(getModelReasoningEffortOptions(GPT4O_MODEL)).toEqual([])
    expect(getModelContextWindowOptions(GPT4O_MODEL)).toEqual([])

    const qoderEfforts = getModelReasoningEffortOptions(QODER_MULTI_WINDOW_MODEL)
    expect(getDefaultReasoningEffort(QODER_MULTI_WINDOW_MODEL, qoderEfforts)).toBe('xhigh')
    expect(getModelContextWindowOptions(QODER_MULTI_WINDOW_MODEL)).toEqual([
      { value: 200000, label: '200K', isDefault: true },
      { value: 400000, label: '400K', isDefault: false },
      { value: 1000000, label: '1M', isDefault: false },
    ])

    saveModelReasoningEffort('codex', 'gpt-6.3-astra', 'xhigh')
    expect(loadModelReasoningEffort('codex', 'gpt-6.3-astra', astraOpts)).toBe('xhigh')

    saveModelContextWindow('qoder', 'minimax-m4', 1000000)
    expect(
      loadModelContextWindow('qoder', 'minimax-m4', getModelContextWindowOptions(QODER_MULTI_WINDOW_MODEL)),
    ).toBe(1000000)
    // Saving default window clears explicit override cleanly
    saveModelContextWindow('qoder', 'minimax-m4', null)
    expect(
      loadModelContextWindow('qoder', 'minimax-m4', getModelContextWindowOptions(QODER_MULTI_WINDOW_MODEL)),
    ).toBeNull()
  })

  it('keeps bottom toolbar single-button and renders cascade flyout on configurable rows only', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const modelBtnRef = createRef<HTMLDivElement>()
    const pickerPanelRef = createRef<HTMLDivElement>()
    const onSelectCustomModel = vi.fn()
    const onSelectModelTuning = vi.fn()

    const catalog = [ASTRA_MODEL, QODER_MULTI_WINDOW_MODEL, GPT4O_MODEL]

    await act(async () => {
      root.render(
        <ChatInputBottomToolbar
          currentAgent={null}
          selectedInputMode="auto"
          currentModelMeta={ASTRA_MODEL}
          customModels={catalog}
          selectedModel={ASTRA_MODEL.id}
          selectedProvider={ASTRA_MODEL.provider || ''}
          showModelPicker
          modelBtnRef={modelBtnRef}
          pickerPanelRef={pickerPanelRef}
          getModelProvider={(m) => m?.provider || ''}
          isLoading={false}
          canSubmit
          onToggleModelPicker={() => {}}
          onSelectCustomModel={onSelectCustomModel}
          onOpenModelSettings={() => {}}
          reasoningEffort="xhigh"
          contextWindow={null}
          onSelectModelTuning={onSelectModelTuning}
          onSelectInputMode={() => {}}
          onStop={() => {}}
          onSubmit={() => {}}
        />,
      )
    })

    dispose = () => {
      act(() => {
        root.unmount()
      })
      container.remove()
    }

    // Bottom toolbar has NO standalone reasoning trigger button; shows inline effort label on model pill
    expect(container.querySelector('[data-testid="reasoning-effort-trigger"]')).toBeNull()
    const triggerPill = container.querySelector('.model-selector')
    expect(triggerPill?.textContent).toContain('GPT-6.3-Astra')
    expect(triggerPill?.textContent).toContain('极高')

    // Every row has the fixed rightmost trail slot so context badges stay vertically aligned;
    // active configurable row shares check + arrow in-place, non-configurable row keeps empty spacer
    const rows = Array.from(document.body.querySelectorAll('.lr-model-row'))
    expect(rows).toHaveLength(3)
    expect(rows.every((r) => r.querySelector('.lr-model-row__trail-slot') !== null)).toBe(true)
    expect(rows[0].querySelector('.lr-model-row__effort-tag')?.textContent).toBe('极高')
    expect(rows[0].querySelector('.lr-model-row__tuning-btn.is-active-row .lr-model-row__trail-check')).not.toBeNull()
    expect(rows[0].querySelector('.lr-model-row__tuning-btn.is-active-row .lr-model-row__trail-arrow')).not.toBeNull()
    expect(rows[1].querySelector('.lr-model-row__tuning-btn')).not.toBeNull()
    expect(rows[1].querySelector('.lr-model-row__trail-check')).toBeNull()
    expect(rows[2].querySelector('.lr-model-row__tuning-btn')).toBeNull()

    // 1) Open Astra submenu: shows 思考强度 ONLY, hides 上下文窗口, marks medium with inline 默认 (no standalone 默认 row)
    const astraSubmenuBtn = rows[0].querySelector('.lr-model-row__tuning-btn') as HTMLButtonElement
    await act(async () => {
      astraSubmenuBtn.click()
    })
    const mainPanel = document.body.querySelector('.lr-model-panel') as HTMLElement
    let flyout = document.body.querySelector('[data-testid="model-tuning-flyout"]') as HTMLElement
    expect(flyout).not.toBeNull()
    expect(flyout.textContent).toContain('思考强度')
    expect(flyout.textContent).not.toContain('上下文窗口')
    expect(flyout.textContent).not.toContain('随模型')

    // Flush positioning: flyout touches mainPanel border cleanly
    const mainLeft = parseFloat(mainPanel.style.left)
    const mainWidth = parseFloat(mainPanel.style.width)
    const flyoutLeft = parseFloat(flyout.style.left)
    expect(flyoutLeft).toBe(mainLeft + mainWidth - 1)

    const mediumRow = Array.from(flyout.querySelectorAll('button')).find((b) => b.textContent?.includes('medium'))
    expect(mediumRow?.textContent).toContain('默认')

    const highBtn = Array.from(flyout.querySelectorAll('button')).find((b) => b.textContent?.includes('高') && !b.textContent?.includes('极高'))
    expect(highBtn).toBeDefined()
    await act(async () => {
      highBtn!.click()
    })
    expect(onSelectModelTuning).toHaveBeenCalledWith(ASTRA_MODEL, { reasoningEffort: 'high' })

    // 2) Open MiniMax-M4 (Qoder) submenu: 思考强度 appears ABOVE 上下文窗口, and xhigh & 200K show 默认
    const minimaxSubmenuBtn = rows[1].querySelector('.lr-model-row__tuning-btn') as HTMLButtonElement
    await act(async () => {
      minimaxSubmenuBtn.click()
    })
    flyout = document.body.querySelector('[data-testid="model-tuning-flyout"]') as HTMLElement
    expect(flyout).not.toBeNull()
    const sectionLabels = Array.from(flyout.querySelectorAll('.lr-model-flyout__section-label')).map((el) => el.textContent)
    expect(sectionLabels).toEqual(['思考强度', '上下文窗口'])

    const xhighRow = Array.from(flyout.querySelectorAll('button')).find((b) => b.textContent?.includes('xhigh'))
    expect(xhighRow?.textContent).toContain('默认')
    expect(xhighRow?.getAttribute('aria-checked')).toBe('true')

    const ctx200Row = Array.from(flyout.querySelectorAll('button')).find((b) => b.textContent?.includes('200K'))
    expect(ctx200Row?.textContent).toContain('默认')
    expect(ctx200Row?.getAttribute('aria-checked')).toBe('true')

    const ctx1MRow = Array.from(flyout.querySelectorAll('button')).find((b) => b.textContent?.includes('1M'))
    expect(ctx1MRow).toBeDefined()
    await act(async () => {
      ctx1MRow!.click()
    })
    expect(onSelectModelTuning).toHaveBeenCalledWith(QODER_MULTI_WINDOW_MODEL, { contextWindow: 1000000 })
  })

  it('sendMessage forwards reasoning_effort and context_window only when explicitly configured', async () => {
    const encoder = new TextEncoder()
    const capturedBodies: Array<Record<string, any>> = []

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body || '{}')))
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    })

    await sendMessage(
      'hello',
      () => {},
      () => {},
      'sess-1',
      'minimax-m4',
      'qoder',
      'default',
      undefined,
      undefined,
      undefined,
      'auto',
      'high',
      1000000,
    )
    await sendMessage(
      'hello',
      () => {},
      () => {},
      'sess-1',
      'minimax-m4',
      'qoder',
      'default',
      undefined,
      undefined,
      undefined,
      'auto',
      'default',
      null,
    )

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(capturedBodies[0].reasoning_effort).toBe('high')
    expect(capturedBodies[0].context_window).toBe(1000000)
    expect('reasoning_effort' in capturedBodies[1]).toBe(false)
    expect('context_window' in capturedBodies[1]).toBe(false)
  })

  it('uses 250ms hover-intent on model rows, omits native title tooltips, and supports Liuruyan 300K/600K/1M windows', async () => {
    vi.useFakeTimers()
    try {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      const modelBtnRef = createRef<HTMLDivElement>()
      const pickerPanelRef = createRef<HTMLDivElement>()

      await act(async () => {
        root.render(
          <ChatModelPicker
            currentModelMeta={WB_GLM54_MODEL}
            customModels={[WB_GLM54_MODEL]}
            selectedModel={WB_GLM54_MODEL.id}
            selectedProvider={WB_GLM54_MODEL.provider || ''}
            showModelPicker
            modelBtnRef={modelBtnRef}
            pickerPanelRef={pickerPanelRef}
            getModelProvider={(m) => m?.provider || ''}
            onTogglePicker={() => {}}
            onSelectCustomModel={() => {}}
            onOpenModelSettings={() => {}}
            reasoningEffort="default"
            contextWindow={null}
          />,
        )
      })
      dispose = () => {
        act(() => {
          root.unmount()
        })
        container.remove()
      }

      // Default context window (300K) displays on both bottom pill and row
      expect(container.querySelector('.model-selector')?.textContent).toContain('300K')

      const row = document.body.querySelector('.lr-model-row') as HTMLElement
      expect(row.getAttribute('title')).toBeNull()
      row.querySelectorAll('[title]').forEach((el) => {
        throw new Error(`Unexpected native title attribute found on ${el.className}`)
      })

      // Quick mouse pass (< 250ms) does NOT flash open the flyout
      await act(async () => {
        row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
        vi.advanceTimersByTime(150)
      })
      expect(document.body.querySelector('[data-testid="model-tuning-flyout"]')).toBeNull()

      // Pausing past 250ms opens the flyout with Liuruyan 300K / 600K / 1M options and no item titles
      await act(async () => {
        vi.advanceTimersByTime(120)
      })
      const flyout = document.body.querySelector('[data-testid="model-tuning-flyout"]') as HTMLElement
      expect(flyout).not.toBeNull()
      expect(flyout.querySelectorAll('[title]')).toHaveLength(0)

      const sections = Array.from(flyout.querySelectorAll('.lr-model-flyout__section-label')).map((el) => el.textContent)
      expect(sections).toEqual(['思考强度', '上下文窗口'])
      expect(flyout.textContent).toContain('300K')
      expect(flyout.textContent).toContain('600K')
      expect(flyout.textContent).toContain('1M')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps dual-section flyout open for adjusting effort & context in one pass, while single-section closes immediately', async () => {
    const CODEX_DUAL_ASTRA: Model = {
      ...ASTRA_MODEL,
      context_length: 872000,
      context_windows: [272000, 872000],
      default_context_window: 272000,
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const modelBtnRef = createRef<HTMLDivElement>()
    const pickerPanelRef = createRef<HTMLDivElement>()
    const onTogglePicker = vi.fn()

    await act(async () => {
      root.render(
        <ChatModelPicker
          currentModelMeta={CODEX_DUAL_ASTRA}
          customModels={[CODEX_DUAL_ASTRA]}
          selectedModel={CODEX_DUAL_ASTRA.id}
          selectedProvider={CODEX_DUAL_ASTRA.provider || ''}
          showModelPicker
          modelBtnRef={modelBtnRef}
          pickerPanelRef={pickerPanelRef}
          getModelProvider={(m) => m?.provider || ''}
          onTogglePicker={onTogglePicker}
          onSelectCustomModel={() => {}}
          onOpenModelSettings={() => {}}
        />,
      )
    })
    dispose = () => {
      act(() => {
        root.unmount()
      })
      container.remove()
    }

    const rows = Array.from(document.body.querySelectorAll('.lr-model-row'))
    const dualBtn = rows[0].querySelector('.lr-model-row__tuning-btn') as HTMLButtonElement
    await act(async () => {
      dualBtn.click()
    })

    const flyout = document.body.querySelector('[data-testid="model-tuning-flyout"]') as HTMLElement
    expect(flyout).not.toBeNull()
    const doneBtn = flyout.querySelector('.lr-model-flyout__done-btn') as HTMLButtonElement
    expect(doneBtn).not.toBeNull()

    // Click reasoning effort -> applies & saves, does NOT close picker
    const highBtn = Array.from(flyout.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('高') && !b.textContent?.includes('极高'),
    ) as HTMLButtonElement
    await act(async () => {
      highBtn.click()
    })
    expect(onTogglePicker).not.toHaveBeenCalled()
    expect(loadModelReasoningEffort('codex', 'gpt-6.3-astra', getModelReasoningEffortOptions(CODEX_DUAL_ASTRA))).toBe('high')

    // Click context window right after in the same open flyout -> applies & saves, still open
    const ctx872Btn = Array.from(flyout.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('872K'),
    ) as HTMLButtonElement
    await act(async () => {
      ctx872Btn.click()
    })
    expect(onTogglePicker).not.toHaveBeenCalled()
    expect(loadModelContextWindow('codex', 'gpt-6.3-astra', getModelContextWindowOptions(CODEX_DUAL_ASTRA))).toBe(872000)

    // Clicking 完成 closes the picker
    await act(async () => {
      doneBtn.click()
    })
    expect(onTogglePicker).toHaveBeenCalledTimes(1)

    // Single-section model (no context_windows) still closes immediately on 1 click
    onTogglePicker.mockClear()
    await act(async () => {
      root.render(
        <ChatModelPicker
          currentModelMeta={ASTRA_MODEL}
          customModels={[ASTRA_MODEL]}
          selectedModel={ASTRA_MODEL.id}
          selectedProvider={ASTRA_MODEL.provider || ''}
          showModelPicker
          modelBtnRef={modelBtnRef}
          pickerPanelRef={pickerPanelRef}
          getModelProvider={(m) => m?.provider || ''}
          onTogglePicker={onTogglePicker}
          onSelectCustomModel={() => {}}
          onOpenModelSettings={() => {}}
        />,
      )
    })
    const singleRowBtn = document.body.querySelector('.lr-model-row__tuning-btn') as HTMLButtonElement
    await act(async () => {
      singleRowBtn.click()
    })
    const singleFlyout = document.body.querySelector('[data-testid="model-tuning-flyout"]') as HTMLElement
    expect(singleFlyout.querySelector('.lr-model-flyout__done-btn')).toBeNull()
    const xhighBtn = Array.from(singleFlyout.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('极高'),
    ) as HTMLButtonElement
    await act(async () => {
      xhighBtn.click()
    })
    expect(onTogglePicker).toHaveBeenCalledTimes(1)
  })
})
