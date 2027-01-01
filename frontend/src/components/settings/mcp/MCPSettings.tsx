/**
 * MCP 子系统设置主页。
 *
 * 设计文档：docs/MCP_DESIGN.md
 * 组件分工：
 *   - McpServersList: 已添加 server 列表（状态 + 启停 + 重启 + 删除）
 *   - ServerRegistrySpotlight: 从内置目录挑 server 一键添加
 *   - AddMcpServerModal: 自定义 server 配置表单（当 registry 里没有时用）
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Compass,
  Download,
  Loader2,
  Plus,
  RefreshCw,
  Wrench,
} from 'lucide-react'
import './MCPSettings.css'
import McpIcon from '../../icons/McpIcon'
import {
  addServer,
  deleteServer,
  getRegistry,
  installMcpb,
  listServers,
  reauthServer,
  restartServer,
  toggleServer,
  type MCPCatalogEntry,
  type MCPServerConfig,
  type MCPServerListItem,
} from '../../../api/mcp'
import ServerRegistrySpotlight from './ServerRegistrySpotlight'
import AddMcpServerModal from './AddMcpServerModal'
import McpServersList from './McpServersList'
import { buildCatalogIconMap } from './McpServerIcon'
import { useMcpEvents } from './useMcpEvents'
import ElicitationDialog, { type ElicitationRequest } from './ElicitationDialog'
import MarketplaceSettings from './MarketplaceSettings'
import { useI18n } from '../../../i18n'

type Tab = 'installed' | 'catalog'

export default function MCPSettings() {
  const { t } = useI18n()
  const [tab, setTab] = useState<Tab>('installed')
  const [servers, setServers] = useState<MCPServerListItem[]>([])
  const [catalog, setCatalog] = useState<MCPCatalogEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [spotlightEntry, setSpotlightEntry] = useState<MCPCatalogEntry | null>(null)
  const [pendingElicit, setPendingElicit] = useState<ElicitationRequest | null>(null)
  const [customOpen, setCustomOpen] = useState(false)
  const [installing, setInstalling] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [srv, reg] = await Promise.all([listServers(), getRegistry()])
      setServers(srv)
      setCatalog(reg)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // M2: SSE 状态广播替代轮询。事件触发时刷一次完整 list（事件携带 state，但 tools/config
  // 仍要从 list 拿；做一次 fetch 比维护增量补丁简单且不易撕裂）。
  // 浏览器自动重连 + ring buffer 续传，丢事件时下次 mount 也能复原。
  useMcpEvents({
    onEvent: (evt) => {
      if (evt.type === 'mcp.server.status' || evt.type === 'mcp.tools.changed') {
        void listServers()
          .then(setServers)
          .catch(() => undefined)
      } else if (evt.type === 'mcp.oauth.needed' && typeof evt.authorize_url === 'string') {
        // 后端已经 webbrowser.open 了；这里只是给用户一个回灌提示
        console.info('[MCP] oauth needed for', evt.server_id, '→', evt.authorize_url)
      } else if (
        evt.type === 'mcp.elicitation.request' &&
        typeof evt.request_id === 'string' &&
        typeof evt.server_id === 'string'
      ) {
        setPendingElicit({
          server_id: evt.server_id,
          request_id: evt.request_id,
          params: (evt.params as ElicitationRequest['params']) ?? {},
        })
      }
    },
  })

  const installedNames = useMemo(
    () => new Set(servers.map((s) => s.server_id)),
    [servers],
  )

  const catalogIconMap = useMemo(() => buildCatalogIconMap(catalog), [catalog])

  const handleCatalogPick = (entry: MCPCatalogEntry) => {
    setSpotlightEntry(entry)
  }

  const handleConfirmAdd = async (serverId: string, config: MCPServerConfig) => {
    await addServer(serverId, config)
    setSpotlightEntry(null)
    setCustomOpen(false)
    setTab('installed')
    await refresh()
  }

  const handleToggle = async (serverId: string, enabled: boolean) => {
    await toggleServer(serverId, enabled)
    await refresh()
  }

  const handleRestart = async (serverId: string) => {
    await restartServer(serverId)
    await refresh()
  }

  const handleDelete = async (serverId: string) => {
    await deleteServer(serverId)
    await refresh()
  }

  const handleReauth = async (serverId: string) => {
    await reauthServer(serverId)
    await refresh()
  }

  const handleInstallMcpb = async (file: File) => {
    setInstalling(true)
    setError(null)
    try {
      await installMcpb(file)
      setTab('installed')
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setInstalling(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const telemetry = useMemo(() => {
    let running = 0
    let tools = 0
    let issues = 0
    for (const item of servers) {
      if (item.status.state === 'running') running += 1
      if (
        item.status.state === 'degraded' ||
        item.status.state === 'needs_oauth' ||
        item.status.state === 'needs_reauth'
      ) {
        issues += 1
      }
      tools += item.tools.length
    }
    return { running, total: servers.length, tools, issues }
  }, [servers])

  return (
    <div className="mcp-settings">
      <header className="mcp-hero">
        <div className="mcp-hero-top">
          <div className="mcp-hero-identity">
            <div className="mcp-hero-emblem" aria-hidden="true">
              <McpIcon size={19} />
            </div>
            <h2 className="mcp-hero-title">MCP</h2>
          </div>

          <div className="mcp-hero-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept=".mcpb,.dxt,application/zip"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void handleInstallMcpb(f)
              }}
            />
            <button
              type="button"
              className="mcp-btn mcp-btn-secondary"
              onClick={() => fileInputRef.current?.click()}
              title={t('settingsCore.mcp.installBundleTitle')}
              disabled={installing}
            >
              {installing ? <Loader2 size={14} className="mcp-spin" /> : <Download size={14} />}
              <span>{installing ? t('settingsCore.mcp.installing') : t('settingsCore.mcp.installBundleBtn')}</span>
            </button>
            <button
              type="button"
              className="mcp-btn mcp-btn-primary"
              onClick={() => setCustomOpen(true)}
              title={t('settingsCore.mcp.addServerTitle')}
            >
              <Plus size={14} strokeWidth={2.2} />
              <span>{t('settingsCore.mcp.addServerBtn')}</span>
            </button>
            <button
              type="button"
              className="mcp-btn mcp-btn-icon"
              onClick={() => void refresh()}
              title={t('settingsCore.mcp.refreshStatusTitle')}
              aria-label={t('settingsCore.mcp.refreshStatusTitle')}
            >
              {loading ? <Loader2 size={14} className="mcp-spin" /> : <RefreshCw size={14} />}
            </button>
          </div>
        </div>

        <p className="mcp-hero-subtitle">
          {t('settingsCore.mcp.subtitle')}
        </p>

        <div className="mcp-toolbar">
          <nav className="mcp-segmented" role="tablist" aria-label={t('settingsCore.mcp.viewSwitchAria')}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'installed'}
              className={`mcp-seg-btn ${tab === 'installed' ? 'active' : ''}`}
              onClick={() => setTab('installed')}
            >
              <span>{t('settingsCore.mcp.tabInstalled')}</span>
              <span className="mcp-seg-count">{servers.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'catalog'}
              className={`mcp-seg-btn ${tab === 'catalog' ? 'active' : ''}`}
              onClick={() => setTab('catalog')}
            >
              <Compass size={13.5} />
              <span>{t('settingsCore.mcp.tabCatalog')}</span>
            </button>
          </nav>

          {telemetry.total > 0 ? (
            <div className="mcp-telemetry" aria-label={t('settingsCore.mcp.telemetryAria')}>
              <span className="mcp-telemetry-item">
                <span
                  className={`mcp-dot ${
                    telemetry.running > 0 ? 'mcp-dot-running' : 'mcp-dot-idle'
                  }`}
                />
                <span>
                  <strong className="mcp-telemetry-num">
                    {telemetry.running}/{telemetry.total}
                  </strong>{' '}
                  {t('settingsCore.mcp.statRunning')}
                </span>
              </span>
              <span className="mcp-telemetry-sep" aria-hidden="true" />
              <span className="mcp-telemetry-item">
                <Wrench size={12} />
                <span>
                  <strong className="mcp-telemetry-num">{telemetry.tools}</strong> {t('settingsCore.mcp.statToolsUnit')}
                </span>
              </span>
              {telemetry.issues > 0 ? (
                <>
                  <span className="mcp-telemetry-sep" aria-hidden="true" />
                  <span className="mcp-telemetry-item is-warn">
                    <AlertTriangle size={12} />
                    <span>
                      <strong className="mcp-telemetry-num">{telemetry.issues}</strong> {t('settingsCore.mcp.statIssues')}
                    </span>
                  </span>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </header>

      {error ? (
        <div className="mcp-error-banner" role="alert">
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{error}</span>
        </div>
      ) : null}

      <div className="mcp-body">
        {tab === 'installed' ? (
          <McpServersList
            servers={servers}
            catalogIconMap={catalogIconMap}
            loading={loading}
            onToggle={handleToggle}
            onRestart={handleRestart}
            onDelete={handleDelete}
            onReauth={handleReauth}
            onPickFromCatalog={() => setTab('catalog')}
          />
        ) : (
          <div className="mcp-catalog-view">
            <ServerRegistrySpotlight
              entries={catalog}
              installed={installedNames}
              onPick={handleCatalogPick}
            />
            <MarketplaceSettings onCatalogChanged={() => void refresh()} />
          </div>
        )}
      </div>

      {spotlightEntry ? (
        <AddMcpServerModal
          title={t('settingsCore.mcp.addModalTitle', { title: spotlightEntry.title })}
          initialServerId={spotlightEntry.name}
          initialConfig={buildConfigFromEntry(spotlightEntry)}
          requiresToken={spotlightEntry.requires_token}
          onCancel={() => setSpotlightEntry(null)}
          onConfirm={handleConfirmAdd}
        />
      ) : null}

      {customOpen ? (
        <AddMcpServerModal
          title={t('settingsCore.mcp.customModalTitle')}
          initialServerId=""
          initialConfig={buildConfigFromEntry(null)}
          requiresToken={false}
          onCancel={() => setCustomOpen(false)}
          onConfirm={handleConfirmAdd}
        />
      ) : null}

      {pendingElicit ? (
        <ElicitationDialog
          request={pendingElicit}
          onClose={() => setPendingElicit(null)}
        />
      ) : null}
    </div>
  )
}

// ── helpers ──────────────────────────────────────────────────────────────
function buildConfigFromEntry(entry: MCPCatalogEntry | null): MCPServerConfig {
  const cfg = (entry?.configuration ?? {}) as Record<string, unknown>
  return {
    command: (cfg.command as string) ?? null,
    args: Array.isArray(cfg.args) ? ((cfg.args as string[]) ?? []) : [],
    env: (cfg.env as Record<string, string>) ?? {},
    url: (cfg.url as string) ?? null,
    headers: (cfg.headers as Record<string, string>) ?? {},
    transport: null,
    enabled: true,
    timeout: 120,
    connect_timeout: 60,
    description: entry?.description ?? '',
    cwd: null,
    agents: ['*'],
    concurrency_class: 'read',
    sampling: { enabled: false, allowed_models: [], max_tokens_cap: 4096, max_rpm: 10 },
    elicitation: { enabled: true, timeout_seconds: 60 },
  }
}
