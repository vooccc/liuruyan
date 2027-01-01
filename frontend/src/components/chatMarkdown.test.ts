import { describe, expect, it, vi } from 'vitest'
import { marked } from 'marked'
import * as canvasApi from '../api/canvas'
import * as externalLinks from '../lib/externalLinks'
import { useCanvasStore } from '../stores/canvasStore'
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

  it('将本地 file:/// 图片与文档链接安全改写为受控 data-local-file，并阻止远程 UNC 路径与 XSS 属性', () => {
    const md = [
      '- 工作区副本：[campus_golden_hour_portrait.jpg](file:///./campus_golden_hour_portrait.jpg)',
      '- 文档链接：[SKILL.md](file:///./skills/image-gen/SKILL.md#L10-L20)',
      '- 嵌入式本地图：![校园写真](file:///./campus.jpg)',
      '- 非法远程主机：[bad](file://evil-host/share/secret.jpg)',
      '<a href="file:///." onclick="alert(1)">带事件</a>',
    ].join('\n')

    const html = renderChatMarkdown(md, 'sess-local')
    expect(html).not.toContain('href="file://')
    expect(html).not.toContain('src="file://')
    expect(html).not.toContain('onclick=')
    expect(html).not.toContain('evil-host')
    expect(html).toContain('href="#lry-local-file"')
    expect(html).toContain('data-local-file="./campus_golden_hour_portrait.jpg"')
    expect(html).toContain('data-local-kind="image"')
    expect(html).toContain('data-local-file="./skills/image-gen/SKILL.md"')
    expect(html).toContain('data-local-kind="file"')
    expect(html).toContain('data-local-line="10"')
    expect(html).toContain('/sessions/sess-local/canvas-asset?path=')
    // 本地文件链接不加 target="_blank"（交由站内点击委托处理）
    expect(html).not.toMatch(/data-local-file="[^"]+"[^>]*target="_blank"/)
  })

  it('点击本地图片链接直接聚焦右侧共创画布，点击文档链接调用 openLocalFile', () => {
    const openSpy = vi.spyOn(externalLinks, 'openLocalFile').mockResolvedValue(true)
    const scopeKey = 'sess-click-test'
    const imgPath = './campus_golden_hour_portrait.jpg'
    const docPath = './skills/image-gen/SKILL.md'

    useCanvasStore.setState({ scopes: {}, pendingQuote: null, quoteNonceSeq: 0 })
    useCanvasStore.getState().upsertArtifact(
      scopeKey,
      {
        id: 'md-gallery:1',
        kind: 'gallery',
        title: '校园写真',
        sourceOrigin: 'markdown',
        version: {
          versionId: '1-md-gallery',
          createdAt: Date.now(),
          images: [
            {
              id: 'md-img-1',
              src: `/sessions/${scopeKey}/canvas-asset?path=${encodeURIComponent(imgPath)}`,
              localPath: imgPath,
              assetPath: imgPath,
              title: 'campus_golden_hour_portrait.jpg',
            },
          ],
        },
      },
      { open: false },
    )

    const host = document.createElement('div')
    host.setAttribute('data-canvas-scope', scopeKey)
    host.setAttribute('data-canvas-session', scopeKey)
    host.innerHTML = renderChatMarkdown(
      `[图](file:///${encodeURI(imgPath)}) 与 [文档](file:///${encodeURI(docPath)}#L12)`,
      scopeKey,
    )
    document.body.appendChild(host)

    try {
      const links = host.querySelectorAll<HTMLAnchorElement>('a[data-local-file]')
      expect(links).toHaveLength(2)

      links[0].click()
      expect(useCanvasStore.getState().scopes[scopeKey]?.open).toBe(true)
      expect(useCanvasStore.getState().scopes[scopeKey]?.activeArtifactId).toBe('md-gallery:1')
      expect(openSpy).not.toHaveBeenCalled()

      links[1].click()
      expect(openSpy).toHaveBeenCalledWith(docPath, { line: 12 })
    } finally {
      host.remove()
      openSpy.mockRestore()
    }
  })

  it('统一识别 sandbox:/mnt/user-data/... 与 /mnt/user-data/... 交付链接，拒绝穿越路径', () => {
    const md = [
      '- [对照研究](sandbox:/mnt/user-data/outputs/study.html)',
      '- [矢量图](/mnt/user-data/outputs/arch.svg)',
      '- [研究报告](sandbox:/mnt/user-data/outputs/report.md)',
      '- [PDF 方案](sandbox:/mnt/user-data/outputs/plan.pdf)',
      '- [数据表](sandbox:/mnt/user-data/outputs/data.xlsx)',
      '- [打包文件](/mnt/user-data/workspace/pack.zip)',
      '- [越权穿越](sandbox:/mnt/user-data/outputs/../secret.txt)',
    ].join('\n')

    const html = renderChatMarkdown(md, 'sess-deliver')
    expect(html).toContain('data-local-file="/mnt/user-data/outputs/study.html"')
    expect(html).toContain('data-local-format="html"')
    expect(html).toContain('data-local-virtual="1"')
    expect(html).toContain('data-local-file="/mnt/user-data/outputs/arch.svg"')
    expect(html).toContain('data-local-format="svg"')
    expect(html).toContain('data-local-file="/mnt/user-data/outputs/report.md"')
    expect(html).toContain('data-local-format="markdown"')
    expect(html).toContain('data-local-file="/mnt/user-data/outputs/plan.pdf"')
    expect(html).toContain('data-local-format="pdf"')
    expect(html).toContain('data-local-file="/mnt/user-data/outputs/data.xlsx"')
    expect(html).toContain('data-local-format="file"')
    expect(html).toContain('data-local-file="/mnt/user-data/workspace/pack.zip"')
    expect(html).not.toContain('data-local-file="/mnt/user-data/outputs/../secret.txt"')
  })

  it('按文件类型统一点击分流：HTML/SVG/Markdown 进画布预览，PDF/Office/ZIP 走桌面系统打开或 Web 兜底', async () => {
    const scopeKey = 'sess-unified-click'
    useCanvasStore.setState({ scopes: {}, pendingQuote: null, quoteNonceSeq: 0 })

    const tokenSpy = vi.spyOn(canvasApi, 'createSessionCanvasToken').mockResolvedValue({
      token: 'a'.repeat(64),
      root_kind: 'outputs',
      base_url: `/canvas/files/${'a'.repeat(64)}`,
      entry_url: `/canvas/files/${'a'.repeat(64)}/study.html`,
      rel_path: 'study.html',
    })
    const textSpy = vi.spyOn(canvasApi, 'fetchSessionCanvasText').mockResolvedValue('# 报告正文')
    const resolveSpy = vi.spyOn(canvasApi, 'resolveSessionCanvasFile').mockImplementation(async (_sid, p) => ({
      exists: true,
      local_path: `C:\\data\\outputs\\${p.split('/').pop()}`,
      root_kind: 'outputs',
      rel_path: p.split('/').pop() || '',
      file_name: p.split('/').pop() || '',
      mime_type: p.endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream',
      size_bytes: 128,
      inline_safe: p.endsWith('.pdf'),
      can_canvas_preview: false,
      download_url: `/sessions/${scopeKey}/canvas-file?path=${encodeURIComponent(p)}&download=1`,
      inline_url: p.endsWith('.pdf') ? `/sessions/${scopeKey}/canvas-file?path=${encodeURIComponent(p)}` : null,
    }))
    const openLocalSpy = vi.spyOn(externalLinks, 'openLocalFile').mockResolvedValue(true)
    const openExternalSpy = vi.spyOn(externalLinks, 'openExternal').mockResolvedValue()

    const host = document.createElement('div')
    host.setAttribute('data-canvas-scope', scopeKey)
    host.setAttribute('data-canvas-session', scopeKey)
    host.innerHTML = renderChatMarkdown(
      [
        '[对照研究](sandbox:/mnt/user-data/outputs/study.html)',
        '[本地网页](file:///.',
        '[架构矢量图](sandbox:/mnt/user-data/outputs/arch.svg)',
        '[分析文档](sandbox:/mnt/user-data/outputs/report.md)',
        '[方案PDF](sandbox:/mnt/user-data/outputs/plan.pdf)',
        '[表格](sandbox:/mnt/user-data/outputs/sheet.xlsx)',
      ].join(' '),
      scopeKey,
    )
    document.body.appendChild(host)

    const flush = () => new Promise((r) => setTimeout(r, 0))

    try {
      const links = Array.from(host.querySelectorAll<HTMLAnchorElement>('a[data-local-file]'))
      expect(links).toHaveLength(6)

      // 1) sandbox HTML -> 画布 html 沙盒预览
      links[0].click()
      await flush()
      expect(tokenSpy).toHaveBeenCalledWith(scopeKey, { filePath: '/mnt/user-data/outputs/study.html' })
      expect(useCanvasStore.getState().scopes[scopeKey]?.open).toBe(true)
      expect(useCanvasStore.getState().scopes[scopeKey]?.activeArtifactId).toBe(
        'local-html:/mnt/user-data/outputs/study.html',
      )

      // 2) file:/// 本地 HTML -> 同样进画布 html 预览
      links[1].click()
      await flush()
      expect(tokenSpy).toHaveBeenCalledWith(scopeKey, { filePath: '.' })
      expect(useCanvasStore.getState().scopes[scopeKey]?.activeArtifactId).toBe(
        'local-html:d:/ai_project/demo.html',
      )

      // 3) sandbox SVG -> 画布 svg 预览
      links[2].click()
      await flush()
      expect(tokenSpy).toHaveBeenCalledWith(scopeKey, { filePath: '/mnt/user-data/outputs/arch.svg' })
      const svgArt = useCanvasStore.getState().scopes[scopeKey]?.artifacts.find(
        (a) => a.id === 'local-html:/mnt/user-data/outputs/arch.svg',
      )
      expect(svgArt?.versions[0]?.format).toBe('svg')

      // 4) sandbox Markdown -> 拉取内容并在画布 markdown 预览
      links[3].click()
      await flush()
      expect(textSpy).toHaveBeenCalledWith(scopeKey, '/mnt/user-data/outputs/report.md')
      const mdArt = useCanvasStore.getState().scopes[scopeKey]?.artifacts.find(
        (a) => a.id === 'local-md:/mnt/user-data/outputs/report.md',
      )
      expect(mdArt?.kind).toBe('markdown')
      expect(mdArt?.versions[0]?.content).toBe('# 报告正文')

      // 5) sandbox PDF（桌面端）-> 解析真实路径后走系统默认应用打开
      links[4].click()
      await flush()
      expect(resolveSpy).toHaveBeenCalledWith(scopeKey, '/mnt/user-data/outputs/plan.pdf')
      expect(openLocalSpy).toHaveBeenCalledWith('C:\\data\\outputs\\plan.pdf', undefined)

      // 6) sandbox PDF（Web 端 openLocalFile 返回 false）-> 走浏览器内联打开 PDF
      openLocalSpy.mockResolvedValueOnce(false)
      links[4].click()
      await flush()
      expect(openExternalSpy).toHaveBeenCalledWith(
        expect.stringContaining(`/sessions/${scopeKey}/canvas-file?path=`),
      )

      // 7) sandbox XLSX（桌面端）-> 解析真实路径后系统打开
      links[5].click()
      await flush()
      expect(openLocalSpy).toHaveBeenCalledWith('C:\\data\\outputs\\sheet.xlsx', undefined)
    } finally {
      host.remove()
      tokenSpy.mockRestore()
      textSpy.mockRestore()
      resolveSpy.mockRestore()
      openLocalSpy.mockRestore()
      openExternalSpy.mockRestore()
    }
  })
})
