/**
 * Gateway CLI 一键接入面板。
 *
 * - 支持一键将本地网关或直连服务商写入 Claude Code / Codex 配置文件（写入前自动备份）
 * - 支持变更预览、一键卸载还原、选择工作区目录并在新终端启动
 */
import { useCallback, useEffect, useState } from 'react'
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  FolderOpen,
  Loader2,
  Play,
  Plug,
  PlugZap,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react'
import {
  type ClaudeDefaultModels,
  type ClaudeInstallOptions,
  type CodexInstallOptions,
  type GatewayInstallerEntry,
  type GatewayInstallerPreview,
  type GatewayInstallerState,
  type GatewayLauncherSnippet,
  type GatewayModelInfo,
  installGatewayInstaller,
  launchGatewayLauncherTerminal,
  listAdminModels,
  listGatewayInstallers,
  previewGatewayInstaller,
  uninstallGatewayInstaller,
} from '../../api/gateway'
import { type ProviderView, listProviders } from '../../api/providers'
import AcpEngineIcon from '../AcpEngineIcon'
import { useConfirmDialog } from '../ConfirmDialog'
import { useI18n } from '../../i18n'

interface Props {
  enabled: boolean
  launchers: GatewayLauncherSnippet[]
}

const CWD_STORAGE_PREFIX = 'lry.gw.cwd.'
const SHELL_STORAGE_KEY = 'lry.gw.installer.shell.v1'
const LS_KEY_CLAUDE = 'lry.gw.installer.claudeModels.v1'
const LS_KEY_CLAUDE_STATE = 'lry.gw.installer.claudeState.v1'
const LS_KEY_CODEX = 'lry.gw.installer.codexState.v1'

function _loadStoredCwd(id: string): string {
  try {
    return localStorage.getItem(CWD_STORAGE_PREFIX + id) ?? ''
  } catch {
    return ''
  }
}

function _saveStoredCwd(id: string, cwd: string): void {
  try {
    if (cwd) localStorage.setItem(CWD_STORAGE_PREFIX + id, cwd)
    else localStorage.removeItem(CWD_STORAGE_PREFIX + id)
  } catch {
    /* localStorage 满或受限时静默 */
  }
}

function _loadShellMode(): 'posix' | 'powershell' {
  try {
    const v = localStorage.getItem(SHELL_STORAGE_KEY)
    if (v === 'posix' || v === 'powershell') return v
  } catch {
    /* 静默 */
  }
  if (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || '')) return 'powershell'
  return 'posix'
}

type DefaultModelsState = Required<{
  [K in keyof ClaudeDefaultModels]: string
}>

const EMPTY_DEFAULT_MODELS: DefaultModelsState = { haiku: '', sonnet: '', opus: '' }

interface ClaudeState {
  mode: 'gateway' | 'direct'
  directProvider: string
}
const EMPTY_CLAUDE: ClaudeState = { mode: 'gateway', directProvider: '' }

interface CodexState {
  defaultModel: string
  reasoningEffort: 'minimal' | 'low' | 'medium' | 'high'
  mode: 'gateway' | 'direct'
  directProvider: string
}
const EMPTY_CODEX: CodexState = {
  defaultModel: '',
  reasoningEffort: 'high',
  mode: 'gateway',
  directProvider: '',
}

function _loadClaudeModels(): DefaultModelsState {
  try {
    const raw = localStorage.getItem(LS_KEY_CLAUDE)
    if (!raw) return EMPTY_DEFAULT_MODELS
    const parsed = JSON.parse(raw)
    return {
      haiku: typeof parsed?.haiku === 'string' ? parsed.haiku : '',
      sonnet: typeof parsed?.sonnet === 'string' ? parsed.sonnet : '',
      opus: typeof parsed?.opus === 'string' ? parsed.opus : '',
    }
  } catch {
    return EMPTY_DEFAULT_MODELS
  }
}

function _loadClaudeState(): ClaudeState {
  try {
    const raw = localStorage.getItem(LS_KEY_CLAUDE_STATE)
    if (!raw) return EMPTY_CLAUDE
    const parsed = JSON.parse(raw)
    return {
      mode: parsed?.mode === 'direct' ? 'direct' : 'gateway',
      directProvider: typeof parsed?.directProvider === 'string' ? parsed.directProvider : '',
    }
  } catch {
    return EMPTY_CLAUDE
  }
}

function _loadCodexState(): CodexState {
  try {
    const raw = localStorage.getItem(LS_KEY_CODEX)
    if (!raw) return EMPTY_CODEX
    const parsed = JSON.parse(raw)
    const eff = parsed?.reasoningEffort
    return {
      defaultModel: typeof parsed?.defaultModel === 'string' ? parsed.defaultModel : '',
      reasoningEffort:
        eff === 'minimal' || eff === 'low' || eff === 'medium' || eff === 'high' ? eff : 'high',
      mode: parsed?.mode === 'direct' ? 'direct' : 'gateway',
      directProvider: typeof parsed?.directProvider === 'string' ? parsed.directProvider : '',
    }
  } catch {
    return EMPTY_CODEX
  }
}

export default function GatewayInstallerPanel({ enabled, launchers }: Props) {
  const { t } = useI18n()
  const [items, setItems] = useState<GatewayInstallerEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ id: string; data: GatewayInstallerPreview } | null>(null)
  const [claudeModels, setClaudeModels] = useState<DefaultModelsState>(_loadClaudeModels)
  const [claudeState, setClaudeState] = useState<ClaudeState>(_loadClaudeState)
  const [codexState, setCodexState] = useState<CodexState>(_loadCodexState)

  useEffect(() => {
    try {
      localStorage.setItem(LS_KEY_CLAUDE, JSON.stringify(claudeModels))
    } catch {
      /* 静默 */
    }
  }, [claudeModels])

  useEffect(() => {
    try {
      localStorage.setItem(LS_KEY_CLAUDE_STATE, JSON.stringify(claudeState))
    } catch {
      /* 静默 */
    }
  }, [claudeState])

  useEffect(() => {
    try {
      localStorage.setItem(LS_KEY_CODEX, JSON.stringify(codexState))
    } catch {
      /* 静默 */
    }
  }, [codexState])

  const [availableModels, setAvailableModels] = useState<GatewayModelInfo[]>([])
  const [providers, setProviders] = useState<ProviderView[]>([])
  const [anthropicProviders, setAnthropicProviders] = useState<ProviderView[]>([])
  const { confirm, dialog: confirmDialog } = useConfirmDialog()

  const [shellMode, setShellMode] = useState<'posix' | 'powershell'>(_loadShellMode)
  useEffect(() => {
    try {
      localStorage.setItem(SHELL_STORAGE_KEY, shellMode)
    } catch {
      /* 静默 */
    }
  }, [shellMode])

  const [cwdMap, setCwdMap] = useState<Record<string, string>>({})
  useEffect(() => {
    setCwdMap((prev) => {
      const next = { ...prev }
      launchers.forEach((l) => {
        if (l.runnable && !(l.id in next)) next[l.id] = _loadStoredCwd(l.id)
      })
      return next
    })
  }, [launchers])

  const [launchingId, setLaunchingId] = useState<string | null>(null)
  const [launchToast, setLaunchToast] = useState<{ ok: boolean; text: string } | null>(null)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const setCwdFor = (id: string, cwd: string) => {
    setCwdMap((prev) => ({ ...prev, [id]: cwd }))
    _saveStoredCwd(id, cwd)
  }

  const pickCwdFor = async (id: string) => {
    setLaunchToast(null)
    try {
      const { getRuntime } = await import('../../runtime')
      const runtime = await getRuntime()
      const current = cwdMap[id] || undefined
      const picked = await runtime.dialog.pickDirectory({
        defaultPath: current,
        title: t('settingsConnect.gwInstallers.pickDirTitle'),
      })
      if (picked) setCwdFor(id, picked)
    } catch (e) {
      setLaunchToast({
        ok: false,
        text:
          '当前环境不支持系统目录选择器；请直接在输入框中粘贴绝对路径。详情：' +
          (e instanceof Error ? e.message : String(e)),
      })
      setTimeout(() => setLaunchToast(null), 6000)
    }
  }

  const copyText = (key: string, txt: string) => {
    void navigator.clipboard.writeText(txt)
    setCopiedKey(key)
    setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500)
  }

  const runInTerminal = async (id: string) => {
    setLaunchingId(id)
    setLaunchToast(null)
    try {
      const cwd = (cwdMap[id] || '').trim() || undefined
      const r = await launchGatewayLauncherTerminal(id, shellMode, cwd)
      setLaunchToast({ ok: true, text: r.message || t('settingsConnect.gwInstallers.launchedDefault') })
    } catch (e) {
      setLaunchToast({ ok: false, text: e instanceof Error ? e.message : String(e) })
    } finally {
      setLaunchingId(null)
      setTimeout(() => setLaunchToast(null), 4000)
    }
  }

  const refresh = useCallback(async () => {
    if (!enabled) return
    setLoading(true)
    setError(null)
    try {
      const [data, modelsRes, providersRes] = await Promise.all([
        listGatewayInstallers(),
        listAdminModels('chat').catch(() => ({ object: 'list', data: [] as GatewayModelInfo[] })),
        listProviders().catch(() => null),
      ])
      setItems(data)
      setAvailableModels(modelsRes.data || [])
      setProviders(
        (providersRes?.providers || []).filter(
          (p) => p.enabled && p.transport === 'openai_chat' && !!p.base_url,
        ),
      )
      setAnthropicProviders(
        (providersRes?.providers || []).filter(
          (p) => p.enabled && p.transport === 'anthropic_messages' && !!p.base_url,
        ),
      )
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [enabled])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const buildOptions = (id: string) => {
    const defaultModels: ClaudeDefaultModels | undefined =
      id === 'claude_code'
        ? {
            haiku: claudeModels.haiku || null,
            sonnet: claudeModels.sonnet || null,
            opus: claudeModels.opus || null,
          }
        : undefined
    const codex: CodexInstallOptions | undefined =
      id === 'codex'
        ? {
            defaultModel: codexState.defaultModel,
            reasoningEffort: codexState.reasoningEffort,
            mode: codexState.mode,
            directProvider: codexState.mode === 'direct' ? codexState.directProvider : undefined,
          }
        : undefined
    const claude: ClaudeInstallOptions | undefined =
      id === 'claude_code'
        ? {
            mode: claudeState.mode,
            directProvider: claudeState.mode === 'direct' ? claudeState.directProvider : undefined,
          }
        : undefined
    return { defaultModels, codex, claude }
  }

  const onInstall = async (id: string, force: boolean = false) => {
    setBusyId(id)
    setError(null)
    try {
      const opts = buildOptions(id)
      const knownExternalMod =
        !force && items.find((i) => i.info.id === id)?.status.state === 'external_modified'
      if (knownExternalMod) {
        const ok = await confirm(
          t('settingsConnect.gwInstallers.forceOverwriteTitle'),
          t('settingsConnect.gwInstallers.forceOverwriteKnownBody'),
          'warning',
          t('settingsConnect.gwInstallers.forceOverwriteTitle'),
        )
        if (!ok) return
        force = true
      }
      const res = await installGatewayInstaller(id, { force, ...opts })
      if (!res.ok) throw new Error(res.message)
      await refresh()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg.includes('外部') && !force) {
        const ok = await confirm(
          t('settingsConnect.gwInstallers.forceOverwriteTitle'),
          t('settingsConnect.gwInstallers.forceOverwriteFallbackBody', { msg: msg }),
          'warning',
          t('settingsConnect.gwInstallers.forceOverwriteTitle'),
        )
        if (ok) {
          await onInstall(id, true)
          return
        }
      } else {
        setError(msg)
      }
    } finally {
      setBusyId(null)
    }
  }

  const onUninstall = async (id: string, force: boolean = false) => {
    if (!force) {
      const knownExternalMod =
        items.find((i) => i.info.id === id)?.status.state === 'external_modified'
      const ok = await confirm(
        knownExternalMod ? t('settingsConnect.gwInstallers.forceRestoreTitle') : t('settingsConnect.gwInstallers.uninstallTitle'),
        knownExternalMod
          ? t('settingsConnect.gwInstallers.forceRestoreKnownBody')
          : t('settingsConnect.gwInstallers.uninstallBody'),
        'danger',
        knownExternalMod ? t('settingsConnect.gwInstallers.forceRestoreTitle') : t('settingsConnect.gwInstallers.uninstallBtn'),
      )
      if (!ok) return
      if (knownExternalMod) force = true
    }
    setBusyId(id)
    setError(null)
    try {
      const res = await uninstallGatewayInstaller(id, force)
      if (!res.ok) throw new Error(res.message)
      await refresh()
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg.includes('外部') && !force) {
        const ok = await confirm(
          t('settingsConnect.gwInstallers.forceRestoreTitle'),
          t('settingsConnect.gwInstallers.forceRestoreFallbackBody', { msg: msg }),
          'danger',
          t('settingsConnect.gwInstallers.forceRestoreTitle'),
        )
        if (ok) {
          await onUninstall(id, true)
          return
        }
      } else {
        setError(msg)
      }
    } finally {
      setBusyId(null)
    }
  }

  const onPreview = async (id: string) => {
    setBusyId(id)
    setError(null)
    try {
      const data = await previewGatewayInstaller(id, buildOptions(id))
      setPreview({ id, data })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusyId(null)
    }
  }

  if (!enabled) return null

  const installedCount = items.filter((i) => i.status.state === 'installed_pointing_to_us').length

  return (
    <>
      <section className="gw-section">
        <div className="gw-section-head">
          <div className="gw-section-title-group">
            <span className="gw-section-title">{t('settingsConnect.gwInstallers.sectionTitle')}</span>
            {items.length > 0 && (
              <span className="gw-count-pill">
                {installedCount} / {items.length} {t('settingsConnect.gwInstallers.state.installed')}
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="gw-seg-track is-sm" role="group" aria-label={t('settingsConnect.gwInstallers.shellAria')}>
              <button
                type="button"
                className={`gw-seg-btn ${shellMode === 'powershell' ? 'is-active' : ''}`}
                onClick={() => setShellMode('powershell')}
                title={t('settingsConnect.gwInstallers.powershellTitle')}
              >
                PowerShell
              </button>
              <button
                type="button"
                className={`gw-seg-btn ${shellMode === 'posix' ? 'is-active' : ''}`}
                onClick={() => setShellMode('posix')}
                title={t('settingsConnect.gwInstallers.posixTitle')}
              >
                POSIX
              </button>
            </div>
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={() => void refresh()}
              disabled={loading}
              title={t('settingsConnect.gwInstallers.refreshAria')}
              aria-label={t('settingsConnect.gwInstallers.refreshAria')}
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            </button>
          </div>
        </div>

        {error && (
          <div className="gw-alert is-error">
            <AlertCircle size={14} />
            <span className="gw-alert-text">{error}</span>
            <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label={t('settingsConnect.gateway.closeErrorAria')}>
              ×
            </button>
          </div>
        )}

        {launchToast && (
          <div className={`gw-alert ${launchToast.ok ? 'is-ok' : 'is-error'}`}>
            {launchToast.ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}
            <span className="gw-alert-text">{launchToast.text}</span>
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="gw-card gw-loading">
            <Loader2 size={14} className="spin" />
            <span>{t('settingsConnect.gwInstallers.loading')}</span>
          </div>
        ) : (
          <div className="gw-card is-clipped gw-divider-y">
            {items.map((it) => {
              const launcher = launchers.find((l) => l.id === it.info.id) || null
              return (
                <InstallerRow
                  key={it.info.id}
                  entry={it}
                  busy={busyId === it.info.id}
                  availableModels={availableModels}
                  providers={providers}
                  anthropicProviders={anthropicProviders}
                  claudeModels={claudeModels}
                  claudeState={claudeState}
                  onClaudeStateChange={setClaudeState}
                  onClaudeModelsChange={setClaudeModels}
                  codexState={codexState}
                  onCodexStateChange={setCodexState}
                  onInstall={() => void onInstall(it.info.id)}
                  onUninstall={() => void onUninstall(it.info.id)}
                  onPreview={() => void onPreview(it.info.id)}
                  launcher={launcher}
                  shellMode={shellMode}
                  cwd={cwdMap[it.info.id] || ''}
                  onCwdChange={(v) => setCwdFor(it.info.id, v)}
                  onPickCwd={() => void pickCwdFor(it.info.id)}
                  launching={launchingId === it.info.id}
                  onLaunch={() => void runInTerminal(it.info.id)}
                  onCopyCommand={(cmd) => copyText(`l:${it.info.id}`, cmd)}
                  copied={copiedKey === `l:${it.info.id}`}
                />
              )
            })}
          </div>
        )}

        {items.length > 0 && (
          <p className="gw-foot-note">{t('settingsConnect.gwInstallers.footNote')}</p>
        )}
      </section>

      {preview && (
        <PreviewModal
          data={preview.data}
          installerName={items.find((i) => i.info.id === preview.id)?.info.name || preview.id}
          onClose={() => setPreview(null)}
        />
      )}

      {confirmDialog}
    </>
  )
}

/* ─────────── 单 CLI 行 ─────────── */

function InstallerRow({
  entry,
  busy,
  availableModels,
  providers,
  anthropicProviders,
  claudeModels,
  claudeState,
  onClaudeStateChange,
  onClaudeModelsChange,
  codexState,
  onCodexStateChange,
  onInstall,
  onUninstall,
  onPreview,
  launcher,
  shellMode,
  cwd,
  onCwdChange,
  onPickCwd,
  launching,
  onLaunch,
  onCopyCommand,
  copied,
}: {
  entry: GatewayInstallerEntry
  busy: boolean
  availableModels: GatewayModelInfo[]
  providers: ProviderView[]
  anthropicProviders: ProviderView[]
  claudeModels: DefaultModelsState
  claudeState: ClaudeState
  onClaudeStateChange: (v: ClaudeState) => void
  onClaudeModelsChange: (v: DefaultModelsState) => void
  codexState: CodexState
  onCodexStateChange: (v: CodexState) => void
  onInstall: () => void
  onUninstall: () => void
  onPreview: () => void
  launcher: GatewayLauncherSnippet | null
  shellMode: 'posix' | 'powershell'
  cwd: string
  onCwdChange: (v: string) => void
  onPickCwd: () => void
  launching: boolean
  onLaunch: () => void
  onCopyCommand: (cmd: string) => void
  copied: boolean
}) {
  const { t } = useI18n()
  const { info, status } = entry
  const installed = status.state === 'installed_pointing_to_us'
  const elsewhere = status.state === 'installed_pointing_elsewhere'
  const externalMod = status.state === 'external_modified'
  const isClaude = info.id === 'claude_code'
  const isCodex = info.id === 'codex'

  const codexNeedsModel =
    isCodex &&
    !installed &&
    (!codexState.defaultModel || (codexState.mode === 'direct' && !codexState.directProvider))
  const claudeNeedsProvider =
    isClaude && !installed && claudeState.mode === 'direct' && !claudeState.directProvider
  const installDisabled = busy || codexNeedsModel || claudeNeedsProvider

  const showLauncherBlock = !!launcher && launcher.runnable
  const launcherCmd = launcher
    ? shellMode === 'powershell'
      ? launcher.powershell_command
      : launcher.posix_command
    : ''

  const [optionsOpen, setOptionsOpen] = useState(true)
  const [notesOpen, setNotesOpen] = useState(false)
  const hasOptions = isClaude || isCodex
  const needsAttention = (codexNeedsModel || claudeNeedsProvider) && !optionsOpen

  const statusTip = [
    status.last_install_at ? t('settingsConnect.gwInstallers.lastInstall', { time: formatTs(status.last_install_at) }) : '',
    status.backup_count > 0 ? t('settingsConnect.gwInstallers.backupCount', { count: status.backup_count }) : '',
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="gw-installer-row">
      {/* 头部：官方品牌图标 + 名称 + 状态胶囊 + 配置路径 + 操作按钮 */}
      <div className="gw-installer-head">
        <div className="gw-installer-id">
          <div className="gw-installer-icon-box">
            <AcpEngineIcon engineId={info.id} size={20} />
          </div>
          <div className="gw-installer-title-wrap">
            <div className="gw-installer-title-line">
              <span className="gw-installer-name">{info.name}</span>
              <span title={statusTip || undefined}>
                <StatusBadge state={status.state} />
              </span>
            </div>
            <code className="gw-installer-path" title={info.target_path}>
              {info.target_path}
            </code>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <button
            type="button"
            className="gw-btn-ghost"
            onClick={onPreview}
            disabled={busy}
            title={t('settingsConnect.gwInstallers.previewTitle')}
          >
            <Eye size={12.5} />
            <span>{t('settingsConnect.gwInstallers.preview')}</span>
          </button>

          {!installed ? (
            <button
              type="button"
              className="gw-btn-primary"
              onClick={onInstall}
              disabled={installDisabled}
              title={
                codexNeedsModel
                  ? t('settingsConnect.gwInstallers.codexNeedModelTitle')
                  : claudeNeedsProvider
                    ? t('settingsConnect.gwInstallers.claudeNeedProviderTitle')
                    : t('settingsConnect.gwInstallers.installTitle')
              }
            >
              {busy ? <Loader2 size={12.5} className="spin" /> : <PlugZap size={12.5} />}
              <span>{busy ? t('settingsConnect.gwInstallers.working') : t('settingsConnect.gwInstallers.installBtn')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="gw-btn-danger"
              onClick={onUninstall}
              disabled={busy}
              title={t('settingsConnect.gwInstallers.uninstallRowTitle')}
            >
              {busy ? <Loader2 size={12.5} className="spin" /> : <Trash2 size={12.5} />}
              <span>{busy ? t('settingsConnect.gwInstallers.working') : t('settingsConnect.gwInstallers.uninstallBtn')}</span>
            </button>
          )}
        </div>
      </div>

      {(elsewhere || externalMod) && (
        <div className="gw-alert is-warn" style={{ padding: '7px 10px', fontSize: 12 }}>
          <AlertCircle size={13} />
          <span className="gw-alert-text">{status.detail}</span>
        </div>
      )}

      {/* 参数选项 */}
      {hasOptions && (
        <div>
          <button
            type="button"
            className="gw-opt-toggle"
            onClick={() => setOptionsOpen((v) => !v)}
          >
            {optionsOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t('settingsConnect.gwInstallers.optionsToggle')}</span>
            {needsAttention && <span className="gw-need-dot" title={t('settingsConnect.gwInstallers.optionsMissingDot')} />}
          </button>
          {optionsOpen && (
            <div className="gw-opt-panel" style={{ marginTop: 6 }}>
              {isClaude && (
                <ClaudeOptions
                  providers={anthropicProviders}
                  state={claudeState}
                  onStateChange={onClaudeStateChange}
                  models={claudeModels}
                  onModelsChange={onClaudeModelsChange}
                  availableModels={availableModels}
                  disabled={busy}
                />
              )}
              {isCodex && (
                <CodexOptions
                  providers={providers}
                  state={codexState}
                  onStateChange={onCodexStateChange}
                  availableModels={availableModels}
                  disabled={busy}
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* 终端启动条与工作区选择 */}
      {showLauncherBlock && launcher && (
        <div className="gw-launcher-box">
          <div className="gw-cmd-row">
            <div className="gw-cmd-shell">
              <code className="gw-cmd-code" title={launcherCmd}>
                {launcherCmd}
              </code>
              <button
                type="button"
                className={`gw-btn-ghost is-sm ${copied ? 'is-copied' : ''}`}
                onClick={() => onCopyCommand(launcherCmd)}
              >
                {copied ? <Check size={11.5} /> : <Copy size={11.5} />}
                <span>{copied ? t('settingsConnect.gwInstallers.copied') : t('settingsConnect.gwInstallers.copy')}</span>
              </button>
            </div>
            <button
              type="button"
              className="gw-btn-primary"
              onClick={onLaunch}
              disabled={launching}
              title={t('settingsConnect.gwInstallers.launchTitle')}
            >
              {launching ? <Loader2 size={12.5} className="spin" /> : <Play size={12} />}
              <span>{t('settingsConnect.gwInstallers.launchBtn')}</span>
            </button>
          </div>

          <div className="gw-cmd-row">
            <input
              type="text"
              value={cwd}
              onChange={(e) => onCwdChange(e.target.value)}
              placeholder={t('settingsConnect.gwInstallers.cwdPlaceholder')}
              className="gw-input is-sm gw-mono"
              style={{ flex: 1 }}
              spellCheck={false}
            />
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={onPickCwd}
              title={t('settingsConnect.gwInstallers.pickCwdAria')}
              aria-label={t('settingsConnect.gwInstallers.pickCwdAria')}
            >
              <FolderOpen size={13} />
            </button>
            {cwd && (
              <button
                type="button"
                className="gw-btn-icon is-bordered"
                onClick={() => onCwdChange('')}
                title={t('settingsConnect.gwInstallers.clearCwdAria')}
                aria-label={t('settingsConnect.gwInstallers.clearCwdAria')}
              >
                <X size={13} />
              </button>
            )}
            {launcher.notes.length > 0 && (
              <button
                type="button"
                className="gw-opt-toggle"
                onClick={() => setNotesOpen((v) => !v)}
              >
                {notesOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                <span>{t('settingsConnect.gwInstallers.notesToggle')}</span>
              </button>
            )}
          </div>

          {notesOpen && (
            <ul className="gw-notes-list">
              {launcher.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

/* ─────────── Codex / Claude 接入参数 ─────────── */

function CodexOptions({
  providers,
  state,
  onStateChange,
  availableModels,
  disabled,
}: {
  providers: ProviderView[]
  state: CodexState
  onStateChange: (v: CodexState) => void
  availableModels: GatewayModelInfo[]
  disabled: boolean
}) {
  const { t } = useI18n()
  const aliases = availableModels.filter((m) => m.transport === 'alias')
  const direct = state.mode === 'direct'
  const concrete = availableModels.filter(
    (m) => m.transport !== 'alias' && (!direct || m.provider === state.directProvider),
  )
  const needSelect = !state.defaultModel
  const needProvider = direct && !state.directProvider
  const selectedProvider = providers.find((p) => p.id === state.directProvider)

  return (
    <>
      <div className="gw-opt-grid">
        <label className="gw-opt-field">
          <span
            className="gw-opt-label"
            title={t('settingsConnect.gwInstallers.codexModeTitle')}
          >
            {t('settingsConnect.gwInstallers.modeLabel')}
          </span>
          <select
            value={state.mode}
            onChange={(e) => onStateChange({ ...state, mode: e.target.value as CodexState['mode'] })}
            disabled={disabled}
            className="gw-select"
          >
            <option value="gateway">{t('settingsConnect.gwInstallers.modeGateway')}</option>
            <option value="direct" disabled={providers.length === 0}>
              {t('settingsConnect.gwInstallers.modeDirect')}{providers.length === 0 ? '（无可用 OpenAI 服务商）' : ''}
            </option>
          </select>
        </label>

        {direct && (
          <label className="gw-opt-field">
            <span className="gw-opt-label">{t('settingsConnect.gwInstallers.targetProvider')}</span>
            <select
              value={state.directProvider}
              onChange={(e) => onStateChange({ ...state, directProvider: e.target.value })}
              disabled={disabled || providers.length === 0}
              className={`gw-select ${needProvider ? 'is-invalid' : ''}`}
            >
              <option value="">{t('settingsConnect.gwInstallers.selectPlaceholder')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.id}
                  {p.has_api_key ? '' : '（未配 API Key）'}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="gw-opt-field">
          <span
            className="gw-opt-label"
            title={t('settingsConnect.gwInstallers.defaultModelTitle')}
          >
            {t('settingsConnect.gwInstallers.defaultModelLabel')}
          </span>
          <select
            value={state.defaultModel}
            onChange={(e) => onStateChange({ ...state, defaultModel: e.target.value })}
            disabled={disabled || availableModels.length === 0 || (direct && !state.directProvider)}
            className={`gw-select ${needSelect ? 'is-invalid' : ''}`}
          >
            <option value="">{t('settingsConnect.gwInstallers.requiredPlaceholder')}</option>
            {!direct && aliases.length > 0 && (
              <optgroup label={t('settingsConnect.gwInstallers.optgroupAliases')}>
                {aliases.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </optgroup>
            )}
            {concrete.length > 0 && (
              <optgroup label={direct ? t('settingsConnect.gwInstallers.optgroupProviderModels') : t('settingsConnect.gwInstallers.optgroupModels')}>
                {concrete.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                    {m.provider_name ? ` (${m.provider_name})` : ''}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>

        <label className="gw-opt-field">
          <span className="gw-opt-label">{t('settingsConnect.gwInstallers.reasoningLabel')}</span>
          <select
            value={state.reasoningEffort}
            onChange={(e) =>
              onStateChange({
                ...state,
                reasoningEffort: e.target.value as CodexState['reasoningEffort'],
              })
            }
            disabled={disabled}
            className="gw-select"
          >
            <option value="minimal">minimal</option>
            <option value="low">low</option>
            <option value="medium">medium</option>
            <option value="high">high</option>
          </select>
        </label>
      </div>

      {direct && selectedProvider && !selectedProvider.has_api_key && (
        <div style={{ fontSize: 11.5, color: 'var(--gw-warn)' }}>
          {t('settingsConnect.gwInstallers.noKeyWarn')}
        </div>
      )}
    </>
  )
}

function ClaudeOptions({
  providers,
  state,
  onStateChange,
  models,
  onModelsChange,
  availableModels,
  disabled,
}: {
  providers: ProviderView[]
  state: ClaudeState
  onStateChange: (v: ClaudeState) => void
  models: DefaultModelsState
  onModelsChange: (v: DefaultModelsState) => void
  availableModels: GatewayModelInfo[]
  disabled: boolean
}) {
  const { t } = useI18n()
  const direct = state.mode === 'direct'
  const needProvider = direct && !state.directProvider
  const selectedProvider = providers.find((p) => p.id === state.directProvider)
  const aliases = availableModels.filter((m) => m.transport === 'alias')
  const concrete = availableModels.filter(
    (m) => m.transport !== 'alias' && (!direct || m.provider === state.directProvider),
  )
  const modelsDisabled = disabled || availableModels.length === 0 || (direct && !state.directProvider)

  return (
    <>
      <div className="gw-opt-grid">
        <label className="gw-opt-field">
          <span
            className="gw-opt-label"
            title={t('settingsConnect.gwInstallers.claudeModeTitle')}
          >
            {t('settingsConnect.gwInstallers.modeLabel')}
          </span>
          <select
            value={state.mode}
            onChange={(e) => onStateChange({ ...state, mode: e.target.value as ClaudeState['mode'] })}
            disabled={disabled}
            className="gw-select"
          >
            <option value="gateway">{t('settingsConnect.gwInstallers.modeGateway')}</option>
            <option value="direct" disabled={providers.length === 0}>
              {t('settingsConnect.gwInstallers.modeDirect')}{providers.length === 0 ? '（无可用 Anthropic 服务商）' : ''}
            </option>
          </select>
        </label>

        {direct && (
          <label className="gw-opt-field">
            <span className="gw-opt-label">{t('settingsConnect.gwInstallers.targetProvider')}</span>
            <select
              value={state.directProvider}
              onChange={(e) => onStateChange({ ...state, directProvider: e.target.value })}
              disabled={disabled || providers.length === 0}
              className={`gw-select ${needProvider ? 'is-invalid' : ''}`}
            >
              <option value="">{t('settingsConnect.gwInstallers.selectPlaceholder')}</option>
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.id}
                  {p.has_api_key ? '' : '（未配 API Key）'}
                </option>
              ))}
            </select>
          </label>
        )}

        {(['haiku', 'sonnet', 'opus'] as const).map((role) => (
          <label key={role} className="gw-opt-field">
            <span className="gw-opt-label">{t('settingsConnect.gwInstallers.claudeRoleLabel', { role: role.charAt(0).toUpperCase() + role.slice(1) })}</span>
            <select
              value={models[role]}
              onChange={(e) => onModelsChange({ ...models, [role]: e.target.value })}
              disabled={modelsDisabled}
              className="gw-select"
            >
              <option value="">{t('settingsConnect.gwInstallers.defaultOption')}</option>
              {!direct && aliases.length > 0 && (
                <optgroup label={t('settingsConnect.gwInstallers.optgroupAliases')}>
                  {aliases.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </optgroup>
              )}
              {concrete.length > 0 && (
                <optgroup label={direct ? t('settingsConnect.gwInstallers.optgroupProviderModels') : t('settingsConnect.gwInstallers.optgroupModels')}>
                  {concrete.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                      {m.provider_name ? ` (${m.provider_name})` : ''}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        ))}
      </div>

      {direct && selectedProvider && !selectedProvider.has_api_key && (
        <div style={{ fontSize: 11.5, color: 'var(--gw-warn)' }}>
          {t('settingsConnect.gwInstallers.noKeyWarn')}
        </div>
      )}
    </>
  )
}

function StatusBadge({ state }: { state: GatewayInstallerState }) {
  const { t } = useI18n()
  const map: Record<GatewayInstallerState, { cls: string; label: string; icon: React.ReactNode }> = {
    not_installed: { cls: 'is-none', label: t('settingsConnect.gwInstallers.state.notInstalled'), icon: <Plug size={10.5} /> },
    installed_pointing_to_us: { cls: 'is-ok', label: t('settingsConnect.gwInstallers.state.installed'), icon: <CheckCircle2 size={10.5} /> },
    installed_pointing_elsewhere: { cls: 'is-warn', label: t('settingsConnect.gwInstallers.state.elsewhere'), icon: <AlertCircle size={10.5} /> },
    external_modified: { cls: 'is-err', label: t('settingsConnect.gwInstallers.state.externalMod'), icon: <AlertCircle size={10.5} /> },
    error: { cls: 'is-err', label: t('settingsConnect.gwInstallers.state.error'), icon: <AlertCircle size={10.5} /> },
  }
  const s = map[state]
  return (
    <span className={`gw-state-badge ${s.cls}`}>
      {s.icon}
      <span>{s.label}</span>
    </span>
  )
}

/* ─────────── 变更预览 Modal ─────────── */

function PreviewModal({
  data,
  installerName,
  onClose,
}: {
  data: GatewayInstallerPreview
  installerName: string
  onClose: () => void
}) {
  const { t } = useI18n()
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  return (
    <div
      className="gw-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="gw-modal-card" role="dialog" aria-modal="true" aria-label={t('settingsConnect.gwInstallers.previewModalAria', { name: installerName })}>
        <div className="gw-modal-head">
          <span>{t('settingsConnect.gwInstallers.previewModalTitle', { name: installerName })}</span>
          <button type="button" className="gw-btn-icon" onClick={onClose} aria-label={t('settingsConnect.gwInstallers.previewCloseAria')}>
            <X size={15} />
          </button>
        </div>
        <div className="gw-modal-body">
          <div className="gw-modal-meta">
            <div>
              {t('settingsConnect.gwInstallers.previewTargetFile')}<code className="gw-inline-code">{data.target_path}</code>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {data.will_create && <span className="gw-meta-chip is-allow">{t('settingsConnect.gwInstallers.previewWillCreate')}</span>}
              {data.will_modify && <span className="gw-meta-chip">{t('settingsConnect.gwInstallers.previewWillModify')}</span>}
              {!data.will_create && !data.will_modify && (
                <span className="gw-meta-chip is-allow">{t('settingsConnect.gwInstallers.previewNoChange')}</span>
              )}
              {data.will_backup_to && (
                <span className="gw-field-hint">
                  {t('settingsConnect.gwInstallers.previewBackupPath')}<code className="gw-inline-code">{data.will_backup_to}</code>
                </span>
              )}
            </div>
            {data.external_modified && (
              <div style={{ color: 'var(--gw-danger)' }}>
                {t('settingsConnect.gwInstallers.previewExternalWarn')}
              </div>
            )}
          </div>
          <pre className="gw-diff-pre">{data.diff_summary}</pre>
        </div>
      </div>
    </div>
  )
}

function formatTs(ts: string): string {
  if (!ts || ts.length < 16) return ts
  return ts.slice(0, 16).replace('T', ' ')
}
