/**
 * 内置目录 spotlight：搜索 + tag 过滤 + 卡片点击添加。
 */

import { useMemo, useState } from 'react'
import { CheckCircle2, KeyRound, Plus, Search, X } from 'lucide-react'
import type { MCPCatalogEntry } from '../../../api/mcp'
import McpServerIcon from './McpServerIcon'
import { useI18n } from '../../../i18n'

interface Props {
  entries: MCPCatalogEntry[]
  installed: Set<string>
  onPick: (entry: MCPCatalogEntry) => void
}

export default function ServerRegistrySpotlight({ entries, installed, onPick }: Props) {
  const { t: tr } = useI18n()
  const [q, setQ] = useState('')
  const [activeTag, setActiveTag] = useState<string | null>(null)

  const allTags = useMemo(() => {
    const set = new Set<string>()
    for (const e of entries) for (const t of e.tags) set.add(t)
    return Array.from(set).sort()
  }, [entries])

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase()
    return entries.filter((e) => {
      if (activeTag && !e.tags.includes(activeTag)) return false
      if (!needle) return true
      return (
        e.name.toLowerCase().includes(needle) ||
        e.title.toLowerCase().includes(needle) ||
        e.description.toLowerCase().includes(needle)
      )
    })
  }, [entries, q, activeTag])

  return (
    <div className="mcp-spotlight">
      <div className="mcp-spotlight-bar">
        <div className="mcp-search">
          <Search size={15} />
          <input
            type="text"
            placeholder={tr('settingsCore.mcp.spotlightSearchPlaceholder')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button
              type="button"
              className="mcp-search-clear"
              onClick={() => setQ('')}
              aria-label={tr('settingsCore.common.clearSearch')}
            >
              <X size={13} />
            </button>
          ) : null}
        </div>

        {allTags.length > 0 ? (
          <div className="mcp-tag-row">
            <button
              type="button"
              className={`mcp-tag-chip ${activeTag === null ? 'active' : ''}`}
              onClick={() => setActiveTag(null)}
            >
              {tr('settingsCore.common.all')}
            </button>
            {allTags.map((tag) => (
              <button
                key={tag}
                type="button"
                className={`mcp-tag-chip ${activeTag === tag ? 'active' : ''}`}
                onClick={() => setActiveTag(activeTag === tag ? null : tag)}
              >
                {tag}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {filtered.length === 0 ? (
        <p className="mcp-empty-hint">{tr('settingsCore.mcp.spotlightEmpty')}</p>
      ) : (
        <ul className="mcp-catalog-grid">
          {filtered.map((entry) => {
            const isInstalled = installed.has(entry.name)
            return (
              <li key={entry.name}>
                <button
                  type="button"
                  className={`mcp-catalog-card ${isInstalled ? 'is-installed' : ''}`}
                  disabled={isInstalled}
                  onClick={() => onPick(entry)}
                >
                  <div className="mcp-catalog-card-top">
                    <McpServerIcon
                      iconUrl={entry.icon}
                      monogramTitle={entry.title}
                      size="sm"
                    />
                    <h4 className="mcp-catalog-name">{entry.title}</h4>
                    {isInstalled ? (
                      <span className="mcp-catalog-installed">
                        <CheckCircle2 size={11.5} /> {tr('settingsCore.mcp.tabInstalled')}
                      </span>
                    ) : entry.requires_token ? (
                      <span
                        className="mcp-catalog-token"
                        title={tr('settingsCore.mcp.spotlightRequiresTokenTitle')}
                      >
                        <KeyRound size={11.5} /> {tr('settingsCore.mcp.spotlightRequiresToken')}
                      </span>
                    ) : (
                      <span className="mcp-catalog-add-hint">
                        <Plus size={12} /> {tr('settingsCore.mcp.mktAddBtn')}
                      </span>
                    )}
                  </div>

                  <p className="mcp-catalog-desc">{entry.description}</p>

                  {entry.tags.length > 0 ? (
                    <div className="mcp-catalog-tags">
                      {entry.tags.map((t) => (
                        <span key={t} className="mcp-catalog-tag">
                          {t}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
