// @vitest-environment jsdom
import { act, createRef } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatModelPicker from './ChatModelPicker'
import { AgentModelSelector } from './CharacterWorkshop'
import { useChatModelManager } from './useChatModelManager'
import { MODELS_CATALOG_CHANGED_EVENT, type Model, type ModelsResponse } from '../api/chat'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const mockListModels = vi.fn<() => Promise<ModelsResponse>>()
const mockGetActiveModel = vi.fn<(scope: string, agentId?: string) => Promise<{ provider_id: string; model: string }>>()

vi.mock('../api/chat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/chat')>()
  return {
    ...actual,
    listModels: () => mockListModels(),
  }
})

vi.mock('../api/providers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/providers')>()
  return {
    ...actual,
    getActiveModel: (scope: string, agentId?: string) => mockGetActiveModel(scope, agentId),
  }
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllMocks()
})

describe('ChatModelPicker & useChatModelManager', () => {
  it('never falls back to hardcoded GLM-5v-Turbo when model metadata is missing', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const modelBtnRef = createRef<HTMLDivElement>()
    const pickerPanelRef = createRef<HTMLDivElement>()

    await act(async () => {
      root.render(
        <ChatModelPicker
          currentModelMeta={null}
          customModels={[]}
          selectedModel=""
          selectedProvider=""
          showModelPicker={false}
          modelBtnRef={modelBtnRef}
          pickerPanelRef={pickerPanelRef}
          getModelProvider={(m) => m?.provider || ''}
          onTogglePicker={vi.fn()}
          onSelectCustomModel={vi.fn()}
          onOpenModelSettings={vi.fn()}
        />,
      )
    })
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    expect(container.textContent).toContain('未选择模型')
    expect(container.textContent).not.toContain('GLM-5v-Turbo')

    await act(async () => {
      root.render(
        <ChatModelPicker
          currentModelMeta={null}
          customModels={[]}
          selectedModel="gemini-3.8-flash-high"
          selectedProvider="google-antigravity"
          showModelPicker={false}
          modelBtnRef={modelBtnRef}
          pickerPanelRef={pickerPanelRef}
          getModelProvider={(m) => m?.provider || ''}
          onTogglePicker={vi.fn()}
          onSelectCustomModel={vi.fn()}
          onOpenModelSettings={vi.fn()}
        />,
      )
    })

    expect(container.textContent).toContain('gemini-3.8-flash-high')
    expect(container.textContent).not.toContain('GLM-5v-Turbo')
  })

  it('refetches effective model when MODELS_CATALOG_CHANGED_EVENT is dispatched', async () => {
    const models: Model[] = [
      { id: 'old-model', name: 'Old Model', provider: 'openai', provider_name: 'OpenAI' },
      { id: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)', provider: 'google-antigravity', provider_name: 'Google Antigravity' },
    ]
    mockListModels.mockResolvedValue({
      models: [],
      custom_models_display: models,
      current_model: 'old-model',
      current_provider: 'openai',
    })
    mockGetActiveModel
      .mockResolvedValueOnce({ provider_id: 'openai', model: 'old-model' })
      .mockResolvedValueOnce({ provider_id: 'google-antigravity', model: 'gemini-4-hydrogen-high' })

    function Harness() {
      const mgr = useChatModelManager({ activeAgentId: 'ruyan', activeSessionId: null, activeSession: null })
      return (
        <div data-testid="state">
          {mgr.selectedProvider}:{mgr.selectedModel}:{mgr.currentModelMeta?.name || 'none'}
        </div>
      )
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)

    await act(async () => {
      root.render(<Harness />)
    })
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    expect(container.textContent).toBe('openai:old-model:Old Model')

    mockListModels.mockResolvedValue({
      models: [],
      custom_models_display: models,
      current_model: 'gemini-4-hydrogen-high',
      current_provider: 'google-antigravity',
    })

    await act(async () => {
      window.dispatchEvent(new CustomEvent(MODELS_CATALOG_CHANGED_EVENT))
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockGetActiveModel).toHaveBeenCalledTimes(2)
    expect(container.textContent).toBe('google-antigravity:gemini-4-hydrogen-high:Gemini 4 Hydrogen (High)')
  })

  it('AgentModelSelector surfaces disabled bound model instead of pretending global default', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const onChange = vi.fn()

    await act(async () => {
      root.render(
        <AgentModelSelector
          providers={[
            {
              id: 'google-antigravity',
              name: 'Google Antigravity',
              base_url: '',
              api_key: '',
              api_key_prefix: '',
              transport: 'openai_chat',
              require_api_key: false,
              freeze_url: true,
              enabled: true,
              is_builtin: true,
              is_pro: true,
              description: '',
              icon: '',
              homepage: '',
              api_key_url: '',
              has_api_key: false,
              extra_headers: {},
              models: [
                {
                  id: 'gemini-4-hydrogen-high',
                  name: 'Gemini 4 Hydrogen (High)',
                  tags: ['vision', 'function_calling'],
                  icon: '',
                  added_by_user: false,
                },
              ],
            },
          ]}
          value={{ provider_id: 'google-antigravity', model: 'gemini-3.8-flash-high' }}
          onChange={onChange}
        />,
      )
    })
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const select = container.querySelector('select') as HTMLSelectElement
    expect(select.value).toBe('google-antigravity::gemini-3.8-flash-high')
    expect(select.selectedOptions[0]?.textContent).toContain('gemini-3.8-flash-high')
    expect(select.selectedOptions[0]?.textContent).toContain('已禁用或移除')
  })

  it('auto-locates and highlights active model on open, and supports multi-term search across provider/model/tags', async () => {
    const models: Model[] = [
      { id: 'deepseek-v4-flash-free', name: 'deepseek-v4-flash-free', provider: 'opencode', provider_name: 'OpenCode', context_length: 128000 },
      { id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', provider: '8yes_cc', provider_name: '8yes.cc', context_length: 1050000, tags: ['function_calling'] },
      { id: 'claude-opus-5-5', name: 'claude-opus-5-5', provider: '8yes', provider_name: '8yes', context_length: 200000, tags: ['vision', 'function_calling'] },
      { id: 'gpt-6.2-astra', name: 'gpt-6.2-astra', provider: '8yes', provider_name: '8yes', context_length: 1050000, tags: ['function_calling'] },
      { id: 'gpt-6.2-sol', name: 'gpt-6.2-sol', provider: '8yes', provider_name: '8yes', context_length: 1050000, tags: ['function_calling'] },
    ]

    const scrollSpy = vi.fn()
    const origScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollSpy

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const modelBtnRef = createRef<HTMLDivElement>()
    const pickerPanelRef = createRef<HTMLDivElement>()

    const renderPicker = (open: boolean) => (
      <ChatModelPicker
        currentModelMeta={models[3]}
        customModels={models}
        selectedModel="gpt-6.2-astra"
        selectedProvider="8yes"
        showModelPicker={open}
        modelBtnRef={modelBtnRef}
        pickerPanelRef={pickerPanelRef}
        getModelProvider={(m) => m?.provider || ''}
        onTogglePicker={vi.fn()}
        onSelectCustomModel={vi.fn()}
        onOpenModelSettings={vi.fn()}
      />
    )

    await act(async () => {
      root.render(renderPicker(true))
    })
    dispose = () => {
      HTMLElement.prototype.scrollIntoView = origScrollIntoView
      act(() => root.unmount())
      container.remove()
    }

    // 打开时自动定位到第 4 项（index 3: 8yes 下的 gpt-6.2-astra）并高亮
    const activeRowWrap = document.body.querySelector('[data-row-idx="3"]') as HTMLElement
    expect(activeRowWrap).not.toBeNull()
    expect(activeRowWrap.querySelector('.lr-model-row.active.highlighted')).not.toBeNull()
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' })

    // 多词搜索："8yes.cc astra" 只命中 8yes.cc 下的 gpt-6.2-astra，且高亮 provider 与模型名
    const searchInput = document.body.querySelector('.lr-model-panel__search input') as HTMLInputElement
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    await act(async () => {
      setNativeValue.call(searchInput, '8yes.cc astra')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const rowsAfterProviderSearch = document.body.querySelectorAll('.lr-model-row')
    expect(rowsAfterProviderSearch).toHaveLength(1)
    expect(rowsAfterProviderSearch[0].textContent).toContain('gpt-6.2-astra')
    const marks = Array.from(document.body.querySelectorAll('.lr-model-row__hl')).map((el) => el.textContent?.toLowerCase())
    expect(marks).toContain('8yes.cc')
    expect(marks).toContain('astra')

    // 能力 + 服务商多词搜索："opencode free"
    await act(async () => {
      setNativeValue.call(searchInput, 'opencode free')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const rowsAfterCapSearch = document.body.querySelectorAll('.lr-model-row')
    expect(rowsAfterCapSearch).toHaveLength(1)
    expect(rowsAfterCapSearch[0].textContent).toContain('deepseek-v4-flash-free')

    // 点击「定位到当前选中模型」清空搜索并重新定位回 index 3
    scrollSpy.mockClear()
    const locateBtn = document.body.querySelector('button[aria-label="定位到当前选中模型"]') as HTMLButtonElement
    expect(locateBtn).not.toBeNull()
    await act(async () => {
      locateBtn.click()
    })
    expect(searchInput.value).toBe('')
    expect(document.body.querySelectorAll('.lr-model-row')).toHaveLength(5)
    expect(document.body.querySelector('[data-row-idx="3"] .lr-model-row.active.highlighted')).not.toBeNull()
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'center' })
  })

  it('self-heals when initial listModels fails: refetches on picker open and backendOnline recovery', async () => {
    const recoveredModels: Model[] = [
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', provider: 'codex', provider_name: 'Codex' },
    ]
    mockListModels
      .mockRejectedValueOnce(new Error('Backend booting'))
      .mockResolvedValueOnce({
        custom_models: [],
        custom_models_display: recoveredModels,
        current_model: 'gpt-6.3-astra',
        current_provider: 'codex',
      })
    mockGetActiveModel.mockResolvedValue({ provider_id: 'codex', model: 'gpt-6.3-astra' })

    function Harness({ online }: { online: boolean }) {
      const mgr = useChatModelManager({
        activeAgentId: 'ruyan',
        activeSessionId: null,
        activeSession: null,
        backendOnline: online,
      })
      return (
        <div>
          <span data-testid="count">{mgr.customModels.length}</span>
          <button type="button" data-testid="open" onClick={() => mgr.setShowModelPicker(true)}>
            open
          </button>
        </div>
      )
    }

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(<Harness online={false} />)
      await Promise.resolve()
      await Promise.resolve()
    })

    // 首次启动拉取失败时目录暂时为空
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe('0')

    // 点开选择器时自动按需补拉，无需刷新页面即可恢复完整模型列表
    await act(async () => {
      ;(container.querySelector('[data-testid="open"]') as HTMLButtonElement).click()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mockListModels).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-testid="count"]')?.textContent).toBe('1')
  })
})
