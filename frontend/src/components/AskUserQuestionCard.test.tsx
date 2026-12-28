// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AskUserQuestionCard, {
  type AskExecutionState,
  type AskUserAnswer,
  type AskUserQuestionPayload,
} from './AskUserQuestionCard'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement | null = null
let root: Root | null = null

function mountCard(props: {
  payload: AskUserQuestionPayload
  toolUseId?: string
  executionState?: AskExecutionState
  executionError?: string | null
  onSubmit?: (askId: string, toolUseId: string | undefined, answers: AskUserAnswer[]) => void
}) {
  if (!host) {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  }
  act(() => {
    root!.render(<AskUserQuestionCard {...props} />)
  })
  return host
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
  }
  host?.remove()
  host = null
  root = null
})

const singlePayload: AskUserQuestionPayload = {
  status: 'awaiting_user_choice',
  ask_id: 'ask-single-1',
  questions: [
    {
      header: '此刻心意',
      question: '这会儿想让我陪你做点什么？',
      multiSelect: false,
      options: [
        { label: '随便聊聊', description: '不着急，说点闲话也很好' },
        { label: '接着干活', description: '项目里还有事没弄完，继续推进' },
      ],
    },
  ],
}

const multiQuestionPayload: AskUserQuestionPayload = {
  status: 'awaiting_user_choice',
  ask_id: 'ask-multi-q-1',
  questions: [
    {
      header: '风格',
      question: '你偏向哪种视觉气质？',
      multiSelect: false,
      options: [
        { label: '极简克制', description: '单色高质感' },
        { label: '温润留白', description: '柔和暖灰调' },
      ],
    },
    {
      header: '关注点',
      question: '最想优先优化哪些细节？',
      multiSelect: true,
      options: [
        { label: '信息密度', description: '减少嵌套和冗余标签' },
        { label: '交互手感', description: '键盘与内联输入体验' },
      ],
    },
  ],
}

describe('AskUserQuestionCard', () => {
  it('supports single-select option choice and submits exact answer', () => {
    const onSubmit = vi.fn()
    const el = mountCard({ payload: singlePayload, toolUseId: 'tu-1', onSubmit })

    const submitBtn = el.querySelector('.ask-user-submit-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    const options = el.querySelectorAll('.ask-user-option-btn')
    expect(options.length).toBe(2)

    act(() => {
      ;(options[0] as HTMLButtonElement).click()
    })
    expect(options[0].getAttribute('aria-checked')).toBe('true')
    expect(submitBtn.disabled).toBe(false)

    act(() => {
      submitBtn.click()
    })
    expect(onSubmit).toHaveBeenCalledWith('ask-single-1', 'tu-1', [
      { question: '这会儿想让我陪你做点什么？', answer: '随便聊聊' },
    ])
  })

  it('activates inline other input seamlessly and respects IME Enter', () => {
    const onSubmit = vi.fn()
    const el = mountCard({ payload: singlePayload, toolUseId: 'tu-2', onSubmit })

    const input = el.querySelector('.ask-user-other-input') as HTMLInputElement
    const submitBtn = el.querySelector('.ask-user-submit-btn') as HTMLButtonElement

    act(() => {
      setInputValue(input, '  去喝杯咖啡  ')
    })
    expect(submitBtn.disabled).toBe(false)

    // 中文输入法组合态按 Enter 不得误提交
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
    })
    expect(onSubmit).not.toHaveBeenCalled()

    // 非组合态按 Enter 直接提交
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false, bubbles: true }))
    })
    expect(onSubmit).toHaveBeenCalledWith('ask-single-1', 'tu-2', [
      { question: '这会儿想让我陪你做点什么？', answer: '去喝杯咖啡' },
    ])
  })

  it('steps smoothly through multi-question cards with multi-select support', () => {
    const onSubmit = vi.fn()
    const el = mountCard({ payload: multiQuestionPayload, toolUseId: 'tu-3', onSubmit })

    expect(el.querySelector('.ask-user-step-counter')?.textContent).toBe('1 / 2')

    // 选第 1 题
    const q1Opt = el.querySelectorAll('.ask-user-option-btn')[0] as HTMLButtonElement
    act(() => {
      q1Opt.click()
    })

    // 点击「下一题」
    const nextBtn = el.querySelector('.ask-user-next-btn') as HTMLButtonElement
    expect(nextBtn).not.toBeNull()
    act(() => {
      nextBtn.click()
    })
    expect(el.querySelector('.ask-user-step-counter')?.textContent).toBe('2 / 2')

    // 第 2 题多选两个选项
    const q2Opts = el.querySelectorAll('.ask-user-option-btn')
    act(() => {
      ;(q2Opts[0] as HTMLButtonElement).click()
      ;(q2Opts[1] as HTMLButtonElement).click()
    })

    const submitBtn = el.querySelector('.ask-user-submit-btn') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(false)
    act(() => {
      submitBtn.click()
    })

    expect(onSubmit).toHaveBeenCalledWith('ask-multi-q-1', 'tu-3', [
      { question: '你偏向哪种视觉气质？', answer: '极简克制' },
      { question: '最想优先优化哪些细节？', answer: '信息密度, 交互手感' },
    ])
  })

  it('transitions cleanly from draft to submitted summary and expands original options on demand', () => {
    const el = mountCard({ payload: singlePayload, executionState: 'draft' })
    act(() => {
      ;(el.querySelectorAll('.ask-user-option-btn')[1] as HTMLButtonElement).click()
    })

    // 模拟提交中 -> 已回答状态切换（同时验证无 Hooks 顺序异常）
    mountCard({ payload: singlePayload, executionState: 'submitting' })
    mountCard({ payload: singlePayload, executionState: 'submitted' })

    expect(el.querySelector('.ask-user-card.is-submitted')).not.toBeNull()
    expect(el.querySelector('.ask-user-summary-a')?.textContent).toBe('接着干活')
    expect(el.querySelector('.ask-user-submitted-details')).toBeNull()

    // 展开回看原选项
    const toggleBtn = el.querySelector('.ask-user-toggle-details-btn') as HTMLButtonElement
    act(() => {
      toggleBtn.click()
    })
    expect(el.querySelector('.ask-user-submitted-details')).not.toBeNull()
    expect(el.querySelectorAll('.ask-user-option.is-selected').length).toBe(1)
  })

  it('restores custom "other" answer accurately from persisted resolvedAnswers', () => {
    const resolvedPayload: AskUserQuestionPayload = {
      ...singlePayload,
      status: 'answered_user_choice',
      resolvedAnswers: [
        { question: '这会儿想让我陪你做点什么？', answer: '帮我写个小工具' },
      ],
    }

    const el = mountCard({ payload: resolvedPayload, executionState: 'submitted' })
    expect(el.querySelector('.ask-user-summary-a')?.textContent).toBe('帮我写个小工具')

    act(() => {
      ;(el.querySelector('.ask-user-toggle-details-btn') as HTMLButtonElement).click()
    })
    expect(el.textContent).toContain('帮我写个小工具')
    expect(el.textContent).toContain('自定义回答')
  })

  it('keeps preview pane visible stably whenever any option provides preview', () => {
    const previewPayload: AskUserQuestionPayload = {
      status: 'awaiting_user_choice',
      ask_id: 'ask-preview-1',
      questions: [
        {
          header: '布局',
          question: '选择哪种侧栏布局？',
          multiSelect: false,
          options: [
            { label: '左树右文', description: '经典双栏', preview: '```txt\n[Tree] | [Doc]\n```' },
            { label: '纯单栏', description: '极简专注' },
          ],
        },
      ],
    }

    const el = mountCard({ payload: previewPayload })
    expect(el.querySelector('.ask-user-preview-pane')).not.toBeNull()
    expect(el.querySelector('.ask-user-preview-head')?.textContent).toBe('左树右文')
  })

  it('renders closed archival card for superseded, interrupted, and timed-out asks', () => {
    const supersededPayload: AskUserQuestionPayload = {
      ...singlePayload,
      status: 'ask_user_cancelled',
      reason: 'superseded',
    }
    const el1 = mountCard({ payload: supersededPayload })
    expect(el1.querySelector('.ask-user-card.is-closed.is-cancelled')).not.toBeNull()
    expect(el1.querySelector('.ask-user-submit-btn')).toBeNull()
    expect(el1.textContent).toContain('已改用下方回复')

    // 仍可展开查看原始选项（只读）
    act(() => {
      ;(el1.querySelector('.ask-user-toggle-details-btn') as HTMLButtonElement).click()
    })
    expect(el1.querySelector('.ask-user-submitted-details')).not.toBeNull()

    const interruptedPayload: AskUserQuestionPayload = {
      ...singlePayload,
      status: 'ask_user_cancelled',
      reason: 'interrupted',
    }
    const el2 = mountCard({ payload: interruptedPayload })
    expect(el2.textContent).toContain('已中断')

    const timeoutPayload: AskUserQuestionPayload = {
      ...singlePayload,
      status: 'ask_user_timeout',
    }
    const el3 = mountCard({ payload: timeoutPayload })
    expect(el3.querySelector('.ask-user-card.is-closed.is-timeout')).not.toBeNull()
    expect(el3.textContent).toContain('已超时')
  })
})
