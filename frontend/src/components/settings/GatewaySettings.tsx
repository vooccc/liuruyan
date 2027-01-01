/**
 * 设置 → 模型共享（Gateway）主面板。
 *
 * 信息架构：
 *   融合顶部 Header（标题 + 呼吸状态/地址胶囊 + 品牌古铜金总开关）
 *   ├─ 令牌管理 · 接口地址（双行分组）+ 访问令牌（渐进披露策略）+ 模型 ID 速查抽屉
 *   ├─ 模型映射 · 别名 + 可视化故障切换链 + 冷却状态
 *   ├─ 客户端接入 · CLI 一键配置、预览变更、终端启动
 *   └─ 用量统计 · KPI 概览 + 分布柱状图 + 详情表 + Fallback 记录
 *
 * 设计纪律：
 *   - 进页面不预拉模型清单或令牌明文，按需加载
 *   - 统一样式收口于 ./GatewaySettings.css，完全跟随亮/暗主题变量
 */
import { useCallback, useEffect, useState } from 'react'
import { AlertCircle, Loader2, Power } from 'lucide-react'
import {
  GATEWAY_HOST_PORT,
  type GatewayAliasMap,
  type GatewayConfig,
  type GatewayLauncherSnippet,
  type GatewayModelInfo,
  getGatewayConfig,
  getGatewayHealth,
  getGatewayLaunchers,
  listAdminModels,
  listGatewayAliases,
  updateGatewayConfig,
} from '../../api/gateway'
import GatewayAliasManager from './GatewayAliasManager'
import GatewayInstallerPanel from './GatewayInstallerPanel'
import GatewayTokensPanel from './GatewayTokensPanel'
import GatewayUsagePanel from './GatewayUsagePanel'
import './GatewaySettings.css'
import { useI18n, t as tGlobal } from '../../i18n'

type TabId = 'tokens' | 'aliases' | 'installers' | 'usage'

interface TabDef {
  id: TabId
  label: string
}

const TABS: readonly TabDef[] = [
  { id: 'tokens', get label() { return tGlobal('settingsConnect.gateway.tab.tokens') } },
  { id: 'aliases', get label() { return tGlobal('settingsConnect.gateway.tab.aliases') } },
  { id: 'installers', get label() { return tGlobal('settingsConnect.gateway.tab.installers') } },
  { id: 'usage', get label() { return tGlobal('settingsConnect.gateway.tab.usage') } },
] as const

export default function GatewaySettings() {
  const { t: tr } = useI18n()
  const [config, setConfig] = useState<GatewayConfig | null>(null)
  const [launchers, setLaunchers] = useState<GatewayLauncherSnippet[]>([])
  const [aliases, setAliases] = useState<GatewayAliasMap>({})
  const [aliasTabModels, setAliasTabModels] = useState<GatewayModelInfo[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<TabId>('tokens')

  const refreshAliases = useCallback(async () => {
    try {
      setAliases(await listGatewayAliases())
    } catch (e) {
      console.warn('[Gateway] listAliases 失败', e)
      setAliases({})
    }
  }, [])

  const refresh = useCallback(async () => {
    setError(null)
    try {
      const [, cfg] = await Promise.all([getGatewayHealth(), getGatewayConfig()])
      setConfig(cfg)
      if (cfg.enabled) {
        await refreshAliases()
        try {
          const lr = await getGatewayLaunchers()
          setLaunchers(lr.launchers)
        } catch (e) {
          console.warn('[Gateway] launchers 失败', e)
          setLaunchers([])
        }
      } else {
        setLaunchers([])
        setAliases({})
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [refreshAliases])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 模型映射 tab 按需拉一次模型清单（候选池用）；不进该 tab 不动用
  useEffect(() => {
    if (activeTab !== 'aliases' || !config?.enabled || aliasTabModels.length > 0) return
    void (async () => {
      try {
        const r = await listAdminModels()
        setAliasTabModels(r.data)
      } catch (e) {
        console.warn('[Gateway] listAdminModels for aliases tab 失败', e)
      }
    })()
  }, [activeTab, config?.enabled, aliasTabModels.length])

  const handleToggleEnabled = async () => {
    if (!config) return
    setBusy(true)
    try {
      const next = await updateGatewayConfig({ enabled: !config.enabled })
      setConfig(next)
      await refresh()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const runnableLaunchers = launchers.filter((l) => l.runnable)
  const aliasCount = Object.keys(aliases).length
  const host = config?.host || '127.0.0.1'
  const port = GATEWAY_HOST_PORT.split(':').pop() || '—'
  const listenAddr = `${host}:${port}`

  if (loading && !config) {
    return (
      <div className="gw-viewport">
        <div className="gw-page">
          <div className="gw-loading">
            <Loader2 size={16} className="spin" />
            <span>{tr('settingsConnect.gateway.loading')}</span>
          </div>
        </div>
      </div>
    )
  }

  if (error && !config) {
    return (
      <div className="gw-viewport">
        <div className="gw-page">
          <div className="gw-alert is-error">
            <AlertCircle size={15} />
            <span className="gw-alert-text">{error}</span>
            <button type="button" className="gw-btn-ghost is-sm" onClick={() => void refresh()}>
              {tr('settingsConnect.gateway.retry')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  const enabled = !!config?.enabled

  return (
    <div className="gw-viewport">
      <div className="gw-page">
        {/* 顶部融合 Header：标题 + 实时状态/地址胶囊 + 品牌古铜金总开关 */}
        <header className="gw-header">
          <div className="gw-header-left">
            <div className="gw-title-row">
              <h1 className="gw-title">{tr('settingsConnect.gateway.title')}</h1>
              <span
                className={`gw-status-pill ${enabled ? 'is-on' : 'is-off'}`}
                title={enabled ? tr('settingsConnect.gateway.statusTitleOn', { addr: listenAddr }) : tr('settingsConnect.gateway.statusTitleOff')}
              >
                <span className="gw-status-dot" />
                <span>{enabled ? tr('settingsConnect.gateway.statusOn') : tr('settingsConnect.gateway.statusOff')}</span>
                <span className="gw-status-sep">·</span>
                <span className="gw-status-addr">{listenAddr}</span>
              </span>
            </div>
            <p className="gw-subtitle">
              {tr('settingsConnect.gateway.subtitle')}
            </p>
          </div>

          <div className="gw-header-right">
            <span className="gw-switch-label">{enabled ? tr('settingsConnect.gateway.switchOn') : tr('settingsConnect.gateway.switchOff')}</span>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={tr('settingsConnect.gateway.switchAria')}
              title={enabled ? tr('settingsConnect.gateway.switchDisableTitle') : tr('settingsConnect.gateway.switchEnableTitle')}
              className="gw-switch"
              onClick={() => void handleToggleEnabled()}
              disabled={busy}
            >
              <span className="gw-switch-knob">
                {busy && <Loader2 size={11} className="spin" style={{ color: '#666' }} />}
              </span>
            </button>
          </div>
        </header>

        {error && (
          <div className="gw-alert is-error">
            <AlertCircle size={14} />
            <span className="gw-alert-text">{error}</span>
            <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label={tr('settingsConnect.gateway.closeErrorAria')}>
              ×
            </button>
          </div>
        )}

        {!enabled ? (
          <section className="gw-card gw-empty-card">
            <div className="gw-empty-icon">
              <Power size={18} />
            </div>
            <div className="gw-empty-title">{tr('settingsConnect.gateway.disabledTitle')}</div>
            <p className="gw-empty-desc">
              {tr('settingsConnect.gateway.disabledDescPre')}{' '}
              <code className="gw-inline-code">{listenAddr}</code> {tr('settingsConnect.gateway.disabledDescPost')}
            </p>
            <button
              type="button"
              className="gw-btn-primary"
              onClick={() => void handleToggleEnabled()}
              disabled={busy}
              style={{ marginTop: 4 }}
            >
              {busy ? <Loader2 size={13} className="spin" /> : <Power size={13} />}
              <span>{tr('settingsConnect.gateway.enableBtn')}</span>
            </button>
          </section>
        ) : (
          <>
            {/* 分段胶囊子导航 */}
            <div className="gw-nav-row">
              <nav className="gw-seg-track" role="tablist" aria-label={tr('settingsConnect.gateway.tablistAria')}>
                {TABS.map((t) => {
                  const active = t.id === activeTab
                  return (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="gw-seg-btn"
                      onClick={() => setActiveTab(t.id)}
                    >
                      <span>{t.label}</span>
                      {t.id === 'aliases' && aliasCount > 0 && (
                        <span className="gw-seg-badge">{aliasCount}</span>
                      )}
                    </button>
                  )
                })}
              </nav>
            </div>

            {/* 子面板内容 */}
            <div role="tabpanel" className="gw-tab-panel">
              {activeTab === 'tokens' && <GatewayTokensPanel enabled={enabled} aliases={aliases} />}
              {activeTab === 'aliases' && (
                <GatewayAliasManager
                  enabled={enabled}
                  models={aliasTabModels}
                  onAliasesChange={refreshAliases}
                />
              )}
              {activeTab === 'installers' && (
                <GatewayInstallerPanel enabled={enabled} launchers={runnableLaunchers} />
              )}
              {activeTab === 'usage' && <GatewayUsagePanel enabled={enabled} />}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
