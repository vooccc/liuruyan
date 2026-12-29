// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../api/chat'
import * as acpApi from '../api/acp'
import * as externalLinks from '../lib/externalLinks'
import AcpRoleModelPicker from './AcpRoleModelPicker'
import { RuntimeNoticeBlock } from './runtimeBlocks'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

let dispose: (() => void) | undefined

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.restoreAllMocks()
})

const AGY_AGENT: Agent = {
  id: 'acp_antigravity_test',
  name: 'Antigravity',
  description: 'Google 官方编码智能体',
  avatar: 'acp:antigravity',
  runtime: {
    type: 'acp',
    engine: 'antigravity',
    model: null,
    thought_level: 'high',
  },
}

const MOCK_OPTIONS: acpApi.AcpRoleOptionsResponse = {
  agent_id: 'acp_antigravity_test',
  engine: {
    id: 'antigravity',
    name: 'Antigravity',
    vendor: 'Google',
    tagline: 'Google 官方编码智能体',
    description: '',
    default_avatar: 'acp:antigravity',
    accent_color: '#4285F4',
    primary_command: 'agy acp',
    login_command_display: 'agy acp --login',
    login_hint: '',
    install_hint: '',
    docs_url: '',
    resume_strategy: 'resume_then_load',
    supports_include_customizations_flag: true,
    supports_sandbox_flag: true,
    supports_multi_account: true,
    builtin: true,
  },
  account: {
    id: 'default',
    engine_id: 'antigravity',
    label: '本机默认账号',
    is_default: true,
    created_at: '',
    profile_dir: null,
  },
  runtime: {
    type: 'acp',
    engine: 'antigravity',
    model: null,
    thought_level: 'high',
  },
  status: {
    engine_id: 'antigravity',
    account_id: 'default',
    installed: true,
    using_fallback_npx: false,
    resolved_command: '~\\.gemini\\bin\\agy.exe',
    cli_version: '1.5.30',
    probed: true,
    probed_at: 1,
    connected: true,
    auth_required: false,
    auth_message: null,
    auth_methods: [],
    agent_name: 'Antigravity ACP Server',
    agent_version: '1.5.30',
    account_label: 'Google 官方账号',
    account_tier: 'Google AI Pro',
    capabilities: { resume_session: true, steering: true },
    catalog: {
      model_config_id: 'model',
      current_model: 'gemini-4-neon',
      models: [
        { value: 'gemini-4-neon', name: 'Gemini Neon', description: '' },
        { value: 'gemini-4-carbon', name: 'Gemini Carbon', description: '' },
        { value: 'gemini-4-helium', name: 'Gemini Helium', description: '' },
        { value: 'gemini-4-hydrogen', name: 'Gemini Hydrogen', description: '' },
        { value: 'orchestrator-neon', name: 'Orchestrator (Neon)', description: '' },
        { value: 'orchestrator-carbon', name: 'Orchestrator (Carbon)', description: '' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5', description: '' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', description: '' },
      ],
      thought_config_id: 'thought_level',
      current_thought_level: 'medium',
      thought_levels: [
        { value: 'low', name: 'Low', description: '' },
        { value: 'medium', name: 'Medium', description: '' },
        { value: 'high', name: 'High', description: '' },
        { value: 'xhigh', name: 'Extra High', description: '' },
      ],
      mode_config_id: 'mode',
      current_mode: 'default',
      modes: [],
    },
    error: null,
  },
}

describe('AcpRoleModelPicker', () => {
  it('renders unified flyout panel and saves model + thought_level atomically', async () => {
    const getOptsSpy = vi.spyOn(acpApi, 'getAcpRoleOptions').mockResolvedValue(MOCK_OPTIONS)
    const updateSpy = vi.spyOn(acpApi, 'updateAcpRole').mockResolvedValue({
      role: {
        id: AGY_AGENT.id,
        name: AGY_AGENT.name,
        description: AGY_AGENT.description,
        avatar: AGY_AGENT.avatar,
        runtime: {
          type: 'acp',
          engine: 'antigravity',
          model: 'claude-opus-5-5',
          thought_level: 'xhigh',
        },
      },
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(<AcpRoleModelPicker agent={AGY_AGENT} onOpenAcpSettings={() => {}} />)
    })

    // Trigger renders localized thought effort label ("高")
    const trigger = container.querySelector('.model-selector') as HTMLElement
    expect(trigger).not.toBeNull()
    expect(trigger.textContent).toContain('默认模型')
    expect(trigger.textContent).toContain('高')

    // Open dropdown panel
    await act(async () => {
      trigger.click()
    })

    // Ensure onDataLoaded callback does not trigger an infinite refetch loop
    expect(getOptsSpy).toHaveBeenCalledTimes(1)

    const panel = document.body.querySelector('.lr-model-panel.acp-mp-panel') as HTMLElement
    expect(panel).not.toBeNull()
    expect(panel.textContent).toContain('Gemini Neon')
    expect(panel.textContent).toContain('Claude Opus 5.5')
    expect(panel.textContent).toContain('Google AI Pro')
    expect(panel.textContent).toContain('ACP 设置')

    // Open thinking effort flyout for Claude Opus 5.5 via chevron button
    const claudeTuningBtn = panel.querySelector(
      'button[aria-label="配置 Claude Opus 5.5 思考强度"]',
    ) as HTMLButtonElement
    expect(claudeTuningBtn).not.toBeNull()

    await act(async () => {
      claudeTuningBtn.click()
    })

    const flyout = document.body.querySelector('[data-acp-model-flyout="true"]') as HTMLElement
    expect(flyout).not.toBeNull()
    expect(flyout.textContent).toContain('Claude Opus 5.5')
    expect(flyout.textContent).toContain('思考强度')
    expect(flyout.textContent).toContain('极高')
    expect(flyout.textContent).toContain('xhigh')

    // Click "极高" (xhigh) in flyout -> atomically updates model AND thought_level, then closes
    const xhighBtn = Array.from(flyout.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('xhigh'),
    ) as HTMLButtonElement
    expect(xhighBtn).toBeDefined()

    await act(async () => {
      xhighBtn.click()
    })

    expect(updateSpy).toHaveBeenCalledWith('acp_antigravity_test', {
      model: 'claude-opus-5-5',
      thought_level: 'xhigh',
    })
    expect(document.body.querySelector('.acp-mp-panel')).toBeNull()
    expect(trigger.textContent).toContain('Claude Opus 5.5')
    expect(trigger.textContent).toContain('极高')
  })

  it('renders compact 5h/weekly quota strip and low-quota dot for Codex', async () => {
    const codexAgent: Agent = {
      id: 'acp_codex_quota_test',
      name: 'Codex',
      description: 'OpenAI 官方编码智能体',
      avatar: 'acp:codex',
      runtime: {
        type: 'acp',
        engine: 'codex',
        model: 'gpt-6.3-astra',
        thought_level: 'ultra',
      },
    }

    const codexOptions: acpApi.AcpRoleOptionsResponse = {
      ...MOCK_OPTIONS,
      agent_id: codexAgent.id,
      engine: {
        ...MOCK_OPTIONS.engine,
        id: 'codex',
        name: 'Codex',
        vendor: 'OpenAI',
        supports_multi_account: false,
      },
      runtime: {
        type: 'acp',
        engine: 'codex',
        model: 'gpt-6.3-astra',
        thought_level: 'ultra',
      },
      status: {
        ...MOCK_OPTIONS.status,
        engine_id: 'codex',
        account_label: 'codex-user@example.com',
        account_tier: 'ChatGPT Plus',
        quota_buckets: [
          {
            id: 'codex:primary',
            group: 'Codex',
            window: '5h',
            label: '5h 限额',
            remaining_percent: 10,
            reset_time: new Date(Date.now() + 90 * 60 * 1000).toISOString(),
          },
          {
            id: 'codex:secondary',
            group: 'Codex',
            window: 'weekly',
            label: '周限额',
            remaining_percent: 80,
            reset_time: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString(),
          },
        ],
        catalog: {
          ...MOCK_OPTIONS.status.catalog,
          current_model: 'gpt-6.3-astra',
          models: [{ value: 'gpt-6.3-astra', name: '6.3 Astra', description: '' }],
          thought_config_id: 'reasoning_effort',
          thought_levels: [{ value: 'ultra', name: 'Ultra', description: '' }],
        },
      },
    }

    vi.spyOn(acpApi, 'getAcpRoleOptions').mockResolvedValue(codexOptions)

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(<AcpRoleModelPicker agent={codexAgent} onOpenAcpSettings={() => {}} />)
    })

    const trigger = container.querySelector('.model-selector') as HTMLElement
    await act(async () => {
      trigger.click()
    })

    const strip = document.body.querySelector('[data-testid="acp-mp-quota-strip"]') as HTMLElement
    expect(strip).not.toBeNull()
    const cells = strip.querySelectorAll('.acp-mp-quota-cell')
    expect(cells.length).toBe(2)
    expect(cells[0].textContent).toContain('5h 限额')
    expect(cells[0].textContent).toContain('10%')
    expect(cells[0].textContent).toContain('后重置')
    expect(cells[1].textContent).toContain('周限额')
    expect(cells[1].textContent).toContain('80%')
    expect(cells[1].textContent).toContain('天')
    expect(cells[1].textContent).toContain('后重置')

    const panel = document.body.querySelector('.lr-model-panel.acp-mp-panel') as HTMLElement
    expect(panel.textContent).toContain('ChatGPT Plus')
    expect(panel.textContent).toContain('codex-user@example.com')

    // Low quota (< 15%) surfaces subtle dot on trigger pill
    const lowDot = container.querySelector('.acp-mp-low-quota-dot')
    expect(lowDot).not.toBeNull()
  })

  it('surfaces clickable verification action in picker and chat notice when verification_required is true', async () => {
    const verifyUrl = 'https://accounts.google.com/v3/signin/continue?plt=UI_TEST&scc=1'
    const openSpy = vi.spyOn(externalLinks, 'openExternal').mockResolvedValue(undefined)
    const verifyAgent: Agent = {
      ...AGY_AGENT,
      id: 'acp_antigravity_verify_test',
      name: 'Jeanq2026',
    }
    vi.spyOn(acpApi, 'getAcpRoleOptions').mockResolvedValue({
      ...MOCK_OPTIONS,
      agent_id: verifyAgent.id,
      status: {
        ...MOCK_OPTIONS.status,
        account_label: 'jeanq2026@gmail.com',
        account_tier: 'Antigravity Starter Quota',
        quota_buckets: [],
        verification_required: true,
        verification_message: 'Google 要求验证该账号身份，完成验证后刷新即可恢复额度显示与对话',
        verification_url: verifyUrl,
      },
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(
        <div>
          <AcpRoleModelPicker agent={verifyAgent} onOpenAcpSettings={() => {}} />
          <RuntimeNoticeBlock
            blockKey="v1"
            kind="acp_verification_required"
            content="Google 要求验证该 Antigravity 账号身份"
            payload={{ validation_url: verifyUrl }}
            variant="chat"
          />
          <RuntimeNoticeBlock
            blockKey="v2"
            kind="acp_verification_required"
            content="非法链接应被拦截"
            payload={{ validation_url: 'javascript:alert(1)' }}
            variant="collab"
          />
        </div>,
      )
    })

    // Trigger pill shows warning dot
    expect(container.querySelector('.acp-mp-low-quota-dot')).not.toBeNull()

    // Open picker → clickable verify button opens Google URL
    const trigger = container.querySelector('.model-selector') as HTMLElement
    await act(async () => {
      trigger.click()
    })
    const verifyBar = document.body.querySelector('[data-testid="acp-mp-verify-bar"]') as HTMLElement
    expect(verifyBar).not.toBeNull()
    const pickerVerifyBtn = verifyBar.querySelector('.acp-mp-verify-btn') as HTMLButtonElement
    expect(pickerVerifyBtn.textContent).toContain('前往验证')
    await act(async () => {
      pickerVerifyBtn.click()
    })
    expect(openSpy).toHaveBeenCalledWith(verifyUrl)

    // Chat RuntimeNoticeBlock renders clickable button for https URL and rejects javascript: URL
    const chatNoticeBtns = container.querySelectorAll('.chain-notice-action-btn.is-primary')
    expect(chatNoticeBtns.length).toBe(1)
    await act(async () => {
      ;(chatNoticeBtns[0] as HTMLButtonElement).click()
    })
    expect(openSpy).toHaveBeenCalledTimes(2)
  })

  it('switches isolated accounts inline and auto-launches login when adding a new account', async () => {
    const switchAgent: Agent = {
      ...AGY_AGENT,
      id: 'acp_antigravity_switch_test',
      name: 'Antigravity',
    }
    const accDefault: acpApi.AcpAccountRow = {
      id: 'default',
      engine_id: 'antigravity',
      label: '本机默认账号',
      is_default: true,
      created_at: '',
      profile_dir: null,
      role_count: 1,
      status: {
        ...MOCK_OPTIONS.status,
        account_label: 'main@gmail.com',
        account_tier: 'Google AI Pro',
      },
    }
    const accBackup: acpApi.AcpAccountRow = {
      id: 'acc_backup_1',
      engine_id: 'antigravity',
      label: '工作备用号',
      is_default: false,
      created_at: '2026-12-28',
      profile_dir: '/tmp/acc_backup_1',
      role_count: 0,
      status: {
        ...MOCK_OPTIONS.status,
        account_id: 'acc_backup_1',
        account_label: 'work@gmail.com',
        account_tier: 'Google AI Ultra',
      },
    }

    const optsDefault: acpApi.AcpRoleOptionsResponse = {
      ...MOCK_OPTIONS,
      agent_id: switchAgent.id,
      accounts: [accDefault, accBackup],
    }
    const optsBackup: acpApi.AcpRoleOptionsResponse = {
      ...optsDefault,
      account: {
        id: accBackup.id,
        engine_id: accBackup.engine_id,
        label: accBackup.label,
        is_default: false,
        created_at: accBackup.created_at,
        profile_dir: accBackup.profile_dir,
      },
      runtime: {
        ...optsDefault.runtime,
        account_id: accBackup.id,
      },
      status: accBackup.status,
    }

    const getOptsSpy = vi.spyOn(acpApi, 'getAcpRoleOptions')
      .mockResolvedValueOnce(optsDefault)
      .mockResolvedValueOnce(optsBackup)
      .mockResolvedValueOnce(optsBackup)
    const updateSpy = vi.spyOn(acpApi, 'updateAcpRole').mockResolvedValue({
      role: {
        id: switchAgent.id,
        name: switchAgent.name,
        description: switchAgent.description,
        avatar: switchAgent.avatar,
        runtime: { ...optsBackup.runtime },
      },
    })
    const createAccSpy = vi.spyOn(acpApi, 'createAcpAccount').mockResolvedValue({
      account: {
        id: 'acc_new_2',
        engine_id: 'antigravity',
        label: '新账号',
        is_default: false,
        created_at: '2026-12-29',
        profile_dir: '/tmp/acc_new_2',
      },
      engine: {} as acpApi.AcpEngineRow,
    })
    const loginAccSpy = vi.spyOn(acpApi, 'launchAcpAccountLogin').mockResolvedValue({
      launched: true,
      engine_id: 'antigravity',
      account_id: 'acc_new_2',
      command: 'agy acp --login',
      hint: '',
    })

    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    await act(async () => {
      root.render(<AcpRoleModelPicker agent={switchAgent} onOpenAcpSettings={() => {}} />)
    })

    const trigger = container.querySelector('.model-selector') as HTMLElement
    await act(async () => {
      trigger.click()
    })

    // Click account trigger in footer -> opens inline account switcher
    const accTrigger = document.body.querySelector('[data-testid="acp-mp-account-trigger"]') as HTMLButtonElement
    expect(accTrigger).not.toBeNull()
    await act(async () => {
      accTrigger.click()
    })

    const drawer = document.body.querySelector('[data-testid="acp-mp-account-drawer"]') as HTMLElement
    expect(drawer).not.toBeNull()
    expect(drawer.textContent).toContain('本机默认账号')
    expect(drawer.textContent).toContain('工作备用号')

    // Click backup account row -> persists account_id switch and updates trigger badge
    const backupRow = drawer.querySelector('[data-testid="acp-mp-account-row-acc_backup_1"]') as HTMLElement
    await act(async () => {
      backupRow.click()
    })
    expect(updateSpy).toHaveBeenCalledWith(switchAgent.id, { account_id: 'acc_backup_1' })
    expect(trigger.textContent).toContain('工作备用号')

    // Re-open account drawer and add a new isolated account -> auto-launches login terminal
    const accTrigger2 = document.body.querySelector('[data-testid="acp-mp-account-trigger"]') as HTMLButtonElement
    await act(async () => {
      accTrigger2.click()
    })
    const addBtn = document.body.querySelector('[data-testid="acp-mp-add-account-btn"]') as HTMLButtonElement
    await act(async () => {
      addBtn.click()
    })
    const input = document.body.querySelector('.acp-mp-account-add-input') as HTMLInputElement
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
    await act(async () => {
      nativeSetter?.call(input, '新账号')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const submitBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('创建并登录'),
    ) as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })
    expect(createAccSpy).toHaveBeenCalledWith('antigravity', '新账号')
    expect(loginAccSpy).toHaveBeenCalledWith('antigravity', 'acc_new_2')
    expect(getOptsSpy).toHaveBeenCalledTimes(3)
  })
})
