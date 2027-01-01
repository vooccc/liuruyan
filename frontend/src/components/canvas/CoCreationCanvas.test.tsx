// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCanvasStore } from '../../stores/canvasStore'
import CoCreationCanvas from './CoCreationCanvas'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const resolveCanvasQuoteOnBackendMock = vi.fn(async () => null)
const resolveSessionCanvasFileMock = vi.fn(async () => null)
const revealLocalFileMock = vi.fn(async () => true)

vi.mock('../../api/canvas', () => ({
  resolveCanvasPreviewUrl: (u: string) => u,
  resolveCanvasAssetUrl: (u: string) => u,
  probeCanvasPreviewUrl: vi.fn(async () => true),
  fetchSessionCanvasText: vi.fn(async () => ''),
  resolveCanvasQuoteOnBackend: (...args: unknown[]) => resolveCanvasQuoteOnBackendMock(...args),
  resolveSessionCanvasFile: (...args: unknown[]) => resolveSessionCanvasFileMock(...args),
  createEphemeralPreview: vi.fn(async () => ({
    token: 'a'.repeat(64),
    preview_url: `http://127.0.0.1:8001/canvas/ephemeral/${'a'.repeat(64)}`,
  })),
  createSessionCanvasToken: vi.fn(async () => ({
    token: 'b'.repeat(64),
    root_kind: 'outputs',
    base_url: `http://127.0.0.1:8001/canvas/files/${'b'.repeat(64)}`,
    entry_url: `http://127.0.0.1:8001/canvas/files/${'b'.repeat(64)}/index.html`,
  })),
}))

vi.mock('../../lib/externalLinks', () => ({
  openExternal: vi.fn(async () => {}),
  openLocalFile: vi.fn(async () => true),
  revealLocalFile: (...args: unknown[]) => revealLocalFileMock(...args),
}))

let dispose: (() => void) | undefined

function mountCanvas(props: { scopeKey: string; sessionId?: string; isCouncil?: boolean }) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(
      <CoCreationCanvas
        scopeKey={props.scopeKey}
        sessionId={props.sessionId ?? props.scopeKey}
        isCouncil={props.isCouncil}
      />,
    )
  })
  dispose = () => {
    act(() => root.unmount())
    host.remove()
  }
  return host
}

function findButtonByText(root: HTMLElement, text: string): HTMLButtonElement {
  const btn = Array.from(root.querySelectorAll('button')).find(
    (b) => (b.textContent || '').trim() === text,
  )
  if (!btn) throw new Error(`Button not found: ${text}`)
  return btn
}

describe('CoCreationCanvas', () => {
  beforeEach(() => {
    useCanvasStore.setState({ scopes: {}, pendingQuote: null, quoteNonceSeq: 0 })
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
    document.body.innerHTML = ''
    vi.clearAllMocks()
  })

  it('renders multi-image gallery with grid/focus/compare and quotes selected card back to chat', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-1',
      {
        id: 'cvs:diary',
        kind: 'gallery',
        title: 'AI 年终日记',
        sourceOrigin: 'tool',
        version: {
          versionId: 'v1',
          createdAt: 1000,
          agentName: '如烟大帝',
          images: [
            { id: '1', src: 'https://example.com/1.png', title: '04 / 09' },
            { id: '2', src: 'https://example.com/2.png', title: '05 / 09' },
          ],
        },
      },
      { open: true },
    )
    store.upsertArtifact(
      'sess-1',
      {
        id: 'cvs:diary',
        kind: 'gallery',
        title: 'AI 年终日记',
        sourceOrigin: 'tool',
        version: {
          versionId: 'v2',
          createdAt: 2000,
          agentName: '如烟大帝',
          images: [
            { id: '1', src: 'https://example.com/1-v2.png', title: '04 / 09' },
            { id: '2', src: 'https://example.com/2-v2.png', title: '05 / 09' },
          ],
        },
      },
      { open: true },
    )

    const host = mountCanvas({ scopeKey: 'sess-1' })

    expect(host.textContent).toContain('AI 年终日记')
    expect(host.textContent).toContain('如烟大帝')
    expect(host.querySelector('select[aria-label="切换产出版本"]')).toBeTruthy()

    // 切到网格与对比模式
    act(() => {
      findButtonByText(host, '网格').click()
    })
    expect(host.querySelectorAll('.canvas-grid-card').length).toBe(2)

    act(() => {
      findButtonByText(host, '对比').click()
    })
    expect(host.textContent).toContain('A ·')

    // 切回精看并点击「引用修改」
    act(() => {
      findButtonByText(host, '精看').click()
    })
    act(() => {
      findButtonByText(host, '引用修改').click()
    })
    expect(useCanvasStore.getState().pendingQuote?.text).toContain('《AI 年终日记》')
    expect(useCanvasStore.getState().pendingQuote?.text).toContain('v2')
  })

  it('supports web URL debugging bar and HTML source toggle', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'council-1',
      {
        id: 'web:localhost:5173',
        kind: 'web',
        title: 'Dev Server',
        sourceOrigin: 'tool',
        version: {
          versionId: 'w1',
          createdAt: 1000,
          url: 'http://localhost:5173/',
          isLocalhost: true,
        },
      },
      { open: true },
    )

    const host = mountCanvas({ scopeKey: 'council-1', isCouncil: true })

    const urlInput = host.querySelector('input[aria-label="网页调试地址栏"]') as HTMLInputElement
    expect(urlInput.value).toBe('http://localhost:5173/')
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
      setter?.call(urlInput, 'localhost:5173/settings')
      urlInput.dispatchEvent(new Event('input', { bubbles: true }))
      urlInput.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => {
      urlInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    expect(useCanvasStore.getState().scopes['council-1'].artifacts[0].versions[0].url).toBe(
      'http://localhost:5173/settings',
    )

    // 切到 HTML 产出物并测试源码视图
    act(() => {
      store.upsertArtifact(
        'council-1',
        {
          id: 'cvs:card-html',
          kind: 'html',
          title: '卡片原型',
          sourceOrigin: 'tool',
          version: {
            versionId: 'h1',
            createdAt: 2000,
            format: 'html',
            content: '<html><body><h1>Hello Canvas</h1></body></html>',
            previewUrl: 'http://127.0.0.1:8001/canvas/ephemeral/test',
            snapshotWarnings: ['snapshot asset file limit (48) reached'],
          },
        },
        { open: true },
      )
    })

    expect(host.textContent).toContain('部分资源未快照')
    act(() => {
      findButtonByText(host, '源码').click()
    })
    expect(host.textContent).toContain('Hello Canvas')
  })

  it('enables allow-downloads on HTML sandbox iframe while strictly keeping opaque origin (no allow-same-origin)', async () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-dl',
      {
        id: 'cvs:exportable-html',
        kind: 'html',
        title: '研究对照页',
        sourceOrigin: 'tool',
        version: {
          versionId: 'h-dl-1',
          createdAt: 1000,
          format: 'html',
          content: '<!doctype html><html><body><a download="notes.md" href="data:text/plain,ok">导出</a></body></html>',
          previewUrl: 'http://127.0.0.1:8001/canvas/ephemeral/test-dl',
        },
      },
      { open: true },
    )

    const host = mountCanvas({ scopeKey: 'sess-dl' })
    await act(async () => {
      await Promise.resolve()
    })

    const iframe = host.querySelector('iframe.canvas-sandbox-iframe') as HTMLIFrameElement | null
    expect(iframe).not.toBeNull()
    const tokens = (iframe!.getAttribute('sandbox') || '').split(/\s+/).filter(Boolean)
    expect(tokens).toContain('allow-scripts')
    expect(tokens).toContain('allow-downloads')
    expect(tokens).not.toContain('allow-same-origin')
    expect(tokens).not.toContain('allow-top-navigation')
    expect(tokens).not.toContain('allow-popups-to-escape-sandbox')
  })

  it('isolates quick URL draft and popovers across sessions', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-a',
      {
        id: 'cvs:doc-a',
        kind: 'markdown',
        title: '方案 A',
        sourceOrigin: 'tool',
        version: { versionId: 'v1', createdAt: 1000, content: '# A' },
      },
      { open: true },
    )
    store.upsertArtifact(
      'sess-b',
      {
        id: 'cvs:doc-b',
        kind: 'markdown',
        title: '方案 B',
        sourceOrigin: 'tool',
        version: { versionId: 'v1', createdAt: 2000, content: '# B' },
      },
      { open: true },
    )

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    dispose = () => {
      act(() => root.unmount())
      host.remove()
    }

    act(() => {
      root.render(<CoCreationCanvas scopeKey="sess-a" sessionId="sess-a" />)
    })

    const openUrlBtnA = host.querySelector('.canvas-quick-url-wrap > button') as HTMLButtonElement
    act(() => {
      openUrlBtnA.click()
    })
    const urlInputA = host.querySelector('.canvas-quick-url-popover input') as HTMLInputElement
    expect(urlInputA).toBeTruthy()
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
      setter?.call(urlInputA, 'http://localhost:7001/sample-a')
      urlInputA.dispatchEvent(new Event('input', { bubbles: true }))
      urlInputA.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(urlInputA.value).toBe('http://localhost:7001/sample-a')

    // 不提交，直接切到会话 B
    act(() => {
      root.render(<CoCreationCanvas scopeKey="sess-b" sessionId="sess-b" />)
    })
    expect(host.querySelector('.canvas-quick-url-popover')).toBeNull()

    const openUrlBtnB = host.querySelector('.canvas-quick-url-wrap > button') as HTMLButtonElement
    act(() => {
      openUrlBtnB.click()
    })
    const urlInputB = host.querySelector('.canvas-quick-url-popover input') as HTMLInputElement
    expect(urlInputB.value).toBe('http://localhost:5173')
  })

  it('does not intercept Enter/Space on tab close button and renders compact version pill without duplicate tab badge', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-kb',
      {
        id: 'cvs:tab-1',
        kind: 'markdown',
        title: '阅读札记',
        sourceOrigin: 'tool',
        version: { versionId: 'v1', createdAt: 1000, agentName: '如烟大帝', content: '# 1' },
      },
      { open: true },
    )
    store.upsertArtifact(
      'sess-kb',
      {
        id: 'cvs:tab-1',
        kind: 'markdown',
        title: '阅读札记',
        sourceOrigin: 'tool',
        version: { versionId: 'v2', createdAt: 1500, agentName: '如烟大帝', content: '# 1 v2' },
      },
      { open: true },
    )
    store.upsertArtifact(
      'sess-kb',
      {
        id: 'cvs:tab-2',
        kind: 'markdown',
        title: '四月日记',
        sourceOrigin: 'tool',
        version: { versionId: 'v1', createdAt: 2000, agentName: '韩清雪', content: '# 2' },
      },
      { open: true },
    )

    const host = mountCanvas({ scopeKey: 'sess-kb', isCouncil: true })

    // 标签上不重复展示版本号
    expect(host.querySelector('.canvas-tab-ver')).toBeNull()

    // 切回多版本标签：收起胶囊只显示 v2，原生 select option 保留作者名
    const tabs = host.querySelectorAll<HTMLDivElement>('.canvas-tab')
    act(() => {
      tabs[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    expect(useCanvasStore.getState().scopes['sess-kb'].activeArtifactId).toBe('cvs:tab-1')
    expect(host.querySelector('.canvas-version-pill')?.textContent?.trim()).toBe('v2')
    expect(host.querySelector('.canvas-version-select')?.textContent).toContain('v2 · 如烟大帝')

    // 聚焦关闭按钮按 Enter 时，父级 tab 不得调用 preventDefault 吞掉键盘事件
    const closeBtn = tabs[1].querySelector<HTMLButtonElement>('.canvas-tab-close')!
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    act(() => {
      closeBtn.dispatchEvent(enterEvent)
    })
    expect(enterEvent.defaultPrevented).toBe(false)
    act(() => {
      closeBtn.click()
    })
    expect(useCanvasStore.getState().scopes['sess-kb'].closedArtifactIds).toContain('cvs:tab-2')

    // 右上角整体收起按钮仅折叠面板，不关闭当前标签
    const collapseBtn = host.querySelector<HTMLButtonElement>('.canvas-collapse-btn')!
    expect(collapseBtn).toBeTruthy()
    act(() => {
      collapseBtn.click()
    })
    expect(useCanvasStore.getState().scopes['sess-kb'].open).toBe(false)
    expect(useCanvasStore.getState().scopes['sess-kb'].closedArtifactIds).not.toContain('cvs:tab-1')
  })

  it('auto-scrolls active tab into view when selected from all deliverables list', () => {
    const store = useCanvasStore.getState()
    for (let i = 1; i <= 8; i += 1) {
      store.upsertArtifact(
        'sess-scroll',
        {
          id: `cvs:item-${i}`,
          kind: 'markdown',
          title: `产物 ${i}`,
          sourceOrigin: 'tool',
          version: { versionId: `v-${i}`, createdAt: i * 1000, content: `# ${i}` },
        },
        { open: true, focus: i === 1 },
      )
    }

    const host = mountCanvas({ scopeKey: 'sess-scroll' })
    const scroller = host.querySelector<HTMLDivElement>('.canvas-tabs-scroll')!
    const tabs = host.querySelectorAll<HTMLDivElement>('.canvas-tab')

    scroller.scrollLeft = 0
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 200,
      width: 200,
      top: 0,
      bottom: 38,
      height: 38,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    vi.spyOn(tabs[7], 'getBoundingClientRect').mockReturnValue({
      left: 700,
      right: 820,
      width: 120,
      top: 0,
      bottom: 32,
      height: 32,
      x: 700,
      y: 0,
      toJSON: () => ({}),
    })

    act(() => {
      useCanvasStore.getState().selectArtifact('sess-scroll', 'cvs:item-8')
    })

    expect(scroller.scrollLeft).toBeGreaterThanOrEqual(620)
  })

  it('keeps visible active tab in view on container shrink without overriding manual scroll away', () => {
    const observers: Array<{ target: Element; cb: ResizeObserverCallback }> = []
    class MockResizeObserver {
      private cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb
      }
      observe(target: Element) {
        observers.push({ target, cb: this.cb })
      }
      unobserve() {}
      disconnect() {}
    }
    const prevRO = globalThis.ResizeObserver
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver

    try {
      const store = useCanvasStore.getState()
      for (let i = 1; i <= 8; i += 1) {
        store.upsertArtifact(
          'sess-resize-tab',
          {
            id: `cvs:rt-${i}`,
            kind: 'markdown',
            title: `产物 ${i}`,
            sourceOrigin: 'tool',
            version: { versionId: `v-${i}`, createdAt: i * 1000, content: `# ${i}` },
          },
          { open: true, focus: i === 8 },
        )
      }

      const host = mountCanvas({ scopeKey: 'sess-resize-tab' })
      const scroller = host.querySelector<HTMLDivElement>('.canvas-tabs-scroll')!
      const tabs = host.querySelectorAll<HTMLDivElement>('.canvas-tab')

      let scrollerW = 300
      let tab8Left = 180
      Object.defineProperty(scroller, 'clientWidth', { configurable: true, get: () => scrollerW })
      vi.spyOn(scroller, 'getBoundingClientRect').mockImplementation(() => ({
        left: 0,
        right: scrollerW,
        width: scrollerW,
        top: 0,
        bottom: 38,
        height: 38,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }))
      vi.spyOn(tabs[7], 'getBoundingClientRect').mockImplementation(() => ({
        left: tab8Left,
        right: tab8Left + 104,
        width: 104,
        top: 0,
        bottom: 32,
        height: 32,
        x: tab8Left,
        y: 0,
        toJSON: () => ({}),
      }))

      // 初始宽度 300px，触发一次观察初始化后缩窄到 170px（tab8 [180..284] 被挤出右侧）
      scroller.scrollLeft = 400
      const scrollerObserver = observers.find((o) => o.target === scroller)!
      expect(scrollerObserver).toBeTruthy()
      act(() => {
        scrollerObserver.cb([], {} as ResizeObserver)
      })
      scrollerW = 170
      act(() => {
        scrollerObserver.cb([], {} as ResizeObserver)
      })
      expect(scroller.scrollLeft).toBeGreaterThan(500)

      // 用户主动滚轮把激活标签滚到视野外后，再次缩窄不应强行拉回
      const savedScrollBeforeManual = 0
      scroller.scrollLeft = savedScrollBeforeManual
      tab8Left = 700
      act(() => {
        scroller.dispatchEvent(new Event('scroll'))
      })
      scrollerW = 150
      act(() => {
        scrollerObserver.cb([], {} as ResizeObserver)
      })
      expect(scroller.scrollLeft).toBe(savedScrollBeforeManual)
    } finally {
      globalThis.ResizeObserver = prevRO
    }
  })

  it('switches to right-docked overlay when real three-column space would crush chat area', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-layout',
      {
        id: 'cvs:proto',
        kind: 'markdown',
        title: '原型',
        sourceOrigin: 'tool',
        version: { versionId: 'v1', createdAt: 1000, content: '# Proto' },
      },
      { open: true },
    )

    const shell = document.createElement('div')
    shell.style.display = 'flex'
    shell.style.flexDirection = 'row'
    shell.style.width = '1024px'
    document.body.appendChild(shell)

    vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      right: 1024,
      width: 1024,
      top: 0,
      bottom: 768,
      height: 768,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    let currentSidebarWidth = 420

    const directRoot = createRoot(shell)
    // 使用 React 渲染三栏同级节点（与 App.tsx .app-body 一致）
    let sidebarElRef: HTMLElement | null = null
    act(() => {
      directRoot.render(
        <>
          <aside
            className="sidebar"
            ref={(el) => {
              sidebarElRef = el
              if (el) {
                vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => ({
                  left: 0,
                  right: currentSidebarWidth,
                  width: currentSidebarWidth,
                  top: 0,
                  bottom: 768,
                  height: 768,
                  x: 0,
                  y: 0,
                  toJSON: () => ({}),
                }))
              }
            }}
          />
          <div className="main-area" style={{ flexGrow: 1 }} />
          <CoCreationCanvas scopeKey="sess-layout" sessionId="sess-layout" sidebarOpen />
        </>,
      )
    })
    dispose = () => {
      act(() => directRoot.unmount())
      shell.remove()
    }

    expect(sidebarElRef).toBeTruthy()
    const aside = shell.querySelector('aside.co-creation-canvas') as HTMLElement
    // 1024 - 420 = 604 < 680（聊天 340 + 画布 340）→ 切为覆盖模式，绝不挤压聊天区
    expect(aside.dataset.layoutMode).toBe('overlay')
    expect(aside.classList.contains('is-overlay')).toBe(true)

    // 当左侧栏缩回 260px（1024 - 260 = 764 >= 680）并触发窗口测量时，自动恢复并排分屏
    currentSidebarWidth = 260
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    // 更新 viewportWidth 依赖触发重测
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1025 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(aside.dataset.layoutMode).toBe('docked')
    expect(aside.classList.contains('is-overlay')).toBe(false)
    expect(parseFloat(aside.style.width)).toBeLessThanOrEqual(424)
  })

  it('hides duplicate inline collapse button in docked mode when external header toggle exists, but keeps it in overlay mode', () => {
    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-toggle',
      {
        id: 'cvs:doc-t',
        kind: 'markdown',
        title: '对称开关',
        sourceOrigin: 'tool',
        version: { versionId: 'v1', createdAt: 1000, content: '# Toggle' },
      },
      { open: true },
    )

    const shell = document.createElement('div')
    shell.style.display = 'flex'
    shell.style.flexDirection = 'row'
    shell.style.width = '1366px'
    document.body.appendChild(shell)

    let shellW = 1366
    let sidebarW = 280
    vi.spyOn(shell, 'getBoundingClientRect').mockImplementation(() => ({
      left: 0,
      right: shellW,
      width: shellW,
      top: 0,
      bottom: 768,
      height: 768,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }))

    const root = createRoot(shell)
    dispose = () => {
      act(() => root.unmount())
      shell.remove()
    }

    const renderShell = () => {
      act(() => {
        root.render(
          <>
            <aside
              className="sidebar"
              ref={(el) => {
                if (el) {
                  vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => ({
                    left: 0,
                    right: sidebarW,
                    width: sidebarW,
                    top: 0,
                    bottom: 768,
                    height: 768,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                  }))
                }
              }}
            />
            <div className="main-area" style={{ flexGrow: 1 }} />
            <CoCreationCanvas scopeKey="sess-toggle" sessionId="sess-toggle" sidebarOpen hasExternalToggle />
          </>,
        )
      })
    }

    // 1) 桌面并排态：外部顶栏已有对称收起按钮，画布顶栏不重复渲染第二个收起图标
    renderShell()
    const aside = shell.querySelector('aside.co-creation-canvas') as HTMLElement
    expect(aside.dataset.layoutMode).toBe('docked')
    expect(aside.querySelector('.canvas-collapse-btn')).toBeNull()

    // 2) 切到覆盖态（1024 - 420 = 604 < 680）：画布盖住外部顶栏，画布内自动显示唯一收起按钮
    shellW = 1024
    sidebarW = 420
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(aside.dataset.layoutMode).toBe('overlay')
    expect(aside.querySelector('.canvas-collapse-btn')).toBeTruthy()
  })

  it('copies resolved real local file path from HTML subbar pill, source bar, inactive tab context menu, and switcher list', async () => {
    const writeTextMock = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextMock },
    })

    resolveCanvasQuoteOnBackendMock.mockImplementation(async (_sid: string, payload: Record<string, unknown>) => {
      if (payload.file_path === '_preview/v1.html') {
        return {
          editable_available: true,
          resolved_editable_path: './_preview\\v1.html',
          snapshot_exists: false,
        }
      }
      if (payload.file_path === '/mnt/user-data/outputs/v2.html') {
        return {
          editable_available: true,
          resolved_editable_path: './data\\outputs\\v2.html',
          snapshot_exists: false,
        }
      }
      if (payload.file_path === 'docs/guide.md') {
        return {
          editable_available: true,
          resolved_editable_path: './docs\\guide.md',
          snapshot_exists: false,
        }
      }
      return null
    })

    const store = useCanvasStore.getState()
    store.upsertArtifact(
      'sess-copy',
      {
        id: 'cvs:page-1',
        kind: 'html',
        title: '第一版 · 八人协作',
        sourceOrigin: 'tool',
        version: {
          versionId: 'h1',
          createdAt: 1000,
          format: 'html',
          content: '<html><body>v1</body></html>',
          filePath: '_preview/v1.html',
          sourceRoot: 'workspace',
          sourceRelPath: '_preview/v1.html',
          previewUrl: 'http://127.0.0.1:8001/canvas/files/tok/v1.html',
        },
      },
      { open: true },
    )
    store.upsertArtifact(
      'sess-copy',
      {
        id: 'cvs:page-2',
        kind: 'html',
        title: '第二版 · 谁找谁',
        sourceOrigin: 'tool',
        version: {
          versionId: 'h2',
          createdAt: 2000,
          format: 'html',
          content: '<html><body>v2</body></html>',
          filePath: '/mnt/user-data/outputs/v2.html',
          sourceRoot: 'outputs',
          sourceRelPath: 'v2.html',
          previewUrl: 'http://127.0.0.1:8001/canvas/files/tok/v2.html',
        },
      },
      { open: true },
    )
    store.upsertArtifact(
      'sess-copy',
      {
        id: 'cvs:doc-1',
        kind: 'markdown',
        title: '说明文档',
        sourceOrigin: 'tool',
        version: {
          versionId: 'm1',
          createdAt: 3000,
          content: '# Guide',
          filePath: 'docs/guide.md',
          sourceRoot: 'workspace',
          sourceRelPath: 'docs/guide.md',
        },
      },
      { open: true, focus: false },
    )

    // 当前激活为第二版（outputs 虚拟路径）
    const host = mountCanvas({ scopeKey: 'sess-copy' })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // 1) 点击 HTML 工具栏一键复制路径胶囊 → 复制解析后的本机真实路径并展示回显提示
    const pillBtn = host.querySelector<HTMLButtonElement>('.canvas-path-copy-pill')!
    expect(pillBtn).toBeTruthy()
    expect(pillBtn.textContent).toContain('v2.html')
    await act(async () => {
      pillBtn.click()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith('./data\\outputs\\v2.html')
    expect(host.querySelector('.canvas-copy-toast')?.textContent).toContain(
      './data\\outputs\\v2.html',
    )

    // 2) 右键点击“未激活”的第一版标签页 → 不切换标签，直接复制第一版的本机真实路径
    const tabs = host.querySelectorAll<HTMLDivElement>('.canvas-tab')
    act(() => {
      tabs[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }))
    })
    const ctxMenu = host.querySelector<HTMLDivElement>('.canvas-tab-context-menu')!
    expect(ctxMenu).toBeTruthy()
    const copyMenuItem = Array.from(ctxMenu.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('复制源文件路径'),
    )!
    await act(async () => {
      copyMenuItem.click()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith('./_preview\\v1.html')
    expect(useCanvasStore.getState().scopes['sess-copy'].activeArtifactId).toBe('cvs:page-2')

    // 3) 右键第一版点击「在文件夹中显示」→ 调用 revealLocalFile
    act(() => {
      tabs[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }))
    })
    const revealItem = Array.from(
      host.querySelectorAll<HTMLButtonElement>('.canvas-tab-context-menu button'),
    ).find((b) => b.textContent?.includes('在文件夹中显示'))!
    await act(async () => {
      revealItem.click()
      await Promise.resolve()
    })
    expect(revealLocalFileMock).toHaveBeenCalledWith('./_preview\\v1.html')

    // 4) 打开全部产出清单：点击「复制全部路径」一次复制本会话全部页面路径
    const listBtn = host.querySelector<HTMLButtonElement>('.canvas-header-list-btn')!
    act(() => {
      listBtn.click()
    })
    const copyAllBtn = host.querySelector<HTMLButtonElement>('.canvas-switcher-copy-all-btn')!
    expect(copyAllBtn).toBeTruthy()
    await act(async () => {
      copyAllBtn.click()
      await Promise.resolve()
      await Promise.resolve()
    })
    const lastCopiedAll = writeTextMock.mock.calls[writeTextMock.mock.calls.length - 1][0] as string
    expect(lastCopiedAll).toContain('./_preview\\v1.html')
    expect(lastCopiedAll).toContain('./data\\outputs\\v2.html')
    expect(lastCopiedAll).toContain('./docs\\guide.md')

    // 5) 切到 Markdown 标签页并点击左侧路径条直接复制本机绝对路径
    act(() => {
      tabs[2].click()
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    const mdPathBtn = host.querySelector<HTMLButtonElement>('.canvas-md-meta-btn')!
    expect(mdPathBtn).toBeTruthy()
    await act(async () => {
      mdPathBtn.click()
      await Promise.resolve()
    })
    expect(writeTextMock).toHaveBeenLastCalledWith('./docs\\guide.md')
  })
})
