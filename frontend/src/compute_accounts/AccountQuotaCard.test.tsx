// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import AccountQuotaCard from './AccountQuotaCard'
import type { AccountQuotaResult } from './types'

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

const mockGetAccountQuota = vi.fn<
  (providerId: string, accountId?: string, forceRefresh?: boolean) => Promise<AccountQuotaResult>
>()

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>()
  return {
    ...actual,
    getAccountQuota: (providerId: string, accountId?: string, forceRefresh?: boolean) =>
      mockGetAccountQuota(providerId, accountId, forceRefresh),
  }
})

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  memStorage.clear()
  vi.clearAllMocks()
})

describe('AccountQuotaCard', () => {
  it('makes zero network requests on mount for multiple accounts and queries only when clicked', async () => {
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
          <AccountQuotaCard providerId="google" accountId="acc_1" accountEmail="one@gmail.com" />
          <AccountQuotaCard providerId="google" accountId="acc_2" accountEmail="two@gmail.com" />
        </div>,
      )
    })

    // 打开面板挂载多个账号卡片时，绝对不能自动发起任何配额查询请求
    expect(mockGetAccountQuota).not.toHaveBeenCalled()

    mockGetAccountQuota.mockResolvedValueOnce({
      ok: true,
      cached: false,
      fetched_at: Math.floor(Date.now() / 1000),
      gemini: { five_hour: { bucket_id: 'g5', display_name: '5h', window: '5h', remaining_fraction: 0.9, percentage: 90, reset_time: '', reset_in: '4h', reset_formatted: '' } },
      claude: { five_hour: { bucket_id: 'c5', display_name: '5h', window: '5h', remaining_fraction: 1, percentage: 100, reset_time: '', reset_in: '5h', reset_formatted: '' } },
    })

    const buttons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('查询配额'),
    )
    expect(buttons).toHaveLength(2)

    await act(async () => {
      buttons[0].click()
    })

    expect(mockGetAccountQuota).toHaveBeenCalledTimes(1)
    expect(mockGetAccountQuota).toHaveBeenCalledWith('google', 'acc_1', false)
    expect(container.textContent).toContain('90%')
  })

  it('displays persisted initialQuota without network calls and blocks disabled accounts', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    dispose = () => {
      act(() => root.unmount())
      container.remove()
    }

    const persisted: AccountQuotaResult = {
      ok: true,
      fetched_at: 1730000000,
      gemini: {
        five_hour: {
          bucket_id: 'g5',
          display_name: '5h',
          window: '5h',
          remaining_fraction: 0.75,
          percentage: 75,
          reset_time: '',
          reset_in: '3h',
          reset_formatted: '11/01 12:00',
        },
      },
    }

    await act(async () => {
      root.render(
        <div>
          <AccountQuotaCard
            providerId="google"
            accountId="acc_cached"
            initialQuota={persisted}
          />
          <AccountQuotaCard
            providerId="google"
            accountId="acc_disabled"
            disabled
            disabledReason="TOS_VIOLATION"
            authError="该账号已被停用"
          />
        </div>,
      )
    })

    expect(mockGetAccountQuota).not.toHaveBeenCalled()
    expect(container.textContent).toContain('75%')
    expect(container.textContent).toContain('该账号已被停用')

    const skippedBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已跳过'),
    )
    expect(skippedBtn).toBeDefined()
    expect(skippedBtn?.disabled).toBe(true)

    await act(async () => {
      skippedBtn?.click()
    })
    expect(mockGetAccountQuota).not.toHaveBeenCalled()
  })
})
