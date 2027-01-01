/**
 * Marketplace 订阅 URL 编辑器（M4.4）。
 *
 * 用户在这里加 URL，每个 URL 期望返回我们 catalog schema 的 JSON。
 * 改完即时 PUT 到后端 /api/mcp/marketplaces。
 */

import { useEffect, useState } from 'react'
import { Loader2, Plus, RefreshCw, Trash2 } from 'lucide-react'
import { getMarketplaces, setMarketplaces } from '../../../api/mcp'
import { useI18n } from '../../../i18n'

interface Props {
  /** registry tab 内嵌时按这个回调通知父刷 catalog */
  onCatalogChanged?: () => void
}

export default function MarketplaceSettings({ onCatalogChanged }: Props) {
  const { t } = useI18n()
  const [urls, setUrls] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      setUrls(await getMarketplaces())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const persist = async (next: string[]) => {
    setSaving(true)
    setError(null)
    try {
      const saved = await setMarketplaces(next)
      setUrls(saved)
      onCatalogChanged?.()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  const handleAdd = async () => {
    const u = draft.trim()
    if (!u) return
    if (!/^https?:\/\//.test(u)) {
      setError(t('settingsCore.mcp.mktErrProtocol'))
      return
    }
    if (urls.includes(u)) {
      setError(t('settingsCore.mcp.mktErrDuplicate'))
      return
    }
    const next = [...urls, u]
    setDraft('')
    await persist(next)
  }

  const handleRemove = async (u: string) => {
    await persist(urls.filter((x) => x !== u))
  }

  return (
    <div className="mcp-marketplace-settings">
      <div className="mcp-marketplace-head">
        <h4>{t('settingsCore.mcp.mktTitle')}</h4>
        {onCatalogChanged ? (
          <button
            type="button"
            className="mcp-link-btn"
            onClick={() => onCatalogChanged()}
          >
            <RefreshCw size={12} /> {t('settingsCore.mcp.mktRefresh')}
          </button>
        ) : null}
      </div>
      <p className="mcp-marketplace-hint">
        {t('settingsCore.mcp.mktHint')}
      </p>

      <div className="mcp-marketplace-add">
        <input
          type="url"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="https://example.com/mcp-catalog.json"
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void handleAdd()
            }
          }}
        />
        <button
          type="button"
          className="mcp-btn mcp-btn-primary"
          disabled={saving || !draft.trim()}
          onClick={() => void handleAdd()}
        >
          <Plus size={14} /> {t('settingsCore.mcp.mktAddBtn')}
        </button>
      </div>

      {error ? <div className="mcp-error-banner">{error}</div> : null}

      {loading && urls.length === 0 ? (
        <div className="mcp-marketplace-empty">
          <Loader2 size={14} className="mcp-spin" /> {t('settingsCore.mcp.mktLoading')}
        </div>
      ) : urls.length === 0 ? (
        <p className="mcp-marketplace-empty">
          {t('settingsCore.mcp.mktEmpty')}
        </p>
      ) : (
        <ul className="mcp-marketplace-list">
          {urls.map((u) => (
            <li key={u}>
              <code>{u}</code>
              <button
                type="button"
                className="mcp-icon-btn mcp-icon-btn-danger"
                onClick={() => void handleRemove(u)}
                disabled={saving}
                title={t('settingsCore.mcp.mktRemoveTitle')}
              >
                <Trash2 size={14} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
