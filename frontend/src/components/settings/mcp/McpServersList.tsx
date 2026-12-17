import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  Compass,
  KeyRound,
  Loader2,
  Plug,
  RotateCw,
  Search,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import type { MCPServerListItem, MCPServerState } from '../../../api/mcp'
import { useConfirmDialog } from '../../ConfirmDialog'
import McpServerIcon from './McpServerIcon'

interface Props {
  servers: MCPServerListItem[]
  catalogIconMap: Map<string, string>
  loading: boolean
  onToggle: (serverId: string, enabled: boolean) => Promise<void>
  onRestart: (serverId: string) => Promise<void>
  onDelete: (serverId: string) => Promise<void>
  onReauth: (serverId: string) => Promise<void>
  onPickFromCatalog: () => void
}

export default function McpServersList({
  servers,
  catalogIconMap,
  loading,
  onToggle,
  onRestart,
  onDelete,
  onReauth,
  onPickFromCatalog,
}: Props) {
  if (loading && servers.length === 0) {
    return (
      <div className="mcp-skeleton-list" aria-busy="true" aria-label="加载 MCP 服务列表">
        {[0, 1, 2].map((idx) => (
          <div key={idx} className="mcp-skeleton-card" />
        ))}
      </div>
    )
  }

  if (servers.length === 0) {
    return (
      <div className="mcp-empty-card">
        <div className="mcp-empty-icon" aria-hidden="true">
          <Plug size={20} strokeWidth={1.7} />
        </div>
        <h3 className="mcp-empty-title">尚未接入 MCP 服务</h3>
        <p className="mcp-empty-sub">
          从发现市场一键安装精选服务，或手动添加自定义 stdio / HTTP MCP Server，扩展角色的工具能力。
        </p>
        <button type="button" className="mcp-btn mcp-btn-primary" onClick={onPickFromCatalog}>
          <Compass size={14} />
          <span>浏览发现市场</span>
        </button>
      </div>
    )
  }

  return (
    <ul className="mcp-server-list">
      {servers.map((item) => (
        <ServerCard
          key={item.server_id}
          item={item}
          iconUrl={catalogIconMap.get(item.server_id.trim().toLowerCase())}
          onToggle={onToggle}
          onRestart={onRestart}
          onDelete={onDelete}
          onReauth={onReauth}
        />
      ))}
    </ul>
  )
}

interface CardProps {
  item: MCPServerListItem
  iconUrl?: string
  onToggle: (serverId: string, enabled: boolean) => Promise<void>
  onRestart: (serverId: string) => Promise<void>
  onDelete: (serverId: string) => Promise<void>
  onReauth: (serverId: string) => Promise<void>
}

function ServerCard({ item, iconUrl, onToggle, onRestart, onDelete, onReauth }: CardProps) {
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [toolFilter, setToolFilter] = useState('')
  const { config, status, tools } = item
  // Tauri webview 不支持 window.confirm
  const { confirm: askConfirm, dialog: confirmDialog } = useConfirmDialog()

  const runBusy = async (fn: () => Promise<void>) => {
    setBusy(true)
    try {
      await fn()
    } finally {
      setBusy(false)
    }
  }

  const filteredTools = useMemo(() => {
    const q = toolFilter.trim().toLowerCase()
    if (!q) return tools
    return tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.qualified_name.toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q),
    )
  }, [tools, toolFilter])

  const effectiveState: MCPServerState | 'disabled' = !config.enabled
    ? 'disabled'
    : status.state

  const transportLabel = config.url ? 'HTTP' : config.command ?? 'stdio'
  const commandPreview = config.url
    ? config.url
    : [config.command, ...(config.args ?? [])].filter(Boolean).join(' ')

  const isAgentScoped =
    Array.isArray(config.agents) &&
    config.agents.length > 0 &&
    !config.agents.includes('*')

  const needsAuth = status.state === 'needs_oauth' || status.state === 'needs_reauth'

  return (
    <li
      className={`mcp-server-card ${expanded ? 'is-expanded' : ''} ${
        !config.enabled ? 'is-disabled' : ''
      }`}
    >
      <div className="mcp-card-main">
        <div
          className="mcp-card-left"
          onClick={() => setExpanded((v) => !v)}
          role="button"
          tabIndex={0}
          aria-expanded={expanded}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              setExpanded((v) => !v)
            }
          }}
        >
          <McpServerIcon
            iconUrl={iconUrl}
            serverId={item.server_id}
            config={config}
            size="md"
          />

          <div className="mcp-card-content">
            <div className="mcp-card-headline">
              <span className="mcp-server-name">{item.server_id}</span>
              <StatePill state={effectiveState} />
              <span className="mcp-transport-chip">{transportLabel}</span>
              {isAgentScoped ? (
                <span className="mcp-scope-chip">
                  仅限 {config.agents.length} 角色
                </span>
              ) : null}
            </div>

            {config.description ? (
              <p className="mcp-card-desc">{config.description}</p>
            ) : null}

            {status.error ? (
              <div className="mcp-card-error" role="alert">
                <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>{status.error}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="mcp-card-controls">
          {needsAuth ? (
            <button
              type="button"
              className="mcp-reauth-btn"
              disabled={busy}
              onClick={() => void runBusy(() => onReauth(item.server_id))}
              title="前往 OAuth 授权"
            >
              <KeyRound size={12.5} />
              <span>去授权</span>
            </button>
          ) : null}

          <button
            type="button"
            className={`mcp-tools-trigger ${expanded ? 'is-open' : ''}`}
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? '收起工具列表' : '查看已暴露的工具'}
            aria-expanded={expanded}
          >
            <Wrench size={12} />
            <span>{tools.length} 工具</span>
            <ChevronDown size={13} className="mcp-tools-chevron" />
          </button>

          <span className="mcp-controls-sep" aria-hidden="true" />

          <button
            type="button"
            role="switch"
            aria-checked={Boolean(config.enabled)}
            aria-label={config.enabled ? `禁用 ${item.server_id}` : `启用 ${item.server_id}`}
            className={`mcp-switch ${config.enabled ? 'is-on' : ''}`}
            disabled={busy}
            onClick={() => void runBusy(() => onToggle(item.server_id, !config.enabled))}
            title={config.enabled ? '点击禁用' : '点击启用'}
          >
            <span className="mcp-switch-thumb" />
          </button>

          <button
            type="button"
            className="mcp-icon-btn"
            disabled={busy || !config.enabled}
            onClick={() => void runBusy(() => onRestart(item.server_id))}
            title="重启服务"
            aria-label={`重启 ${item.server_id}`}
          >
            {busy ? <Loader2 size={14} className="mcp-spin" /> : <RotateCw size={14} />}
          </button>

          <button
            type="button"
            className="mcp-icon-btn mcp-icon-btn-danger"
            disabled={busy}
            onClick={async () => {
              const ok = await askConfirm(
                '删除 MCP server',
                `删除 MCP server 「${item.server_id}」？`,
                'danger',
                '删除',
              )
              if (ok) {
                void runBusy(() => onDelete(item.server_id))
              }
            }}
            title="删除服务"
            aria-label={`删除 ${item.server_id}`}
          >
            <Trash2 size={14} />
          </button>
        </div>
      </div>

      {expanded ? (
        <div className="mcp-card-drawer">
          <div className="mcp-drawer-meta">
            {commandPreview ? (
              <div className="mcp-drawer-cmd" title={commandPreview}>
                <Terminal size={12} style={{ flexShrink: 0, opacity: 0.65 }} />
                <code>{commandPreview}</code>
              </div>
            ) : (
              <div />
            )}

            {tools.length > 6 ? (
              <div className="mcp-drawer-search">
                <Search size={12.5} className="mcp-drawer-search-icon" />
                <input
                  type="text"
                  value={toolFilter}
                  onChange={(e) => setToolFilter(e.target.value)}
                  placeholder={`筛选 ${tools.length} 个工具…`}
                />
                {toolFilter ? (
                  <button
                    type="button"
                    className="mcp-drawer-search-clear"
                    onClick={() => setToolFilter('')}
                    aria-label="清空筛选"
                  >
                    <X size={11.5} />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          {tools.length === 0 ? (
            <p className="mcp-drawer-empty">此服务目前未暴露任何工具。</p>
          ) : filteredTools.length === 0 ? (
            <p className="mcp-drawer-empty">未找到匹配「{toolFilter}」的工具。</p>
          ) : (
            <ul className="mcp-tool-grid">
              {filteredTools.map((t) => (
                <li key={t.qualified_name} className="mcp-tool-item">
                  <span className="mcp-tool-name" title={t.qualified_name}>
                    {t.name}
                  </span>
                  {t.description ? (
                    <p className="mcp-tool-desc" title={t.description}>
                      {t.description}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
      {confirmDialog}
    </li>
  )
}

type StateTone = 'running' | 'starting' | 'warn' | 'error' | 'idle'

const STATE_META: Record<
  MCPServerState | 'disabled',
  { label: string; tone: StateTone; spinning?: boolean }
> = {
  running: { label: '运行中', tone: 'running' },
  starting: { label: '启动中', tone: 'starting', spinning: true },
  stopping: { label: '停止中', tone: 'starting', spinning: true },
  idle: { label: '待机', tone: 'idle' },
  disabled: { label: '已禁用', tone: 'idle' },
  degraded: { label: '异常', tone: 'error' },
  needs_oauth: { label: '待授权', tone: 'warn' },
  needs_reauth: { label: '需重授权', tone: 'warn' },
}

function StatePill({ state }: { state: MCPServerState | 'disabled' }) {
  const entry = STATE_META[state] ?? { label: state, tone: 'idle' as StateTone }
  return (
    <span className={`mcp-state-pill tone-${entry.tone}`}>
      {entry.spinning ? (
        <Loader2 size={10.5} className="mcp-spin" />
      ) : (
        <span className={`mcp-dot mcp-dot-${entry.tone}`} />
      )}
      <span>{entry.label}</span>
    </span>
  )
}
