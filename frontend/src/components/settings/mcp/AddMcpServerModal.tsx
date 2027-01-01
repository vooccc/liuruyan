/**
 * 添加/编辑 MCP server 的配置表单。
 *
 * 字段覆盖 M1 必要项：server_id、transport、command/args/url/headers、env、enabled、timeout、agents。
 * 高级字段（sampling / elicitation / oauth）留 M2+ 展开。
 */

import { useEffect, useMemo, useState } from 'react'
import { X } from 'lucide-react'
import { getAgents } from '../../../api/chat'
import type { MCPServerConfig } from '../../../api/mcp'
import { useI18n } from '../../../i18n'

interface Props {
  title: string
  initialServerId: string
  initialConfig: MCPServerConfig
  requiresToken: boolean
  onCancel: () => void
  onConfirm: (serverId: string, config: MCPServerConfig) => Promise<void>
}

type TransportKind = 'stdio' | 'streamable_http'

export default function AddMcpServerModal({
  title,
  initialServerId,
  initialConfig,
  requiresToken,
  onCancel,
  onConfirm,
}: Props) {
  const { t } = useI18n()
  const [serverId, setServerId] = useState(initialServerId)
  const [transport, setTransport] = useState<TransportKind>(
    initialConfig.url ? 'streamable_http' : 'stdio',
  )
  const [command, setCommand] = useState(initialConfig.command ?? '')
  const [argsText, setArgsText] = useState((initialConfig.args ?? []).join('\n'))
  const [url, setUrl] = useState(initialConfig.url ?? '')
  const [envRows, setEnvRows] = useState<Array<[string, string]>>(
    Object.entries(initialConfig.env ?? {}),
  )
  const [headersRows, setHeadersRows] = useState<Array<[string, string]>>(
    Object.entries(initialConfig.headers ?? {}),
  )
  const [description, setDescription] = useState(initialConfig.description ?? '')
  const [timeout, setTimeout] = useState(initialConfig.timeout)
  const [connectTimeout, setConnectTimeout] = useState(initialConfig.connect_timeout)
  // M3: 角色级权限——'*' 表示所有角色，否则按 agent_id 白名单
  const [agents, setAgents] = useState<string[]>(
    initialConfig.agents && initialConfig.agents.length > 0 ? initialConfig.agents : ['*'],
  )
  const allAgents = useMemo(() => getAgents(), [])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const isWildcard = agents.includes('*')
  const toggleAgent = (id: string) => {
    setAgents((prev) => {
      if (id === '*') return ['*']
      const filtered = prev.filter((x) => x !== '*')
      if (filtered.includes(id)) {
        const next = filtered.filter((x) => x !== id)
        // 全部取消勾选 → 回退 wildcard 防止误锁
        return next.length === 0 ? ['*'] : next
      }
      return [...filtered, id]
    })
  }

  useEffect(() => {
    setServerId(initialServerId)
  }, [initialServerId])

  const addEnvRow = () => setEnvRows((rows) => [...rows, ['', '']])
  const delEnvRow = (idx: number) => setEnvRows((rows) => rows.filter((_, i) => i !== idx))
  const updateEnvRow = (idx: number, k: string, v: string) =>
    setEnvRows((rows) => rows.map((row, i) => (i === idx ? [k, v] : row)))

  const addHeaderRow = () => setHeadersRows((rows) => [...rows, ['', '']])
  const delHeaderRow = (idx: number) =>
    setHeadersRows((rows) => rows.filter((_, i) => i !== idx))
  const updateHeaderRow = (idx: number, k: string, v: string) =>
    setHeadersRows((rows) => rows.map((row, i) => (i === idx ? [k, v] : row)))

  const handleSubmit = async () => {
    setError(null)
    const sid = serverId.trim()
    if (!sid) {
      setError(t('settingsCore.mcp.errServerIdRequired'))
      return
    }
    if (!/^[a-z0-9_-]+$/i.test(sid)) {
      setError(t('settingsCore.mcp.errServerIdFormat'))
      return
    }

    const env: Record<string, string> = {}
    for (const [k, v] of envRows) {
      if (k) env[k] = v
    }
    const headers: Record<string, string> = {}
    for (const [k, v] of headersRows) {
      if (k) headers[k] = v
    }

    const cfg: MCPServerConfig = {
      ...initialConfig,
      command: transport === 'stdio' ? command.trim() || null : null,
      args:
        transport === 'stdio'
          ? argsText
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
      url: transport === 'streamable_http' ? url.trim() || null : null,
      headers: transport === 'streamable_http' ? headers : {},
      env,
      transport: null, // 让后端按 url/command 推断
      enabled: true,
      timeout,
      connect_timeout: connectTimeout,
      description,
      agents,
    }

    setSubmitting(true)
    try {
      await onConfirm(sid, cfg)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="mcp-modal-backdrop" onClick={onCancel}>
      <div className="mcp-modal" onClick={(e) => e.stopPropagation()}>
        <header className="mcp-modal-head">
          <h3>{title}</h3>
          <button type="button" className="mcp-icon-btn" onClick={onCancel}>
            <X size={16} />
          </button>
        </header>

        <div className="mcp-modal-body">
          {requiresToken ? (
            <p className="mcp-modal-hint">
              {t('settingsCore.mcp.tokenHintPart1')}
              <code>${`{env:VAR}`}</code> {t('settingsCore.mcp.tokenHintPart2')}
            </p>
          ) : null}

          <label className="mcp-form-row">
            <span>{t('settingsCore.mcp.serverIdLabel')}</span>
            <input
              type="text"
              value={serverId}
              onChange={(e) => setServerId(e.target.value)}
              placeholder="github"
              autoFocus
            />
          </label>

          <div className="mcp-form-row-group">
            <span className="mcp-form-row-label">{t('settingsCore.mcp.transportLabel')}</span>
            <div className="mcp-transport-switch">
              <label className={transport === 'stdio' ? 'is-active' : ''}>
                <input
                  type="radio"
                  name="mcp-transport"
                  checked={transport === 'stdio'}
                  onChange={() => setTransport('stdio')}
                />
                {t('settingsCore.mcp.transportStdio')}
              </label>
              <label className={transport === 'streamable_http' ? 'is-active' : ''}>
                <input
                  type="radio"
                  name="mcp-transport"
                  checked={transport === 'streamable_http'}
                  onChange={() => setTransport('streamable_http')}
                />
                {t('settingsCore.mcp.transportHttp')}
              </label>
            </div>
          </div>

          {transport === 'stdio' ? (
            <>
              <label className="mcp-form-row">
                <span>{t('settingsCore.mcp.commandLabel')}</span>
                <input
                  type="text"
                  value={command}
                  onChange={(e) => setCommand(e.target.value)}
                  placeholder="npx"
                />
              </label>
              <label className="mcp-form-row">
                <span>{t('settingsCore.mcp.argsLabel')}</span>
                <textarea
                  rows={3}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                  placeholder="-y&#10;@modelcontextprotocol/server-github"
                />
              </label>
            </>
          ) : (
            <>
              <label className="mcp-form-row">
                <span>URL</span>
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://mcp.example.com/sse"
                />
              </label>
              <KeyValueEditor
                title="HTTP Headers"
                rows={headersRows}
                onAdd={addHeaderRow}
                onDelete={delHeaderRow}
                onUpdate={updateHeaderRow}
              />
            </>
          )}

          <KeyValueEditor
            title={t('settingsCore.mcp.envTitle')}
            rows={envRows}
            onAdd={addEnvRow}
            onDelete={delEnvRow}
            onUpdate={updateEnvRow}
          />

          <div className="mcp-form-row-inline">
            <label>
              <span>{t('settingsCore.mcp.connectTimeoutLabel')}</span>
              <input
                type="number"
                min={1}
                value={connectTimeout}
                onChange={(e) => setConnectTimeout(Number(e.target.value) || 60)}
              />
            </label>
            <label>
              <span>{t('settingsCore.mcp.callTimeoutLabel')}</span>
              <input
                type="number"
                min={1}
                value={timeout}
                onChange={(e) => setTimeout(Number(e.target.value) || 120)}
              />
            </label>
          </div>

          <div className="mcp-form-row-group">
            <span className="mcp-form-row-label">{t('settingsCore.mcp.visibleAgentsLabel')}</span>
            <p className="mcp-form-hint">
              {t('settingsCore.mcp.visibleAgentsHint')}
            </p>
            <div className="mcp-agents-picker">
              <button
                type="button"
                className={`mcp-tag-chip ${isWildcard ? 'active' : ''}`}
                onClick={() => toggleAgent('*')}
                title={t('settingsCore.mcp.allAgentsTitle')}
              >
                {t('settingsCore.mcp.allAgentsChip')}
              </button>
              {allAgents.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className={`mcp-tag-chip ${!isWildcard && agents.includes(a.id) ? 'active' : ''}`}
                  onClick={() => toggleAgent(a.id)}
                  disabled={isWildcard}
                  title={a.id}
                >
                  {a.name || a.id}
                </button>
              ))}
              {allAgents.length === 0 ? (
                <span className="mcp-empty-inline">{t('settingsCore.mcp.noAgentsAvailable')}</span>
              ) : null}
            </div>
          </div>

          <label className="mcp-form-row">
            <span>{t('settingsCore.mcp.descriptionLabel')}</span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('settingsCore.mcp.optionalPlaceholder')}
            />
          </label>

          {error ? <div className="mcp-error-banner">{error}</div> : null}
        </div>

        <footer className="mcp-modal-foot">
          <button
            type="button"
            className="mcp-btn mcp-btn-secondary"
            onClick={onCancel}
            disabled={submitting}
          >
            {t('settingsCore.common.cancel')}
          </button>
          <button
            type="button"
            className="mcp-btn mcp-btn-primary"
            onClick={() => void handleSubmit()}
            disabled={submitting}
          >
            {submitting ? t('settingsCore.mcp.submitting') : t('settingsCore.mcp.saveAndStart')}
          </button>
        </footer>
      </div>
    </div>
  )
}

interface KVProps {
  title: string
  rows: Array<[string, string]>
  onAdd: () => void
  onDelete: (idx: number) => void
  onUpdate: (idx: number, k: string, v: string) => void
}

function KeyValueEditor({ title, rows, onAdd, onDelete, onUpdate }: KVProps) {
  const { t } = useI18n()
  return (
    <div className="mcp-kv-editor">
      <div className="mcp-kv-editor-head">
        <span>{title}</span>
        <button type="button" className="mcp-link-btn" onClick={onAdd}>
          {t('settingsCore.mcp.kvAdd')}
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="mcp-empty-inline">{t('settingsCore.mcp.kvEmpty')}</p>
      ) : (
        <ul className="mcp-kv-editor-list">
          {rows.map(([k, v], idx) => (
            <li key={idx}>
              <input
                type="text"
                placeholder="KEY"
                value={k}
                onChange={(e) => onUpdate(idx, e.target.value, v)}
              />
              <input
                type="text"
                placeholder="VALUE"
                value={v}
                onChange={(e) => onUpdate(idx, k, e.target.value)}
              />
              <button type="button" className="mcp-link-btn mcp-link-btn-danger" onClick={() => onDelete(idx)}>
                {t('settingsCore.common.delete')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
