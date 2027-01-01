import { describe, expect, it } from 'vitest'
import type { Message as ChatMessage } from '../../api/chat'
import type { CollabBubble } from '../CollabMessageItem'
import {
  extractCanvasArtifactsFromChatMessages,
  extractCanvasArtifactsFromCollabBubbles,
} from './canvasExtractor'

describe('canvasExtractor', () => {
  it('extracts canvas_artifact, browser_preview, markdown multi-image gallery, and html code blocks from chat messages', () => {
    const messages: ChatMessage[] = [
      {
        id: 1,
        role: 'assistant',
        content: '',
        segments: [
          {
            type: 'tool_result',
            tool_name: 'canvas_present',
            content: JSON.stringify({
              _runtime_block: 'canvas_artifact',
              canvas_id: 'cvs_1',
              artifact_id: 'diary-cards',
              kind: 'gallery',
              title: '日记卡片',
              images: [
                { id: 'img-1', url: '/sessions/s1/canvas-asset?path=card1.png', title: '04 / 09' },
              ],
            }),
          },
          {
            type: 'tool_result',
            tool_name: 'browser_preview',
            content: JSON.stringify({
              _runtime_block: 'browser_preview',
              preview_id: 'prev_1',
              url: 'http://localhost:5173/demo',
              name: 'Local Vite',
              is_localhost: true,
              is_dev_port: true,
            }),
          },
        ],
      },
      {
        id: 2,
        role: 'assistant',
        content: '',
        segments: [
          {
            type: 'text',
            content: [
              '看看这两张预览：',
              '![第4张](/mnt/user-data/outputs/p4.png)',
              '![第5张](/mnt/user-data/outputs/p5.png)',
              '```html',
              '<!doctype html><html><head><title>日记排版</title></head><body><h1>卡片标题内容展示</h1></body></html>',
              '```',
            ].join('\n'),
          },
        ],
      },
    ]

    const { items } = extractCanvasArtifactsFromChatMessages(messages, { sessionId: 's1' })
    expect(items.map((x) => x.kind)).toEqual(['gallery', 'web', 'gallery', 'html'])
    expect(items[0].id).toBe('cvs:diary-cards')
    expect(items[1].id).toBe('web:localhost:5173')
    expect(items[2].version.images).toHaveLength(2)
    expect(items[2].version.images?.[0].src).toContain('/sessions/s1/output-image?path=p4.png')
    expect(items[3].title).toBe('日记排版')
  })

  it('extracts artifacts from CollabBubbles with agent attribution and ignores user/system bubbles', () => {
    const bubbles: CollabBubble[] = [
      {
        id: 'u1',
        agentId: '__user__',
        agentName: '我',
        avatar: '',
        content: '![userimg](https://example.com/u.png)',
        isStreaming: false,
        segments: [],
        chainExpanded: false,
      },
      {
        id: 'b1',
        agentId: 'default',
        agentName: '如烟大帝',
        avatar: '',
        content: '![成品](https://example.com/final.png)',
        isStreaming: false,
        segments: [],
        chainExpanded: false,
      },
    ]

    const { items } = extractCanvasArtifactsFromCollabBubbles(bubbles, { sessionId: 'collab-1' })
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('gallery')
    expect(items[0].version.agentName).toBe('如烟大帝')
    expect(items[0].version.agentId).toBe('default')
  })

  it('extracts local file:/// image links (ACP Antigravity style) into canvas gallery while ignoring non-image links and code spans', () => {
    const messages: ChatMessage[] = [
      {
        id: 10,
        role: 'assistant',
        content: '',
        segments: [
          {
            type: 'text',
            content: [
              '已通过内置生图子智能体生成图片：',
              '- 工作区副本：[campus_golden_hour_portrait.jpg](file:///./campus_golden_hour_portrait.jpg)',
              '- 原始生成文件：[campus_golden_hour_portrait_1798647993262.jpg](file:///~/.liuruyan-dev/acp_profiles/antigravity/acc1/.gemini/antigravity-cli/brain/conv/campus_golden_hour_portrait_1798647993262.jpg)',
              '- 忽略文档链接：[image-gen](file:///./skills/image-gen/SKILL.md)',
              '- 忽略行内代码：`[ignored.png](file:///d:/ignored.png)`',
            ].join('\n'),
          },
        ],
      },
    ]

    const { items } = extractCanvasArtifactsFromChatMessages(messages, { sessionId: 'sess-acp' })
    expect(items).toHaveLength(1)
    expect(items[0].kind).toBe('gallery')
    const imgs = items[0].version.images ?? []
    expect(imgs).toHaveLength(2)
    expect(imgs[0].localPath).toBe('./campus_golden_hour_portrait.jpg')
    expect(imgs[0].src).toContain('/sessions/sess-acp/canvas-asset?path=')
    expect(imgs[1].localPath).toBe(
      '~/.liuruyan-dev/acp_profiles/antigravity/acc1/.gemini/antigravity-cli/brain/conv/campus_golden_hour_portrait_1798647993262.jpg',
    )
    expect(imgs[1].src).toContain('/sessions/sess-acp/canvas-asset?path=')
  })

  it('auto-collects sandbox outputs HTML/SVG/Markdown/image links while keeping workspace file:/// non-image links non-intrusive', () => {
    const messages: ChatMessage[] = [
      {
        id: 20,
        role: 'assistant',
        content: '',
        segments: [
          {
            type: 'text',
            content: [
              '产出文件如下：',
              '- [自主协作对照研究](sandbox:/mnt/user-data/outputs/study.html)',
              '- [系统架构图](/mnt/user-data/outputs/arch.svg)',
              '- [分析报告](sandbox:/mnt/user-data/outputs/report.md)',
              '- [封面预览](sandbox:/mnt/user-data/outputs/cover.png)',
              '- 工作区源码引用（不应自动弹画布标签）：[index.html](file:///. 和 [README.md](file:///.',
            ].join('\n'),
          },
        ],
      },
    ]

    const { items } = extractCanvasArtifactsFromChatMessages(messages, { sessionId: 'sess-out' })
    expect(items.map((x) => `${x.kind}:${x.version.format || ''}:${x.title}`)).toEqual([
      'html:html:自主协作对照研究',
      'html:svg:系统架构图',
      'markdown::分析报告',
      'gallery::封面预览',
    ])
    expect(items[0].version.filePath).toBe('/mnt/user-data/outputs/study.html')
    expect(items[0].version.sourceRoot).toBe('outputs')
    expect(items[0].version.sourceRelPath).toBe('study.html')
    expect(items[1].version.filePath).toBe('/mnt/user-data/outputs/arch.svg')
    expect(items[2].version.filePath).toBe('/mnt/user-data/outputs/report.md')
    expect(items[3].version.images?.[0].src).toContain('/sessions/sess-out/output-image?path=cover.png')
  })
})
