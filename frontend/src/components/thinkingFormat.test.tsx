import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderChatMarkdown } from './chatMarkdown'
import { RuntimeThinkingBlock } from './runtimeBlocks'
import {
  extractThinkingPreviewLine,
  formatThinkingPlainText,
  normalizeThinkingContent,
  prepareThinkingMarkdown,
} from './thinkingFormat'

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

describe('thinkingFormat', () => {
  it('splits jammed ChatGPT/Codex bold reasoning summary headings into individual lines', () => {
    const jammed =
      '**我在梳理文章修改思路****我在设计卡片版式****Refining the cover layout****Checking Noto font axes**'
    expect(normalizeThinkingContent(jammed)).toBe(
      [
        '**我在梳理文章修改思路**',
        '**我在设计卡片版式**',
        '**Refining the cover layout**',
        '**Checking Noto font axes**',
      ].join('\n'),
    )
  })

  it('splits mid-stream jammed heading and closes unclosed bold heading during streaming', () => {
    const midStream = '**Selecting poster count****Preparing poster layout****我构思封面'
    expect(prepareThinkingMarkdown(midStream, { streaming: true })).toBe(
      '**Selecting poster count**\n**Preparing poster layout**\n**我构思封面**',
    )

    expect(prepareThinkingMarkdown('**Selecting poster count*\n', { streaming: true })).toBe(
      '**Selecting poster count*\n',
    )
    expect(prepareThinkingMarkdown('**Selecting poster count*', { streaming: true })).toBe(
      '**Selecting poster count**',
    )
    expect(prepareThinkingMarkdown('**Selecting poster ', { streaming: true })).toBe(
      '**Selecting poster**',
    )
    expect(prepareThinkingMarkdown('**Step 1**\n**', { streaming: true })).toBe('**Step 1**')
    expect(prepareThinkingMarkdown('**', { streaming: true })).toBe('')
  })

  it('separates sentence-end directly followed by a standalone bold heading without harming inline bold or masks', () => {
    expect(normalizeThinkingContent('检查完成。**核对正文和配图**\n\n接下来继续。')).toBe(
      '检查完成。\n\n**核对正文和配图**\n\n接下来继续。',
    )
    // 掩码、横线、常规行内加粗、行内代码、代码块必须原样保留
    expect(normalizeThinkingContent('手机号 138****5678 与 sk-****abcd')).toBe(
      '手机号 138****5678 与 sk-****abcd',
    )
    expect(normalizeThinkingContent('这是**重点**，密钥 sk-****abcd')).toBe(
      '这是**重点**，密钥 sk-****abcd',
    )
    expect(normalizeThinkingContent('****')).toBe('****')
    expect(normalizeThinkingContent('先看**字体**再看**排版**配置。')).toBe(
      '先看**字体**再看**排版**配置。',
    )
    expect(normalizeThinkingContent('示例 `**A****B**` 不拆')).toBe('示例 `**A****B**` 不拆')
    const fenced = '```md\n**A****B**\n```'
    expect(normalizeThinkingContent(fenced)).toBe(fenced)
    expect(prepareThinkingMarkdown('```md\n**Unclosed', { streaming: true })).toBe('```md\n**Unclosed')
  })

  it('formats plain-text collab view and preview without raw asterisks', () => {
    const raw = '**Selecting poster count****Preparing poster layout**'
    expect(formatThinkingPlainText(raw)).toBe('Selecting poster count\nPreparing poster layout')
    expect(extractThinkingPreviewLine(raw)).toBe('Selecting poster count')
  })
})

describe('RuntimeThinkingBlock line-by-line rendering', () => {
  let cleanup: (() => void) | null = null

  afterEach(() => {
    cleanup?.()
    cleanup = null
  })

  it('renders ChatGPT reasoning summaries line by line as clean Markdown during streaming and after completion', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    cleanup = () => {
      act(() => root.unmount())
      container.remove()
    }

    // 1) 流式阶段：即使尚未闭合末尾 **，也不出现裸露 ** / ****，且逐行排布
    act(() => {
      root.render(
        <RuntimeThinkingBlock
          blockKey="live-1"
          content="**Selecting poster count****Preparing poster layout****我细化封面"
          variant="chat"
          expanded={true}
          streaming={true}
          renderMarkdown={(text) => renderChatMarkdown(text)}
        />,
      )
    })

    const bodyLive = container.querySelector('.chain-thinking .chain-segment-body')
    expect(bodyLive).not.toBeNull()
    expect(bodyLive?.textContent).not.toContain('**')
    expect(Array.from(bodyLive!.querySelectorAll('strong')).map((n) => n.textContent)).toEqual([
      'Selecting poster count',
      'Preparing poster layout',
      '我细化封面',
    ])
    expect(bodyLive!.querySelectorAll('br')).toHaveLength(2)

    // 2) 历史已落盘粘连消息：非流式下同样自动拆成逐行展示
    act(() => {
      root.render(
        <RuntimeThinkingBlock
          blockKey="done-1"
          content="**我在梳理文章修改思路****我在设计卡片版式****Refining the cover layout**"
          variant="chat"
          expanded={true}
          streaming={false}
          renderMarkdown={(text) => renderChatMarkdown(text)}
        />,
      )
    })

    const bodyDone = container.querySelector('.chain-thinking .chain-segment-body')
    expect(Array.from(bodyDone!.querySelectorAll('strong')).map((n) => n.textContent)).toEqual([
      '我在梳理文章修改思路',
      '我在设计卡片版式',
      'Refining the cover layout',
    ])
    expect(bodyDone!.querySelectorAll('br')).toHaveLength(2)
  })
})
