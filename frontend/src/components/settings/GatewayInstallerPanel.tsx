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
        title: '选择工作区',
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
      setLaunchToast({ ok: true, text: r.message || '已在新终端窗口启动' })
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
          '强制覆盖',
          '该文件被外部改动过（如 CLI 运行时写回的内部状态）；强制覆盖会先将当前文件另备份一份再写入。是否继续？',
          'warning',
          '强制覆盖',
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
          '强制覆盖',
          `${msg}\n\n是否强制覆盖？（会先将当前文件另备份一份再写入）`,
          'warning',
          '强制覆盖',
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
        knownExternalMod ? '强制还原' : '卸载 CLI 接入',
        knownExternalMod
          ? '该文件被外部改动过；强制还原会丢失外部改动，将文件回滚到最近一次备份。是否继续？'
          : '卸载该 CLI 的接入配置？将自动还原到最近一次备份。',
        'danger',
        knownExternalMod ? '强制还原' : '卸载',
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
          '强制还原',
          `${msg}\n\n是否强制还原？（会丢失你对该文件的手动改动）`,
          'danger',
          '强制还原',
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
            <span className="gw-section-title">CLI 客户端一键接入</span>
            {items.length > 0 && (
              <span className="gw-count-pill">
                {installedCount} / {items.length} 已接入
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <div className="gw-seg-track is-sm" role="group" aria-label="终端命令语法">
              <button
                type="button"
                className={`gw-seg-btn ${shellMode === 'powershell' ? 'is-active' : ''}`}
                onClick={() => setShellMode('powershell')}
                title="启动与复制命令使用 PowerShell 语法"
              >
                PowerShell
              </button>
              <button
                type="button"
                className={`gw-seg-btn ${shellMode === 'posix' ? 'is-active' : ''}`}
                onClick={() => setShellMode('posix')}
                title="启动与复制命令使用 POSIX Shell 语法"
              >
                POSIX
              </button>
            </div>
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={() => void refresh()}
              disabled={loading}
              title="刷新接入状态"
              aria-label="刷新接入状态"
            >
              <RefreshCw size={13} className={loading ? 'spin' : undefined} />
            </button>
          </div>
        </div>

        {error && (
          <div className="gw-alert is-error">
            <AlertCircle size={14} />
            <span className="gw-alert-text">{error}</span>
            <button type="button" className="gw-btn-icon is-sm" onClick={() => setError(null)} aria-label="关闭错误">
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
            <span>正在检测本地 CLI 配置状态…</span>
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
          <p className="gw-foot-note">写入前自动备份原配置文件，卸载可一键还原至最近备份。</p>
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
    status.last_install_at ? `上次接入 ${formatTs(status.last_install_at)}` : '',
    status.backup_count > 0 ? `${status.backup_count} 个备份` : '',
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
            title="预览将要写入的内容（不修改文件）"
          >
            <Eye size={12.5} />
            <span>预览</span>
          </button>

          {!installed ? (
            <button
              type="button"
              className="gw-btn-primary"
              onClick={onInstall}
              disabled={installDisabled}
              title={
                codexNeedsModel
                  ? '请先在下方配置选项中选择默认模型'
                  : claudeNeedsProvider
                    ? '直连模式需先选择服务商'
                    : '写入配置（原文件自动备份）'
              }
            >
              {busy ? <Loader2 size={12.5} className="spin" /> : <PlugZap size={12.5} />}
              <span>{busy ? '处理中' : '一键接入'}</span>
            </button>
          ) : (
            <button
              type="button"
              className="gw-btn-danger"
              onClick={onUninstall}
              disabled={busy}
              title="卸载接入并还原最近一次备份"
            >
              {busy ? <Loader2 size={12.5} className="spin" /> : <Trash2 size={12.5} />}
              <span>{busy ? '处理中' : '卸载'}</span>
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
            <span>接入参数</span>
            {needsAttention && <span className="gw-need-dot" title="有待填写的必填项" />}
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
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
            </div>
            <button
              type="button"
              className="gw-btn-primary"
              onClick={onLaunch}
              disabled={launching}
              title="在新终端窗口启动"
            >
              {launching ? <Loader2 size={12.5} className="spin" /> : <Play size={12} />}
              <span>启动终端</span>
            </button>
          </div>

          <div className="gw-cmd-row">
            <input
              type="text"
              value={cwd}
              onChange={(e) => onCwdChange(e.target.value)}
              placeholder="工作区目录（可选，留空使用默认目录）"
              className="gw-input is-sm gw-mono"
              style={{ flex: 1 }}
              spellCheck={false}
            />
            <button
              type="button"
              className="gw-btn-icon is-bordered"
              onClick={onPickCwd}
              title="选择工作区目录"
              aria-label="选择工作区目录"
            >
              <FolderOpen size={13} />
            </button>
            {cwd && (
              <button
                type="button"
                className="gw-btn-icon is-bordered"
                onClick={() => onCwdChange('')}
                title="清除工作区目录"
                aria-label="清除工作区目录"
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
                <span>说明</span>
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
            title="网关：经本地转发（支持别名 / fallback / 用量统计）；直连：服务商地址与密钥直接写入配置"
          >
            接入模式
          </span>
          <select
            value={state.mode}
            onChange={(e) => onStateChange({ ...state, mode: e.target.value as CodexState['mode'] })}
            disabled={disabled}
            className="gw-select"
          >
            <option value="gateway">网关（本地转发）</option>
            <option value="direct" disabled={providers.length === 0}>
              直连服务商{providers.length === 0 ? '（无可用 OpenAI 服务商）' : ''}
            </option>
          </select>
        </label>

        {direct && (
          <label className="gw-opt-field">
            <span className="gw-opt-label">目标服务商</span>
            <select
              value={state.directProvider}
              onChange={(e) => onStateChange({ ...state, directProvider: e.target.value })}
              disabled={disabled || providers.length === 0}
              className={`gw-select ${needProvider ? 'is-invalid' : ''}`}
            >
              <option value="">— 请选择 —</option>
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
            title="必填：不选会导致 Codex 使用内置默认模型而返回 404"
          >
            默认模型 *
          </span>
          <select
            value={state.defaultModel}
            onChange={(e) => onStateChange({ ...state, defaultModel: e.target.value })}
            disabled={disabled || availableModels.length === 0 || (direct && !state.directProvider)}
            className={`gw-select ${needSelect ? 'is-invalid' : ''}`}
          >
            <option value="">— 必选 —</option>
            {!direct && aliases.length > 0 && (
              <optgroup label="别名">
                {aliases.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.id}
                  </option>
                ))}
              </optgroup>
            )}
            {concrete.length > 0 && (
              <optgroup label={direct ? '该服务商的模型' : '模型'}>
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
          <span className="gw-opt-label">推理强度</span>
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
          该服务商未配置 API Key，仅免鉴权端点可用。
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
            title="网关：经本地转发（支持别名 / fallback / 协议互转 / 用量统计）；直连：仅支持 Anthropic 协议服务商"
          >
            接入模式
          </span>
          <select
            value={state.mode}
            onChange={(e) => onStateChange({ ...state, mode: e.target.value as ClaudeState['mode'] })}
            disabled={disabled}
            className="gw-select"
          >
            <option value="gateway">网关（本地转发）</option>
            <option value="direct" disabled={providers.length === 0}>
              直连服务商{providers.length === 0 ? '（无可用 Anthropic 服务商）' : ''}
            </option>
          </select>
        </label>

        {direct && (
          <label className="gw-opt-field">
            <span className="gw-opt-label">目标服务商</span>
            <select
              value={state.directProvider}
              onChange={(e) => onStateChange({ ...state, directProvider: e.target.value })}
              disabled={disabled || providers.length === 0}
              className={`gw-select ${needProvider ? 'is-invalid' : ''}`}
            >
              <option value="">— 请选择 —</option>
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
            <span className="gw-opt-label">{role.charAt(0).toUpperCase() + role.slice(1)} 角色</span>
            <select
              value={models[role]}
              onChange={(e) => onModelsChange({ ...models, [role]: e.target.value })}
              disabled={modelsDisabled}
              className="gw-select"
            >
              <option value="">默认</option>
              {!direct && aliases.length > 0 && (
                <optgroup label="别名">
                  {aliases.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id}
                    </option>
                  ))}
                </optgroup>
              )}
              {concrete.length > 0 && (
                <optgroup label={direct ? '该服务商的模型' : '模型'}>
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
          该服务商未配置 API Key，仅免鉴权端点可用。
        </div>
      )}
    </>
  )
}

function StatusBadge({ state }: { state: GatewayInstallerState }) {
  const map: Record<GatewayInstallerState, { cls: string; label: string; icon: React.ReactNode }> = {
    not_installed: { cls: 'is-none', label: '未接入', icon: <Plug size={10.5} /> },
    installed_pointing_to_us: { cls: 'is-ok', label: '已接入', icon: <CheckCircle2 size={10.5} /> },
    installed_pointing_elsewhere: { cls: 'is-warn', label: '指向其他', icon: <AlertCircle size={10.5} /> },
    external_modified: { cls: 'is-err', label: '外部改动过', icon: <AlertCircle size={10.5} /> },
    error: { cls: 'is-err', label: '异常', icon: <AlertCircle size={10.5} /> },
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
      <div className="gw-modal-card" role="dialog" aria-modal="true" aria-label={`预览 ${installerName} 接入`}>
        <div className="gw-modal-head">
          <span>配置变更预览 · {installerName}</span>
          <button type="button" className="gw-btn-icon" onClick={onClose} aria-label="关闭预览">
            <X size={15} />
          </button>
        </div>
        <div className="gw-modal-body">
          <div className="gw-modal-meta">
            <div>
              目标文件：<code className="gw-inline-code">{data.target_path}</code>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {data.will_create && <span className="gw-meta-chip is-allow">将新建配置文件</span>}
              {data.will_modify && <span className="gw-meta-chip">将修改现有配置</span>}
              {!data.will_create && !data.will_modify && (
                <span className="gw-meta-chip is-allow">当前已是目标配置，无需变更</span>
              )}
              {data.will_backup_to && (
                <span className="gw-field-hint">
                  备份路径：<code className="gw-inline-code">{data.will_backup_to}</code>
                </span>
              )}
            </div>
            {data.external_modified && (
              <div style={{ color: 'var(--gw-danger)' }}>
                文件被外部改动过，正式写入前将再次请您确认。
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
