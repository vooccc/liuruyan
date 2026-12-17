import { describe, expect, it } from 'vitest'
import { buildCatalogIconMap, inferServerIconKind } from './McpServerIcon'
import type { MCPCatalogEntry } from '../../../api/mcp'

describe('McpServerIcon helpers', () => {
  it('builds case-insensitive catalog icon lookup by name and title', () => {
    const entries: MCPCatalogEntry[] = [
      {
        name: 'playwright',
        title: 'Playwright',
        description: 'Browser automation',
        icon: 'https://playwright.dev/img/playwright-logo.svg',
        homepage: 'https://playwright.dev',
        configuration: {},
        tags: ['browser'],
        requires_token: false,
      },
      {
        name: 'brave-search',
        title: 'Brave Search',
        description: 'Web search',
        icon: 'https://svgl.app/library/brave.svg',
        homepage: 'https://brave.com',
        configuration: {},
        tags: ['search'],
        requires_token: true,
      },
    ]

    const map = buildCatalogIconMap(entries)
    expect(map.get('playwright')).toBe('https://playwright.dev/img/playwright-logo.svg')
    expect(map.get('brave-search')).toBe('https://svgl.app/library/brave.svg')
    expect(map.get('brave search')).toBe('https://svgl.app/library/brave.svg')
  })

  it('matches installed custom servers accurately without substring false positives', () => {
    // fast-context 曾被无词边界的 /ast/ 误匹配到 git 分支图标
    expect(
      inferServerIconKind('fast-context', {
        description: 'Fast Context: 自然语言语义搜代码，借 Windsurf Devstral 生成 rg/read/tree 命令并本地执行',
        url: null,
      }),
    ).toBe('semantic')

    expect(
      inferServerIconKind('codegraph', {
        description: 'CodeGraph 本地代码知识图谱：symbol search、context、callers/callees',
        url: null,
      }),
    ).toBe('graph')

    expect(
      inferServerIconKind('rea', {
        description: 'REA 全栈统一逆向工程引擎：原生二进制(PE/ELF/Mach-O)、Electron/JS、Android',
        url: null,
      }),
    ).toBe('binary')

    // 含 read/create/stream 的普通文件服务不得被 \brea\b 误伤
    expect(
      inferServerIconKind('doc-reader', {
        description: 'Read and stream local files from disk',
        url: null,
      }),
    ).toBe('files')

    // 无特定领域关键词的远程 HTTP 服务回落到 browser/web
    expect(
      inferServerIconKind('internal-gateway', {
        description: 'Custom RPC endpoint',
        url: 'https://mcp.internal.example/sse',
      }),
    ).toBe('browser')

    // 纯通用自定义本地服务回落到 default
    expect(
      inferServerIconKind('my-custom-tool', {
        description: 'Custom helper',
        url: null,
      }),
    ).toBe('default')
  })
})
