// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import GatewaySettings from './GatewaySettings'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const memStorage = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => {
    memStorage.set(k, String(v))
  },
  removeItem: (k: string) => {
    memStorage.delete(k)
  },
  clear: () => {
    memStorage.clear()
  },
})

vi.mock('../../api/gateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/gateway')>()
  return {
    ...actual,
    GATEWAY_HOST_PORT: '127.0.0.1:8002',
    gatewayOpenAIBaseUrl: () => 'http://127.0.0.1:8002/gateway/v1',
    gatewayAnthropicBaseUrl: () => 'http://127.0.0.1:8002/gateway',
    getGatewayHealth: vi.fn().mockResolvedValue({ ok: true, version: '0.7.1-m6', enabled: true }),
    getGatewayConfig: vi.fn().mockResolvedValue({
      enabled: true,
      host: '127.0.0.1',
      cors: false,
      require_token: true,
      idle_timeout_secs: 300,
      log_request_body: false,
    }),
    listGatewayAliases: vi.fn().mockResolvedValue({
      'claude-opus': {
        candidates: ['relay:claude-opus-4-6', 'official:claude-opus-4-6'],
        description: '主备切换',
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-01T00:00:00Z',
      },
    }),
    getGatewayLaunchers: vi.fn().mockResolvedValue({
      openai_base_url: 'http://127.0.0.1:8002/gateway/v1',
      anthropic_base_url: 'http://127.0.0.1:8002/gateway',
      launchers: [
        {
          id: 'claude_code',
          name: 'Claude Code',
          description: '',
          protocol: 'anthropic_messages',
          posix_command: 'ANTHROPIC_BASE_URL=http://127.0.0.1:8002/gateway claude',
          powershell_command: '$env:ANTHROPIC_BASE_URL="http://127.0.0.1:8002/gateway"; claude',
          placeholders: [],
          notes: [],
          runnable: true,
        },
      ],
    }),
    listGatewayTokens: vi.fn().mockResolvedValue([
      {
        id: 'tok_default',
        name: '默认令牌',
        token: 'lry_gw_B9k2mPq7xV4nR1wL8a3f',
        preview: 'lry_gw_B••••8a3f',
        created_at: '2026-12-01T00:00:00Z',
        last_used_at: null,
        disabled: false,
        allow_models: [],
        deny_models: [],
        allow_ips: [],
        quota: { calls_per_minute: null, calls_per_day: null, total_tokens_per_day: null },
        runtime: { calls_last_minute: 0, calls_last_day: 0, tokens_last_day: 0 },
      },
      {
        id: 'tok_limited',
        name: 'Cursor 专用',
        token: 'lry_gw_C7p3zQ9sM2kA6vJ4e1d',
        preview: 'lry_gw_C••••4e1d',
        created_at: '2026-12-01T00:00:00Z',
        last_used_at: null,
        disabled: false,
        allow_models: ['claude-opus'],
        deny_models: [],
        allow_ips: ['127.0.0.1'],
        quota: { calls_per_minute: null, calls_per_day: 500, total_tokens_per_day: null },
        runtime: { calls_last_minute: 0, calls_last_day: 120, tokens_last_day: 50000 },
      },
    ]),
    listAdminModels: vi.fn().mockResolvedValue({ object: 'list', data: [] }),
    getGatewayUnhealthyProviders: vi.fn().mockResolvedValue({}),
    listGatewayInstallers: vi.fn().mockResolvedValue([
      {
        info: {
          id: 'claude_code',
          name: 'Claude Code',
          description: '',
          protocol: 'anthropic_messages',
          target_path: '~/.claude/settings.json',
        },
        status: {
          state: 'installed_pointing_to_us',
          detail: '',
          target_path: '~/.claude/settings.json',
          target_exists: true,
          last_install_at: '2026-12-20T10:00:00Z',
          backup_count: 1,
        },
      },
    ]),
    getGatewayUsage: vi.fn().mockResolvedValue({
      range: { from: '2026-12-19', to: '2026-12-25' },
      group_by: 'provider',
      total_calls: 100,
      total_errors: 2,
      error_rate: 0.02,
      total_prompt_tokens: 12000,
      total_completion_tokens: 3000,
      total_tokens: 15000,
      buckets: [],
    }),
    getGatewayRecentFallbackJumps: vi.fn().mockResolvedValue([]),
  }
})

vi.mock('../../api/providers', () => ({
  listProviders: vi.fn().mockResolvedValue({ providers: [] }),
}))

let dispose: (() => void) | undefined

beforeEach(() => {
  memStorage.clear()
})

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.clearAllMocks()
})

describe('GatewaySettings redesigned UI', () => {
  it('hides internal version tag 0.7.1-m6, renders unified header, and uses progressive disclosure for quotas', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(<GatewaySettings />)
    })

    // 确认已去除 0.7.1-m6 内部版本号
    expect(container.textContent).not.toContain('0.7.1-m6')
    expect(container.textContent).toContain('模型共享')
    expect(container.textContent).toContain('运行中')
    expect(container.textContent).toContain('127.0.0.1:8002')

    // 确认无限制令牌不渲染冗余进度条，只显示简洁策略胶囊；有限额令牌仅渲染已配置项进度条（1 条）
    const quotaTiles = container.querySelectorAll('.gw-quota-tile')
    expect(quotaTiles).toHaveLength(1)
    expect(quotaTiles[0].textContent).toContain('今日调用')
    expect(quotaTiles[0].textContent).toContain('120')
    expect(quotaTiles[0].textContent).toContain('500')
    expect(container.textContent).toContain('不限频次')

    // 点击更多操作菜单，确认禁用/重置密钥/删除收敛其中
    const menuButtons = container.querySelectorAll('button[aria-label="更多操作"]')
    expect(menuButtons.length).toBeGreaterThanOrEqual(1)
    await act(async () => {
      ;(menuButtons[0] as HTMLButtonElement).click()
    })
    expect(container.textContent).toContain('禁用令牌')
    expect(container.textContent).toContain('重置密钥')
    expect(container.textContent).toContain('删除令牌')

    // 依次切换 4 个子标签，验证全部无报错渲染且不包含旧开发期备注
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]'))
    expect(tabs.map((t) => t.textContent?.trim())).toEqual([
      '令牌管理',
      '模型映射1',
      '客户端接入',
      '用量统计',
    ])

    for (const tab of tabs.slice(1)) {
      await act(async () => {
        tab.click()
      })
    }

    expect(container.textContent).toContain('总调用')
    expect(container.textContent).toContain('成功率')
    expect(container.textContent).not.toContain('gateway_audit.jsonl')
  })
})
