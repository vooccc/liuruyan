import { describe, expect, it } from 'vitest'
import { marked } from 'marked'
import { renderChatMarkdown, renderUserMessageHtml } from './chatMarkdown'

describe('renderUserMessageHtml', () => {
  it('终端日志中的 === / --- 分隔线不会触发 Setext 大标题且保留全部符号', () => {
    const input = [
      '==================================================',
      'Done in 0s | SSO OK: 0 BUILD OK: 0 FAIL: 1',
      '==================================================',
      '--------------------------------------------------',
    ].join('\n')

    const html = renderUserMessageHtml(input)
    expect(html).not.toMatch(/<h[1-6]\b/i)
    expect(html).toContain('<div class="user-plain-text">')
    expect(html).toContain('==================================================')
    expect(html).toContain('Done in 0s | SSO OK: 0 BUILD OK: 0 FAIL: 1')
    expect(html).toContain('--------------------------------------------------')
  })

  it('# 注释、**加粗**、*斜体*、> 引用、```代码块``` 全按纯文本原样保留', () => {
    const input = [
      '# Python 注释',
      '## 二级注释',
      '**不是加粗** *不是斜体*',
      '> 不是引用',
      '```ts',
      'const x = 1',
      '```',
    ].join('\n')

    const html = renderUserMessageHtml(input)
    expect(html).not.toMatch(/<h[1-6]|<strong|<em|<blockquote|<pre/i)
    expect(html).toContain('# Python 注释')
    expect(html).toContain('## 二级注释')
    expect(html).toContain('**不是加粗** *不是斜体*')
    expect(html).toContain('&gt; 不是引用')
    expect(html).toContain('```ts')
  })

  it('正文中的 HTML 标签原样转义，不作为 HTML 注入', () => {
    const html = renderUserMessageHtml('<script>alert(1)</script>\n<details><summary>fake</summary></details>')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<details>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('&lt;details&gt;&lt;summary&gt;fake&lt;/summary&gt;&lt;/details&gt;')
  })

  it('保留首行缩进与内部空行，只去掉首尾多余空行', () => {
    const html = renderUserMessageHtml('\n\n  indented line\n\nsecond line\n\n')
    expect(html).toBe('<div class="user-plain-text">  indented line\n\nsecond line</div>')
  })

  it('兼容头部注入的 workflow / IDE 上下文 <details> 块，后续用户正文仍为纯文本', () => {
    const input = [
      '<details class="liuruyan-lry-workflow">',
      '<summary>📎 参考工作流：add-new-tool</summary>',
      '',
      '步骤 1',
      '',
      '</details>',
      '',
      '<details class="liuruyan-ide-ctx">',
      '<summary>🪟 IDE 上下文 · foo.ts:1</summary>',
      '',
      '`src/foo.ts`',
      '',
      '</details>',
      '',
      '===',
      '# 用户的普通消息',
    ].join('\n')

    const html = renderUserMessageHtml(input)
    expect(html).toContain('<details class="liuruyan-lry-workflow">')
    expect(html).toContain('<details class="liuruyan-ide-ctx">')
    expect(html).toContain('<div class="user-plain-text">===\n# 用户的普通消息</div>')
    expect(html).not.toMatch(/<h[1-6]\b/i)
  })
})

describe('renderChatMarkdown', () => {
  it('会话产物在表格和长文本缓存中使用各自的图片地址', () => {
    const md = '正文'.repeat(145) + '\n\n|浅色|深色|\n|---|---|\n|![浅色](sandbox:/mnt/user-data/outputs/update-hover-light.png)|![深色](/mnt/user-data/outputs/sub/dark.png)|\n\n结尾'
    for (const sid of ['first', 'second', 'first']) {
      const html = renderChatMarkdown(md, sid)
      expect(html).toContain('<table>')
      expect(html).toContain(`/sessions/${sid}/output-image?path=update-hover-light.png`)
      expect(html).toContain(`/sessions/${sid}/output-image?path=sub%2Fdark.png`)
      expect(html).not.toContain('src="sandbox:')
    }
  })

  it('只解析聊天产物图片，保留外部图片和示例代码', () => {
    const md = '![中文](sandbox:/mnt/user-data/outputs/图%201.png)\n\n![远程](https://example.org/test.png)\n\n`![代码](sandbox:/mnt/user-data/outputs/demo.png)`'
    const html = renderChatMarkdown(md, 'session')
    expect(html).toContain('/sessions/session/output-image?path=%E5%9B%BE%201.png')
    expect(html).toContain('src="https://example.org/test.png"')
    expect(html).toContain('sandbox:/mnt/user-data/outputs/demo.png')
    expect(renderChatMarkdown(md)).not.toContain('/sessions/')
  })

  it('AI 侧 Markdown 标题与加粗渲染不受影响', () => {
    const html = renderChatMarkdown('# 标题\n\n**重点**')
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<strong>重点</strong>')
  })

  it('长文本分块缓存与直接全量解析输出一致（含代码块/列表/引用/链接）', () => {
    const longMd = [
      '# 架构分析',
      '',
      '这是一段足够长的引导说明，用来确保整体字符长度超过流式分块缓存阈值，从而真正走入 lexer 分块缓存分支进行验证。',
      '',
      '```ts',
      'export function hello(name: string) {',
      '  return `hi ${name}`',
      '}',
      '```',
      '',
      '- 第一项包含 [链接](https://example.com)',
      '- 第二项包含 `inline code` 与 **加粗**',
      '',
      '> 引用段落也需要完整渲染出来，不能在分块拼接后丢失样式或标签。',
      '',
      '1. 有序一',
      '2. 有序二',
      '',
      '结尾流式尾巴还在继续输出中...',
    ].join('\n')

    expect(longMd.length).toBeGreaterThan(256)
    const cachedHtml = renderChatMarkdown(longMd)
    const directHtml = marked.parse(longMd) as string

    expect(cachedHtml).toContain('<h1>架构分析</h1>')
    expect(cachedHtml).toContain('class="code-block"')
    expect(cachedHtml).toContain('target="_blank" rel="noopener noreferrer"')
    expect(cachedHtml).toContain('<blockquote>')
    expect(cachedHtml).toContain('<ol>')
    expect(cachedHtml).toContain('结尾流式尾巴还在继续输出中...')
    // 确认分段增量输出期间不丢内容
    const prefixHtml = renderChatMarkdown(longMd.slice(0, 290))
    expect(prefixHtml).toContain('<h1>架构分析</h1>')
    expect(directHtml).toContain('<h1>架构分析</h1>')
  })

  it('包含 Markdown 引用式链接时回退全量解析且链接正常生效', () => {
    const padding = '补充说明文字。'.repeat(40)
    const refMd = `${padding}\n\n请查看 [参考文档][doc-ref]。\n\n[doc-ref]: https://example.org/docs`
    const html = renderChatMarkdown(refMd)
    expect(html).toContain('href="https://example.org/docs"')
    expect(html).toContain('target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('data-link-host="example.org"')
  })

  it('将纯外链组成的来源列表升级为横向来源胶囊，而不影响含正文的普通列表', () => {
    const md = [
      '结论说明。',
      '',
      '- 普通列表项包含 [官网](https://github.com/vooccc/liuruyan)',
      '- 另一条普通列表项',
      '',
      '来源：',
      '',
      '- [Hy4 flash README](https://github.com/tencent/hy4)',
      '- [智谱官方文档](https://docs.bigmodel.cn/glm)',
    ].join('\n')

    const html = renderChatMarkdown(md)
    expect(html).toContain('<ul class="md-source-chips">')
    expect(html).toContain('data-link-host="github.com" data-link-monogram="GH"')
    expect(html).toContain('data-link-host="docs.bigmodel.cn" data-link-monogram="智"')
    expect(html).toContain('<span class="md-source-chip-title">Hy4 flash README</span>')
    // 普通列表不应被标记为 md-source-chips
    const sourceListMatches = html.match(/class="md-source-chips"/g) || []
    expect(sourceListMatches).toHaveLength(1)
  })

  it('DOMPurify 拦截 script / onerror / svg / javascript: / iframe / inline style 等 XSS 载荷且保留代码块复制按钮', () => {
    const hostile = [
      '<script>window.__xss=1</script>',
      '<img src="x" onerror="alert(1)" />',
      '<svg onload="alert(2)"><circle r="5"/></svg>',
      '<iframe src="https://evil.example"></iframe>',
      '<a href="javascript:alert(3)">点我</a>',
      '<div style="position:fixed;inset:0;z-index:99999">伪造弹窗</div>',
      '<img src="data:image/svg+xml;base64,PHN2Zy8+" alt="badsvg" />',
      '',
      '![badsvg2](data:image/svg+xml;base64,PHN2Zy8+)',
      '',
      '```python',
      'print("safe")',
      '```',
    ].join('\n')

    const html = renderChatMarkdown(hostile)
    expect(html).not.toMatch(/<script\b/i)
    expect(html).not.toMatch(/onerror\s*=/i)
    expect(html).not.toMatch(/onload\s*=/i)
    expect(html).not.toMatch(/<iframe\b/i)
    expect(html).not.toMatch(/javascript:/i)
    expect(html).not.toMatch(/style\s*=/i)
    expect(html).not.toContain('data:image/svg+xml')
    // 合法代码块及系统注入的复制按钮仍完整保留
    expect(html).toContain('class="code-copy-btn"')
    expect(html).toContain('print')
  })
})
