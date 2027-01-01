import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  BookOpen,
  Check,
  ChevronDown,
  Clock,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  Lock,
  Map as MapIcon,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Search,
  Sparkles,
  Terminal,
  Workflow,
  X,
} from 'lucide-react'
import { getSessionWorkspace } from '../../api/chat'
import {
  archiveLryItem,
  fixLryHealth,
  formatApproxTokens,
  formatChars,
  formatRelativeTime,
  getLryArchivedFile,
  getLryCodemap,
  getLryMemoryFile,
  getLryNotes,
  getLryRule,
  getLryStatus,
  getLryWorkflow,
  initLryWorkspace,
  listLryArchive,
  listLryMemory,
  listLryRules,
  listLryWorkflows,
  openWorkspaceFolder,
  restoreLryItem,
  saveLryCodemap,
  saveLryMemoryFile,
  saveLryNotes,
  saveLryRule,
  saveLryWorkflow,
  type LryArchiveDetail,
  type LryArchiveKind,
  type LryArchiveListItem,
  type LryCodemapResponse,
  type LryHealthIssue,
  type LryInjectionStatus,
  type LryMemoryDetail,
  type LryMemoryListItem,
  type LryNotesResponse,
  type LryRuleDetail,
  type LryRuleListItem,
  type LryStatus,
  type LryWorkflowDetail,
  type LryWorkflowListItem,
} from '../../api/lry'
import { getRuntime } from '../../runtime'
import { renderChatMarkdown } from '../chatMarkdown'
import {
  AuditTimelineDrawer,
  CompiledPromptDrawer,
  CreateAssetModal,
  type CreateAssetKind,
} from './lry/LryWorkspaceDrawers'
import './LryWorkspacePanel.css'
import { useI18n, t as tGlobal } from '../../i18n'

/* ============================================================================
   常量与工具函数
   ============================================================================ */

type LryTabKey = 'rules' | 'workflows' | 'notes' | 'memory' | 'codemap' | 'archive'
type RuleFilterKey = 'all' | 'critical' | 'high' | 'issues'

const RECENT_WORKSPACES_KEY = 'lry_recent_workspaces'
const NARROW_WIDTH_PX = 700

const SEVERITY_META: Record<string, { label: string; dotClass: string; badgeClass: string }> = {
  critical: { get label() { return tGlobal('settingsOps.lry.severity.critical') }, dotClass: 'is-critical', badgeClass: 'lry-badge-critical' },
  high: { get label() { return tGlobal('settingsOps.lry.severity.high') }, dotClass: 'is-high', badgeClass: 'lry-badge-high' },
  warning: { get label() { return tGlobal('settingsOps.lry.severity.warning') }, dotClass: 'is-warning', badgeClass: 'lry-badge-warn' },
  info: { get label() { return tGlobal('settingsOps.lry.severity.info') }, dotClass: 'is-info', badgeClass: 'lry-badge-neutral' },
  unknown: { get label() { return tGlobal('settingsOps.lry.severity.unknown') }, dotClass: 'is-info', badgeClass: 'lry-badge-neutral' },
}

const MEMORY_KIND_LABEL: Record<string, string> = {
  get adr() { return tGlobal('settingsOps.lry.memKind.adr') },
  get insight() { return tGlobal('settingsOps.lry.memKind.insight') },
  get handover() { return tGlobal('settingsOps.lry.memKind.handover') },
  get note() { return tGlobal('settingsOps.lry.memKind.note') },
}

const ARCHIVE_KIND_LABEL: Record<LryArchiveKind, string> = {
  get rule() { return tGlobal('settingsOps.lry.archKind.rule') },
  get workflow() { return tGlobal('settingsOps.lry.archKind.workflow') },
  get memory() { return tGlobal('settingsOps.lry.archKind.memory') },
}

function getBasename(path?: string | null): string {
  if (!path) return tGlobal('settingsOps.lry.unknownWorkspace')
  const clean = path.replace(/[\\/]+$/, '')
  const parts = clean.split(/[\\/]/)
  return parts[parts.length - 1] || clean
}

function readRecentWorkspaces(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_WORKSPACES_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
  } catch {
    return []
  }
}

function pushRecentWorkspace(path: string): string[] {
  const norm = path.trim()
  if (!norm) return readRecentWorkspaces()
  const prev = readRecentWorkspaces().filter((p) => p.toLowerCase() !== norm.toLowerCase())
  const next = [norm, ...prev].slice(0, 10)
  try {
    localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(next))
  } catch {
    /* ignore */
  }
  return next
}

function extractLeadingIndex(slug: string): string | null {
  const m = slug.match(/^(\d{2,3})[-_]/)
  return m ? m[1] : null
}

/**
 * 剥离 Markdown 正文开头的单个 `# H1` 标题，避免与文档头部的主标题重复堆叠。
 * 返回：{ heading, body }
 */
function splitLeadingHeading(markdown: string): { heading: string | null; body: string } {
  const trimmed = (markdown || '').replace(/^\s+/, '')
  const match = trimmed.match(/^#\s+([^\r\n]+)(?:\r?\n+|$)/)
  if (!match) return { heading: null, body: markdown }
  return {
    heading: match[1].trim(),
    body: trimmed.slice(match[0].length),
  }
}

function renderInjectionBadge(status?: LryInjectionStatus, injectedChars?: number, totalChars?: number) {
  if (status === 'dropped') {
    return <span className="lry-badge lry-badge-critical">{tGlobal('settingsOps.lry.badge.dropped')}</span>
  }
  if (status === 'truncated') {
    const ratio =
      injectedChars !== undefined && totalChars ? `${formatChars(injectedChars)}/${formatChars(totalChars)}` : tGlobal('settingsOps.lry.badge.truncatedPartial')
    return (
      <span className="lry-badge lry-badge-high" title={tGlobal('settingsOps.lry.badge.truncatedTitle', { ratio: ratio })}>
        {tGlobal('settingsOps.lry.badge.truncated')}
      </span>
    )
  }
  if (status === 'empty') {
    return <span className="lry-badge lry-badge-neutral">{tGlobal('settingsOps.lry.badge.empty')}</span>
  }
  return <span className="lry-badge lry-badge-ok">{tGlobal('settingsOps.lry.badge.injected')}</span>
}

interface ToastState {
  message: string
  undo?: { label: string; run: () => Promise<void> }
}

/* ============================================================================
   主组件：.lry/ 项目认知工作区
   ============================================================================ */

export default function LryWorkspacePanel({
  activeSessionId,
}: {
  activeSessionId?: string | null
}) {
  const { t: tr } = useI18n()
  const shellRef = useRef<HTMLDivElement>(null)
  const [isNarrow, setIsNarrow] = useState(false)

  // 工作区切换态（null 表示后端默认根；优先同步当前活跃会话的本地工作区）
  const [workspaceOverride, setWorkspaceOverride] = useState<string | null>(null)
  const [recentWorkspaces, setRecentWorkspaces] = useState<string[]>(() => readRecentWorkspaces())
  const [wsPopoverOpen, setWsPopoverOpen] = useState(false)
  const [healthPopoverOpen, setHealthPopoverOpen] = useState(false)
  const [manualWsInput, setManualWsInput] = useState('')
  const [wsSwitchErr, setWsSwitchErr] = useState<string | null>(null)

  const [status, setStatus] = useState<LryStatus | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusErr, setStatusErr] = useState<string | null>(null)
  const [tab, setTab] = useState<LryTabKey>('rules')
  const [refreshTick, setRefreshTick] = useState(0)

  // 抽屉 / 弹层 / 轻提示
  const [promptDrawerOpen, setPromptDrawerOpen] = useState(false)
  const [auditDrawerOpen, setAuditDrawerOpen] = useState(false)
  const [createKind, setCreateKind] = useState<CreateAssetKind | null>(null)
  const [pendingFocusId, setPendingFocusId] = useState<string | null>(null)
  const [pendingFocusPrivate, setPendingFocusPrivate] = useState(false)
  const [fixingAction, setFixingAction] = useState<string | null>(null)
  const [initBusy, setInitBusy] = useState(false)
  const [toast, setToast] = useState<ToastState | null>(null)
  const toastTimerRef = useRef<number | null>(null)

  const showToast = useCallback((next: ToastState) => {
    setToast(next)
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current)
    toastTimerRef.current = window.setTimeout(() => setToast(null), next.undo ? 5200 : 2400)
  }, [])

  // 监听容器宽度切换窄屏模式
  useEffect(() => {
    const el = shellRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 1000
      setIsNarrow(w < NARROW_WIDTH_PX)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // 若用户打开工作区页且当前会话绑定了本地项目目录，自动同步一次
  const syncedSessionRef = useRef<string | null>(null)
  useEffect(() => {
    if (!activeSessionId || syncedSessionRef.current === activeSessionId) return
    syncedSessionRef.current = activeSessionId
    let cancelled = false
    getSessionWorkspace(activeSessionId)
      .then((ws) => {
        if (cancelled) return
        const wp = ws.workspace_path?.trim()
        if (wp && !wp.startsWith('ssh://')) {
          setWorkspaceOverride(wp)
          setRecentWorkspaces(pushRecentWorkspace(wp))
        }
      })
      .catch(() => {
        /* 静默回退默认根 */
      })
    return () => {
      cancelled = true
    }
  }, [activeSessionId])

  // 加载工作区总览
  const refreshStatus = useCallback(async () => {
    setStatusLoading(true)
    setStatusErr(null)
    try {
      const res = await getLryStatus(workspaceOverride)
      setStatus(res)
      if (res.workspace_root) {
        setRecentWorkspaces(pushRecentWorkspace(res.workspace_root))
      }
    } catch (e) {
      setStatusErr(e instanceof Error ? e.message : String(e))
    } finally {
      setStatusLoading(false)
    }
  }, [workspaceOverride])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus, refreshTick])

  const triggerRefreshAll = useCallback(() => {
    setRefreshTick((t) => t + 1)
  }, [])

  // 点击空白处关闭顶栏浮层
  useEffect(() => {
    if (!wsPopoverOpen && !healthPopoverOpen) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.lry-popover') || target?.closest('.lry-ws-trigger') || target?.closest('.lry-health-pill')) {
        return
      }
      setWsPopoverOpen(false)
      setHealthPopoverOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setWsPopoverOpen(false)
        setHealthPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [wsPopoverOpen, healthPopoverOpen])

  const handleSelectWorkspace = useCallback(
    async (path: string | null) => {
      setWsSwitchErr(null)
      try {
        const res = await getLryStatus(path)
        setWorkspaceOverride(path)
        setStatus(res)
        if (res.workspace_root) {
          setRecentWorkspaces(pushRecentWorkspace(res.workspace_root))
        }
        setWsPopoverOpen(false)
        setManualWsInput('')
        setRefreshTick((t) => t + 1)
      } catch (e) {
        setWsSwitchErr(e instanceof Error ? e.message : String(e))
      }
    },
    [],
  )

  const handlePickFolder = useCallback(async () => {
    setWsSwitchErr(null)
    try {
      const runtime = await getRuntime()
      const picked = await runtime.dialog.pickDirectory({
        title: tr('settingsOps.lry.pickDirTitle'),
        defaultPath: status?.workspace_root || undefined,
      })
      if (picked) {
        await handleSelectWorkspace(picked)
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setWsSwitchErr(
        msg.includes('pickDirectory') || msg.includes('不可用')
          ? tr('settingsOps.lry.pickDirUnsupported')
          : msg,
      )
    }
  }, [handleSelectWorkspace, status?.workspace_root])

  const handleInitWorkspace = useCallback(async () => {
    setInitBusy(true)
    try {
      await initLryWorkspace(workspaceOverride)
      showToast({ message: tr('settingsOps.lry.initSuccess') })
      triggerRefreshAll()
    } catch (e) {
      showToast({ message: tr('settingsOps.lry.initFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setInitBusy(false)
    }
  }, [workspaceOverride, showToast, triggerRefreshAll])

  const handleHealthFix = useCallback(
    async (issue: LryHealthIssue) => {
      if (!issue.fix_action) return
      setFixingAction(issue.fix_action)
      try {
        await fixLryHealth(issue.fix_action, workspaceOverride)
        showToast({
          message:
            issue.fix_action === 'sync_index'
              ? tr('settingsOps.lry.fixSyncIndex')
              : tr('settingsOps.lry.fixImportCodemap'),
        })
        if (issue.fix_action === 'import_codemap') {
          setTab('codemap')
        }
        setHealthPopoverOpen(false)
        triggerRefreshAll()
      } catch (e) {
        showToast({ message: tr('settingsOps.lry.fixFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
      } finally {
        setFixingAction(null)
      }
    },
    [workspaceOverride, showToast, triggerRefreshAll],
  )

  const budget = status?.budget
  const rulesPct = budget && budget.rules_max_chars > 0
    ? Math.min(100, Math.round((budget.rules_chars / budget.rules_max_chars) * 100))
    : 0
  const budgetTone: 'ok' | 'warn' | 'danger' =
    (budget?.rules_dropped_count ?? 0) > 0 || (budget?.rules_truncated_count ?? 0) > 0
      ? 'danger'
      : rulesPct >= 80
        ? 'warn'
        : 'ok'

  const healthIssues = status?.health ?? []
  const hasHealthError = healthIssues.some((h) => h.level === 'error')
  const activeWsPath = status?.workspace_root ?? workspaceOverride ?? ''

  const mergedWorkspaceOptions = useMemo(() => {
    const list: string[] = []
    const pushUnique = (p?: string | null) => {
      if (!p) return
      if (!list.some((x) => x.toLowerCase() === p.toLowerCase())) list.push(p)
    }
    pushUnique(activeWsPath)
    pushUnique(status?.default_workspace_root)
    for (const r of recentWorkspaces) pushUnique(r)
    return list
  }, [activeWsPath, status?.default_workspace_root, recentWorkspaces])

  const nextRulePrefix = useMemo(() => {
    const nextNum = (status?.counts?.rules ?? 0) + 1
    return String(nextNum).padStart(2, '0')
  }, [status?.counts?.rules])

  return (
    <div ref={shellRef} className={`lry-shell ${isNarrow ? 'is-narrow' : ''}`}>
      {/* ===================== 一体化顶区（定锚栏 + 轻胶囊导航） ===================== */}
      <div className="lry-header-shell">
        <header className="lry-topbar">
          <div className="lry-topbar-left">
            <button
              type="button"
              className={`lry-ws-trigger ${wsPopoverOpen ? 'is-open' : ''}`}
              onClick={() => {
                setWsPopoverOpen((v) => !v)
                setHealthPopoverOpen(false)
                setWsSwitchErr(null)
              }}
              title={activeWsPath || tr('settingsOps.lry.switchWorkspace')}
            >
              <span className="lry-ws-icon">
                <FolderOpen size={15} />
              </span>
              <span className="lry-ws-meta">
                <span className="lry-ws-title-row">
                  <span className="lry-ws-name">{getBasename(activeWsPath)}</span>
                  <span className="lry-ws-tag">.lry/</span>
                </span>
                {activeWsPath && <span className="lry-ws-path">{activeWsPath}</span>}
              </span>
              <ChevronDown size={13.5} className="lry-ws-chevron" />
            </button>
          </div>

          <div className="lry-topbar-right">
            {status?.exists && budget && (
              <button
                type="button"
                className={`lry-budget-pill ${
                  budgetTone === 'danger' ? 'is-danger' : budgetTone === 'warn' ? 'is-warn' : ''
                }`}
                onClick={() => setPromptDrawerOpen(true)}
                title={tr('settingsOps.lry.budgetTooltip', { rulesChars: formatChars(budget.rules_chars), rulesMax: formatChars(
                  budget.rules_max_chars,
                ), pct: rulesPct, wfChars: formatChars(budget.workflow_index_chars), notesChars: formatChars(
                  budget.notes_chars,
                ), notesMax: formatChars(budget.notes_max_chars) })}
              >
                <span className="lry-mini-meter" aria-hidden="true">
                  <span
                    className={`lry-mini-meter-fill ${
                      budgetTone === 'danger' ? 'is-danger' : budgetTone === 'warn' ? 'is-warn' : ''
                    }`}
                    style={{ width: `${Math.max(4, rulesPct)}%` }}
                  />
                </span>
                <span>
                  {formatChars(budget.rules_chars)} / {formatChars(budget.rules_max_chars)}
                </span>
              </button>
            )}

            {status?.exists && healthIssues.length > 0 && (
              <button
                type="button"
                className={`lry-health-pill ${hasHealthError ? 'is-error' : ''}`}
                onClick={() => {
                  setHealthPopoverOpen((v) => !v)
                  setWsPopoverOpen(false)
                }}
                title={tr('settingsOps.lry.healthTooltip')}
              >
                <AlertTriangle size={12.5} />
                <span>{tr('settingsOps.lry.healthCount', { count: healthIssues.length })}</span>
              </button>
            )}

            {status?.exists && (
              <>
                <button
                  type="button"
                  className="lry-icon-btn"
                  onClick={() => setPromptDrawerOpen(true)}
                  title={tr('settingsOps.lry.inspectPromptTitle')}
                >
                  <FileCode2 size={14.5} />
                </button>
                <button
                  type="button"
                  className="lry-icon-btn"
                  onClick={() => setAuditDrawerOpen(true)}
                  title={tr('settingsOps.lry.auditLogTitle')}
                >
                  <Clock size={14.5} />
                </button>
              </>
            )}

            <button
              type="button"
              className="lry-icon-btn"
              onClick={triggerRefreshAll}
              disabled={statusLoading}
              title={tr('settingsOps.lry.refreshTitle')}
            >
              <RefreshCw size={14} className={statusLoading ? 'spin' : ''} />
            </button>
          </div>
        </header>

        {/* 工作区切换浮层 */}
        {wsPopoverOpen && (
          <div className="lry-popover lry-popover-left" role="menu">
            <div className="lry-pop-section-label">{tr('settingsOps.lry.switchWorkspace')}</div>
            <div className="lry-pop-list">
              {mergedWorkspaceOptions.map((wsPath) => {
                const isCurrent = activeWsPath.toLowerCase() === wsPath.toLowerCase()
                const isDefault =
                  status?.default_workspace_root?.toLowerCase() === wsPath.toLowerCase()
                return (
                  <button
                    key={wsPath}
                    type="button"
                    className={`lry-pop-ws-item ${isCurrent ? 'is-active' : ''}`}
                    onClick={() => void handleSelectWorkspace(isDefault ? null : wsPath)}
                  >
                    <Folder size={14} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
                    <div className="lry-pop-ws-item-info">
                      <div className="lry-pop-ws-item-name">
                        <span>{getBasename(wsPath)}</span>
                        {isDefault && <span className="lry-badge lry-badge-neutral">{tr('settingsOps.lry.defaultBadge')}</span>}
                      </div>
                      <div className="lry-pop-ws-item-path">{wsPath}</div>
                    </div>
                    {isCurrent && <Check size={14} style={{ color: 'var(--lry-brand)', flexShrink: 0 }} />}
                  </button>
                )
              })}
            </div>

            <div className="lry-pop-divider" />

            <div className="lry-pop-input-row">
              <input
                className="lry-input"
                value={manualWsInput}
                onChange={(e) => setManualWsInput(e.target.value)}
                placeholder={tr('settingsOps.lry.pathPlaceholder')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && manualWsInput.trim()) {
                    void handleSelectWorkspace(manualWsInput.trim().replace(/^["']|["']$/g, ''))
                  }
                }}
              />
              <button
                type="button"
                className="lry-btn-ink"
                disabled={!manualWsInput.trim()}
                onClick={() =>
                  void handleSelectWorkspace(manualWsInput.trim().replace(/^["']|["']$/g, ''))
                }
              >
                {tr('settingsOps.lry.openBtn')}
              </button>
            </div>

            {wsSwitchErr && (
              <div style={{ marginTop: 7, fontSize: 11.5, color: 'var(--lry-critical)' }}>
                {wsSwitchErr}
              </div>
            )}

            <div className="lry-pop-divider" />

            <div className="lry-pop-actions">
              <button type="button" className="lry-btn-ghost" onClick={() => void handlePickFolder()}>
                <FolderOpen size={13} />
                {tr('settingsOps.lry.browseDir')}
              </button>
              {activeWsPath && (
                <>
                  <button
                    type="button"
                    className="lry-btn-ghost"
                    onClick={() => {
                      void openWorkspaceFolder(activeWsPath)
                      setWsPopoverOpen(false)
                    }}
                  >
                    {tr('settingsOps.lry.openInFolder')}
                  </button>
                  <button
                    type="button"
                    className="lry-btn-ghost"
                    onClick={() => {
                      void navigator.clipboard.writeText(activeWsPath)
                      showToast({ message: tr('settingsOps.lry.copiedPath') })
                      setWsPopoverOpen(false)
                    }}
                  >
                    <Copy size={12.5} />
                    {tr('settingsOps.lry.copyPath')}
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {/* 健康诊断浮层 */}
        {healthPopoverOpen && (
          <div className="lry-popover lry-popover-right" role="dialog" aria-label={tr('settingsOps.lry.healthAria')}>
            <div className="lry-pop-section-label">{tr('settingsOps.lry.healthDialogTitle', { count: healthIssues.length })}</div>
            {healthIssues.map((issue) => (
              <div key={issue.code} className="lry-health-item">
                <div className="lry-health-item-head">
                  <div className="lry-health-item-title">
                    <span
                      className={`lry-dot ${
                        issue.level === 'error'
                          ? 'is-critical'
                          : issue.level === 'warning'
                            ? 'is-high'
                            : 'is-info'
                      }`}
                    />
                    <span>{issue.title}</span>
                  </div>
                  {issue.fix_action && (
                    <button
                      type="button"
                      className="lry-btn-ink"
                      style={{ height: 24, padding: '0 9px', fontSize: 11 }}
                      disabled={fixingAction === issue.fix_action}
                      onClick={() => void handleHealthFix(issue)}
                    >
                      {fixingAction === issue.fix_action ? (
                        <Loader2 size={11} className="spin" />
                      ) : null}
                      {issue.fix_label || tr('settingsOps.lry.fixBtn')}
                    </button>
                  )}
                </div>
                <p className="lry-health-item-detail">{issue.detail}</p>
              </div>
            ))}
          </div>
        )}

        {/* 轻胶囊导航栏 */}
        <nav className="lry-navbar" aria-label={tr('settingsOps.lry.navAria')}>
          <div className="lry-nav-group">
            <button
              type="button"
              className={`lry-nav-tab ${tab === 'rules' ? 'is-active' : ''}`}
              onClick={() => setTab('rules')}
            >
              <ScrollText size={13.5} />
              <span>{tr('settingsOps.lry.archKind.rule')}</span>
              {status?.exists && (
                <span className="lry-nav-count">{status.counts?.rules ?? 0}</span>
              )}
            </button>

            <button
              type="button"
              className={`lry-nav-tab ${tab === 'workflows' ? 'is-active' : ''}`}
              onClick={() => setTab('workflows')}
            >
              <Workflow size={13.5} />
              <span>{tr('settingsOps.lry.archKind.workflow')}</span>
              {status?.exists && (
                <span className="lry-nav-count">{status.counts?.workflows ?? 0}</span>
              )}
            </button>

            <button
              type="button"
              className={`lry-nav-tab ${tab === 'notes' ? 'is-active' : ''}`}
              onClick={() => setTab('notes')}
            >
              <FileText size={13.5} />
              <span>{tr('settingsOps.lry.tab.notes')}</span>
              {status?.exists && (
                <span className={`lry-nav-presence ${status.has_notes ? '' : 'is-missing'}`} />
              )}
            </button>

            <button
              type="button"
              className={`lry-nav-tab ${tab === 'memory' ? 'is-active' : ''}`}
              onClick={() => setTab('memory')}
            >
              <BookOpen size={13.5} />
              <span>{tr('settingsOps.lry.archKind.memory')}</span>
              {status?.exists && (
                <span className="lry-nav-count">{status.counts?.memory ?? 0}</span>
              )}
              {status?.exists && (status.counts?.private_memory ?? 0) > 0 && (
                <span className="lry-nav-lock-count" title={tr('settingsOps.lry.privateLockTitle')}>
                  <Lock size={10} />
                  {status.counts?.private_memory}
                </span>
              )}
            </button>

            <button
              type="button"
              className={`lry-nav-tab ${tab === 'codemap' ? 'is-active' : ''}`}
              onClick={() => setTab('codemap')}
            >
              <MapIcon size={13.5} />
              <span>{tr('settingsOps.lry.tab.codemap')}</span>
              {status?.exists && (
                <span className={`lry-nav-presence ${status.has_codemap ? '' : 'is-missing'}`} />
              )}
            </button>
          </div>

          <div className="lry-nav-group lry-nav-right">
            <button
              type="button"
              className={`lry-nav-tab ${tab === 'archive' ? 'is-active' : ''}`}
              onClick={() => setTab('archive')}
            >
              <Archive size={13.5} />
              <span>{tr('settingsOps.lry.tab.archive')}</span>
              {status?.exists && (status.counts?.archived ?? 0) > 0 && (
                <span className="lry-nav-count">{status.counts?.archived}</span>
              )}
            </button>
          </div>
        </nav>
      </div>

      {/* ===================== 主内容舞台 ===================== */}
      <main className="lry-body">
        {statusLoading && !status ? (
          <div className="lry-empty">
            <Loader2 size={18} className="spin" />
            <span style={{ fontSize: 12.5 }}>{tr('settingsOps.lry.loadingWorkspace')}</span>
          </div>
        ) : statusErr ? (
          <div className="lry-empty">
            <div className="lry-empty-icon" style={{ color: 'var(--lry-critical)' }}>
              <AlertCircle size={20} />
            </div>
            <p className="lry-empty-title">{tr('settingsOps.lry.readErrorTitle')}</p>
            <p className="lry-empty-desc">{statusErr}</p>
            <div className="lry-empty-actions">
              <button type="button" className="lry-btn-ghost" onClick={triggerRefreshAll}>
                <RefreshCw size={13} />
                {tr('settingsOps.common.retry')}
              </button>
              {workspaceOverride && (
                <button
                  type="button"
                  className="lry-btn-ink"
                  onClick={() => void handleSelectWorkspace(null)}
                >
                  {tr('settingsOps.lry.switchDefaultBtn')}
                </button>
              )}
            </div>
          </div>
        ) : !status?.exists ? (
          <div className="lry-empty">
            <div className="lry-empty-icon">
              <FolderOpen size={20} />
            </div>
            <p className="lry-empty-title">{tr('settingsOps.lry.uninitTitle')}</p>
            <p className="lry-empty-desc">
              {tr('settingsOps.lry.uninitDesc')}
            </p>
            <div className="lry-empty-actions">
              <button
                type="button"
                className="lry-btn-ink"
                disabled={initBusy}
                onClick={() => void handleInitWorkspace()}
              >
                {initBusy ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
                {tr('settingsOps.lry.initBtn')}
              </button>
              <button
                type="button"
                className="lry-btn-ghost"
                onClick={() => setWsPopoverOpen(true)}
              >
                {tr('settingsOps.lry.switchOtherBtn')}
              </button>
            </div>
          </div>
        ) : (
          <>
            {tab === 'rules' && (
              <RulesSplitView
                workspace={workspaceOverride}
                refreshTick={refreshTick}
                focusSlug={pendingFocusId}
                onFocused={() => setPendingFocusId(null)}
                onOpenCreate={() => setCreateKind('rule')}
                onMutated={triggerRefreshAll}
                showToast={showToast}
              />
            )}
            {tab === 'workflows' && (
              <WorkflowsSplitView
                workspace={workspaceOverride}
                refreshTick={refreshTick}
                focusName={pendingFocusId}
                onFocused={() => setPendingFocusId(null)}
                onOpenCreate={() => setCreateKind('workflow')}
                onMutated={triggerRefreshAll}
                showToast={showToast}
              />
            )}
            {tab === 'notes' && (
              <SingleDocView
                kind="notes"
                workspace={workspaceOverride}
                refreshTick={refreshTick}
                onMutated={triggerRefreshAll}
                showToast={showToast}
              />
            )}
            {tab === 'memory' && (
              <MemorySplitView
                workspace={workspaceOverride}
                refreshTick={refreshTick}
                focusFilename={pendingFocusId}
                focusPrivate={pendingFocusPrivate}
                onFocused={() => {
                  setPendingFocusId(null)
                  setPendingFocusPrivate(false)
                }}
                onOpenCreate={() => setCreateKind('memory')}
                onMutated={triggerRefreshAll}
                showToast={showToast}
              />
            )}
            {tab === 'codemap' && (
              <SingleDocView
                kind="codemap"
                workspace={workspaceOverride}
                refreshTick={refreshTick}
                importableSource={status.codemap_import_source}
                onMutated={triggerRefreshAll}
                showToast={showToast}
              />
            )}
            {tab === 'archive' && (
              <ArchiveSplitView
                workspace={workspaceOverride}
                refreshTick={refreshTick}
                onRestored={(restoredKind) => {
                  triggerRefreshAll()
                  if (restoredKind === 'rule') setTab('rules')
                  else if (restoredKind === 'workflow') setTab('workflows')
                  else if (restoredKind === 'memory') setTab('memory')
                }}
                showToast={showToast}
              />
            )}
          </>
        )}
      </main>

      {/* ===================== 抽屉 / 弹层 / 轻提示 ===================== */}
      <CompiledPromptDrawer
        open={promptDrawerOpen}
        workspace={workspaceOverride}
        onClose={() => setPromptDrawerOpen(false)}
      />

      <AuditTimelineDrawer
        open={auditDrawerOpen}
        workspace={workspaceOverride}
        onClose={() => setAuditDrawerOpen(false)}
      />

      <CreateAssetModal
        kind={createKind}
        workspace={workspaceOverride}
        nextRulePrefix={nextRulePrefix}
        onClose={() => setCreateKind(null)}
        onCreated={(createdId, createdPrivate) => {
          setPendingFocusId(createdId)
          setPendingFocusPrivate(Boolean(createdPrivate))
          if (createKind === 'rule') setTab('rules')
          else if (createKind === 'workflow') setTab('workflows')
          else if (createKind === 'memory') setTab('memory')
          showToast({ message: tr('settingsOps.lry.createdAndSynced') })
          triggerRefreshAll()
        }}
      />

      {toast && (
        <div className="lry-toast" role="status">
          <span>{toast.message}</span>
          {toast.undo && (
            <button
              type="button"
              className="lry-toast-action"
              onClick={() => {
                const run = toast.undo?.run
                setToast(null)
                if (run) void run()
              }}
            >
              {toast.undo.label}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/* ============================================================================
   通用组件：杂志级 Markdown 阅读器 & 轻编辑器
   ============================================================================ */

function EditorialBody({
  markdown,
  editing,
  draft,
  onDraftChange,
  onSave,
  onCancel,
  saving,
  cacheHint,
  centered = false,
}: {
  markdown: string
  editing: boolean
  draft: string
  onDraftChange: (v: string) => void
  onSave: () => Promise<void>
  onCancel: () => void
  saving: boolean
  cacheHint?: string
  centered?: boolean
}) {
  const { t: tr } = useI18n()
  const [previewDraft, setPreviewDraft] = useState(false)

  useEffect(() => {
    if (!editing) setPreviewDraft(false)
  }, [editing])

  const renderedHtml = useMemo(() => {
    const source = editing ? draft : markdown
    return renderChatMarkdown(source || '')
  }, [editing, draft, markdown])

  if (!editing) {
    return (
      <div className={`lry-doc-scroll ${centered ? 'is-centered' : ''}`}>
        <article
          className="lry-prose"
          dangerouslySetInnerHTML={{ __html: renderedHtml }}
        />
      </div>
    )
  }

  return (
    <div className={`lry-editor-shell ${centered ? 'is-centered' : ''}`}>
      <div className="lry-editor-inner">
        {previewDraft ? (
          <div
            style={{
              flex: '1 1 0',
              minHeight: 0,
              overflowY: 'auto',
              padding: '16px 20px',
              borderRadius: 10,
              border: '1px solid var(--lry-line)',
              background: 'var(--lry-surface)',
            }}
          >
            <article
              className="lry-prose"
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          </div>
        ) : (
          <textarea
            className="lry-editor-textarea"
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                e.preventDefault()
                void onSave()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                onCancel()
              }
            }}
            spellCheck={false}
          />
        )}

        <div className="lry-editor-footer">
          <div className="lry-editor-hint">
            <span>{formatChars(draft.trim().length)}</span>
            <span>·</span>
            <span>{formatApproxTokens(draft.trim().length)}</span>
            {cacheHint && (
              <>
                <span>·</span>
                <span>{cacheHint}</span>
              </>
            )}
          </div>
          <div className="lry-editor-btns">
            <button
              type="button"
              className="lry-btn-ghost"
              onClick={() => setPreviewDraft((v) => !v)}
            >
              {previewDraft ? <Edit3 size={12.5} /> : <Eye size={12.5} />}
              {previewDraft ? tr('settingsOps.lry.editor.backSource') : tr('settingsOps.lry.editor.preview')}
            </button>
            <button type="button" className="lry-btn-ghost" onClick={onCancel} disabled={saving}>
              {tr('settingsOps.common.cancel')}
            </button>
            <button
              type="button"
              className="lry-btn-ink"
              onClick={() => void onSave()}
              disabled={saving || !draft.trim()}
            >
              {saving ? <Loader2 size={12.5} className="spin" /> : <Save size={12.5} />}
              {tr('settingsOps.lry.editor.saveShortcut')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/* ============================================================================
   1. 规则（Rules）主从双栏视图
   ============================================================================ */

function RulesSplitView({
  workspace,
  refreshTick,
  focusSlug,
  onFocused,
  onOpenCreate,
  onMutated,
  showToast,
}: {
  workspace: string | null
  refreshTick: number
  focusSlug: string | null
  onFocused: () => void
  onOpenCreate: () => void
  onMutated: () => void
  showToast: (t: ToastState) => void
}) {
  const { t: tr } = useI18n()
  const [items, setItems] = useState<LryRuleListItem[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<RuleFilterKey>('all')
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null)
  const [detail, setDetail] = useState<LryRuleDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)

  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)

  useEffect(() => {
    let cancelled = false
    setErr(null)
    listLryRules(workspace)
      .then((res) => {
        if (cancelled) return
        setItems(res.items)
        if (focusSlug && res.items.some((x) => x.slug === focusSlug)) {
          setSelectedSlug(focusSlug)
          onFocused()
        } else {
          setSelectedSlug((prev) =>
            prev && res.items.some((x) => x.slug === prev) ? prev : res.items[0]?.slug ?? null,
          )
        }
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [workspace, refreshTick, focusSlug, onFocused])

  useEffect(() => {
    if (!selectedSlug) {
      setDetail(null)
      setEditing(false)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setEditing(false)
    getLryRule(selectedSlug, workspace)
      .then((d) => {
        if (!cancelled) {
          setDetail(d)
          setDraft(d.content)
        }
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedSlug, workspace, refreshTick])

  const issueCount = useMemo(() => {
    if (!items) return 0
    return items.filter(
      (i) =>
        i.injection_status === 'truncated' ||
        i.injection_status === 'dropped' ||
        i.has_frontmatter === false ||
        i.severity === 'unknown',
    ).length
  }, [items])

  const filteredItems = useMemo(() => {
    if (!items) return []
    const q = query.trim().toLowerCase()
    return items.filter((item) => {
      if (filter === 'critical' && item.severity.toLowerCase() !== 'critical') return false
      if (filter === 'high' && item.severity.toLowerCase() !== 'high') return false
      if (filter === 'issues') {
        const hasIssue =
          item.injection_status === 'truncated' ||
          item.injection_status === 'dropped' ||
          item.has_frontmatter === false ||
          item.severity === 'unknown'
        if (!hasIssue) return false
      }
      if (!q) return true
      const hay = `${item.slug} ${item.title ?? ''} ${item.topic ?? ''} ${item.preview ?? ''} ${item.severity}`.toLowerCase()
      return hay.includes(q)
    })
  }, [items, query, filter])

  const handleSave = async () => {
    if (!selectedSlug) return
    setSaving(true)
    try {
      const updated = await saveLryRule(selectedSlug, draft, workspace)
      setDetail(updated)
      setDraft(updated.content)
      setEditing(false)
      showToast({ message: tr('settingsOps.lry.rules.saved', { slug: selectedSlug }) })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.common.saveFailedDetail', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setSaving(false)
    }
  }

  const handleArchive = async () => {
    if (!selectedSlug) return
    const slugToArchive = selectedSlug
    setArchiving(true)
    try {
      await archiveLryItem('rule', slugToArchive, workspace)
      showToast({
        message: tr('settingsOps.lry.rules.archived', { slug: slugToArchive }),
        undo: {
          label: tr('settingsOps.lry.undo'),
          run: async () => {
            await restoreLryItem('rule', slugToArchive, workspace)
            setSelectedSlug(slugToArchive)
            onMutated()
          },
        },
      })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.lry.archiveFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setArchiving(false)
    }
  }

  if (err) {
    return (
      <div className="lry-empty">
        <p className="lry-empty-desc" style={{ color: 'var(--lry-critical)' }}>{err}</p>
      </div>
    )
  }

  if (!items) {
    return (
      <div className="lry-empty">
        <Loader2 size={18} className="spin" />
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className="lry-empty">
        <div className="lry-empty-icon">
          <ScrollText size={20} />
        </div>
        <p className="lry-empty-title">{tr('settingsOps.lry.rules.emptyTitle')}</p>
        <p className="lry-empty-desc">
          {tr('settingsOps.lry.rules.emptyDesc')}
        </p>
        <div className="lry-empty-actions">
          <button type="button" className="lry-btn-ink" onClick={onOpenCreate}>
            <Plus size={13} />
            {tr('settingsOps.lry.rules.createFirst')}
          </button>
        </div>
      </div>
    )
  }

  const sevKey = (detail?.severity || 'unknown').toLowerCase()
  const sevMeta = SEVERITY_META[sevKey] ?? SEVERITY_META.unknown
  const splitRuleDoc = splitLeadingHeading(detail?.body ?? detail?.content ?? '')
  const ruleHeadline = splitRuleDoc.heading || detail?.title || detail?.slug || ''
  const ruleTopicTag =
    detail?.frontmatter?.topic && detail.frontmatter.topic !== ruleHeadline
      ? detail.frontmatter.topic
      : null

  return (
    <div className="lry-split">
      {/* 左栏：浮动圆角胶囊索引 */}
      <aside className="lry-rail">
        <div className="lry-rail-head">
          <div className="lry-rail-toolbar">
            <div className="lry-search-box">
              <Search size={13} className="lry-search-icon" />
              <input
                className="lry-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr('settingsOps.lry.rules.searchPlaceholder')}
              />
              {query && (
                <button type="button" className="lry-search-clear" onClick={() => setQuery('')}>
                  <X size={11} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="lry-icon-btn"
              onClick={onOpenCreate}
              title={tr('settingsOps.lry.rules.createTitle')}
            >
              <Plus size={15} />
            </button>
          </div>

          <div className="lry-rail-filters">
            <button
              type="button"
              className={`lry-filter-chip ${filter === 'all' ? 'is-active' : ''}`}
              onClick={() => setFilter('all')}
            >
              {tr('settingsOps.obs.range.all')} {items.length}
            </button>
            <button
              type="button"
              className={`lry-filter-chip ${filter === 'critical' ? 'is-active' : ''}`}
              onClick={() => setFilter('critical')}
            >
              <span className="lry-dot is-critical" />
              {tr('settingsOps.lry.severity.critical')}
            </button>
            <button
              type="button"
              className={`lry-filter-chip ${filter === 'high' ? 'is-active' : ''}`}
              onClick={() => setFilter('high')}
            >
              <span className="lry-dot is-high" />
              {tr('settingsOps.lry.severity.high')}
            </button>
            {issueCount > 0 && (
              <button
                type="button"
                className={`lry-filter-chip ${filter === 'issues' ? 'is-active' : ''}`}
                onClick={() => setFilter('issues')}
              >
                {tr('settingsOps.lry.rules.filterIssues', { count: issueCount })}
              </button>
            )}
          </div>
        </div>

        <div className="lry-list">
          {filteredItems.length === 0 ? (
            <div className="lry-rail-empty">{tr('settingsOps.lry.rules.noMatch', { query: query || filter })}</div>
          ) : (
            filteredItems.map((item) => {
              const sm = SEVERITY_META[item.severity.toLowerCase()] ?? SEVERITY_META.unknown
              const idxPrefix = extractLeadingIndex(item.slug)
              const isSelected = selectedSlug === item.slug
              const displayTitle = item.title || item.topic || item.slug
              return (
                <button
                  key={item.slug}
                  type="button"
                  className={`lry-row ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => setSelectedSlug(item.slug)}
                >
                  <div className="lry-row-top">
                    <span className={`lry-dot ${sm.dotClass}`} title={sm.label} />
                    <span className="lry-row-title">{displayTitle}</span>
                    {item.injection_status === 'dropped' && (
                      <span className="lry-badge lry-badge-critical">{tr('settingsOps.lry.badge.dropped')}</span>
                    )}
                    {item.injection_status === 'truncated' && (
                      <span className="lry-badge lry-badge-high">{tr('settingsOps.lry.badge.truncatedShort')}</span>
                    )}
                    {item.injection_status === 'injected' && item.has_frontmatter === false && (
                      <span className="lry-badge lry-badge-neutral">{tr('settingsOps.lry.badge.noFrontmatter')}</span>
                    )}
                  </div>
                  <div className="lry-row-sub">
                    <span className="lry-row-slug">
                      {idxPrefix ? `#${idxPrefix} · ` : ''}
                      {formatChars(item.chars ?? 0)}
                    </span>
                    <span className="lry-row-date">
                      {item.added || formatRelativeTime(item.mtime)}
                    </span>
                  </div>
                </button>
              )
            })
          )}
        </div>
      </aside>

      {/* 右栏：阅读与共编 */}
      <section className="lry-stage">
        {detailLoading && !detail ? (
          <div className="lry-empty">
            <Loader2 size={18} className="spin" />
          </div>
        ) : !detail ? (
          <div className="lry-empty">
            <span style={{ fontSize: 12.5 }}>{tr('settingsOps.lry.rules.selectPrompt')}</span>
          </div>
        ) : (
          <>
            <header className="lry-doc-header">
              <div className="lry-doc-header-inner">
                <div className="lry-doc-crumb-row">
                  <button
                    type="button"
                    className="lry-doc-crumb"
                    title={tr('settingsOps.lry.rules.copyAbsPathTitle')}
                    onClick={() => {
                      void navigator.clipboard.writeText(detail.path)
                      setCopiedPath(true)
                      window.setTimeout(() => setCopiedPath(false), 1500)
                    }}
                  >
                    <span>.lry/rules/{detail.slug}.md</span>
                    {copiedPath ? <Check size={11.5} /> : <Copy size={11} style={{ opacity: 0.65 }} />}
                  </button>

                  <div className="lry-doc-actions">
                    {!editing && (
                      <>
                        <button
                          type="button"
                          className="lry-btn-ghost"
                          onClick={() => {
                            setDraft(detail.content)
                            setEditing(true)
                          }}
                        >
                          <Edit3 size={12.5} />
                          {tr('settingsOps.common.edit')}
                        </button>
                        <button
                          type="button"
                          className="lry-btn-ghost lry-btn-danger-ghost"
                          disabled={archiving}
                          onClick={() => void handleArchive()}
                          title={tr('settingsOps.lry.rules.disableTitle')}
                        >
                          {archiving ? <Loader2 size={12.5} className="spin" /> : <Archive size={12.5} />}
                          {tr('settingsOps.lry.rules.disableBtn')}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <h2 className="lry-doc-title">{ruleHeadline}</h2>

                <div className="lry-meta-strip">
                  <span className={`lry-badge ${sevMeta.badgeClass}`}>
                    <span className={`lry-dot ${sevMeta.dotClass}`} style={{ width: 5, height: 5 }} />
                    {sevMeta.label}
                  </span>
                  {renderInjectionBadge(detail.injection_status, detail.injected_chars, detail.chars)}
                  {ruleTopicTag && (
                    <span className="lry-badge lry-badge-neutral">{ruleTopicTag}</span>
                  )}
                  <span className="lry-meta-mono">
                    {formatChars(detail.chars ?? detail.content.length)} · {formatApproxTokens(detail.chars ?? detail.content.length)}
                  </span>
                  {detail.frontmatter?.added && (
                    <>
                      <span className="lry-meta-sep">·</span>
                      <span>{detail.frontmatter.added}</span>
                    </>
                  )}
                  {detail.frontmatter?.by && (
                    <>
                      <span className="lry-meta-sep">·</span>
                      <span>by {detail.frontmatter.by}</span>
                    </>
                  )}
                </div>
              </div>
            </header>

            {!editing && detail.injection_status === 'dropped' && (
              <div className="lry-inline-alert is-danger">
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  {tr('settingsOps.lry.rules.droppedLead')}<strong>{tr('settingsOps.lry.rules.droppedStrong')}</strong>{tr('settingsOps.lry.rules.droppedTail')}
                </span>
              </div>
            )}

            {!editing && detail.injection_status === 'truncated' && (
              <div className="lry-inline-alert">
                <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  {tr('settingsOps.lry.rules.truncatedLead')}<strong>{tr('settingsOps.lry.badge.truncatedPartial')}</strong>{tr('settingsOps.lry.rules.truncatedTail', { injected: formatChars(detail.injected_chars ?? 0), total: formatChars(detail.chars ?? 0) })}
                </span>
              </div>
            )}

            <EditorialBody
              markdown={splitRuleDoc.body}
              editing={editing}
              draft={draft}
              onDraftChange={setDraft}
              onSave={handleSave}
              onCancel={() => {
                setDraft(detail.content)
                setEditing(false)
              }}
              saving={saving}
              cacheHint={tr('settingsOps.lry.rules.cacheHint')}
            />
          </>
        )}
      </section>
    </div>
  )
}

/* ============================================================================
   2. 工作流（Workflows）主从双栏视图
   ============================================================================ */

function WorkflowsSplitView({
  workspace,
  refreshTick,
  focusName,
  onFocused,
  onOpenCreate,
  onMutated,
  showToast,
}: {
  workspace: string | null
  refreshTick: number
  focusName: string | null
  onFocused: () => void
  onOpenCreate: () => void
  onMutated: () => void
  showToast: (t: ToastState) => void
}) {
  const { t: tr } = useI18n()
  const [items, setItems] = useState<LryWorkflowListItem[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [detail, setDetail] = useState<LryWorkflowDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [copiedCmd, setCopiedCmd] = useState(false)

  useEffect(() => {
    let cancelled = false
    setErr(null)
    listLryWorkflows(workspace)
      .then((res) => {
        if (cancelled) return
        setItems(res.items)
        if (focusName && res.items.some((x) => x.name === focusName)) {
          setSelectedName(focusName)
          onFocused()
        } else {
          setSelectedName((prev) =>
            prev && res.items.some((x) => x.name === prev) ? prev : res.items[0]?.name ?? null,
          )
        }
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [workspace, refreshTick, focusName, onFocused])

  useEffect(() => {
    if (!selectedName) {
      setDetail(null)
      setEditing(false)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setEditing(false)
    getLryWorkflow(selectedName, workspace)
      .then((d) => {
        if (!cancelled) {
          setDetail(d)
          setDraft(d.content)
        }
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedName, workspace, refreshTick])

  const filteredItems = useMemo(() => {
    if (!items) return []
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter((item) =>
      `${item.name} ${item.title ?? ''} ${item.description ?? ''}`.toLowerCase().includes(q),
    )
  }, [items, query])

  const handleSave = async () => {
    if (!selectedName) return
    setSaving(true)
    try {
      const updated = await saveLryWorkflow(selectedName, draft, workspace)
      setDetail(updated)
      setDraft(updated.content)
      setEditing(false)
      showToast({ message: tr('settingsOps.lry.wf.saved', { name: selectedName }) })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.common.saveFailedDetail', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setSaving(false)
    }
  }

  const handleArchive = async () => {
    if (!selectedName) return
    const target = selectedName
    try {
      await archiveLryItem('workflow', target, workspace)
      showToast({
        message: tr('settingsOps.lry.wf.archived', { name: target }),
        undo: {
          label: tr('settingsOps.lry.undo'),
          run: async () => {
            await restoreLryItem('workflow', target, workspace)
            setSelectedName(target)
            onMutated()
          },
        },
      })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.lry.archiveFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    }
  }

  if (err) {
    return (
      <div className="lry-empty">
        <p className="lry-empty-desc" style={{ color: 'var(--lry-critical)' }}>{err}</p>
      </div>
    )
  }
  if (!items) {
    return (
      <div className="lry-empty">
        <Loader2 size={18} className="spin" />
      </div>
    )
  }
  if (items.length === 0) {
    return (
      <div className="lry-empty">
        <div className="lry-empty-icon">
          <Workflow size={20} />
        </div>
        <p className="lry-empty-title">{tr('settingsOps.lry.wf.emptyTitle')}</p>
        <p className="lry-empty-desc">
          {tr('settingsOps.lry.wf.emptyDescLead')} <code>{tr('settingsOps.lry.wf.emptyDescCode')}</code> {tr('settingsOps.lry.wf.emptyDescTail')}
        </p>
        <div className="lry-empty-actions">
          <button type="button" className="lry-btn-ink" onClick={onOpenCreate}>
            <Plus size={13} />
            {tr('settingsOps.lry.wf.createBtn')}
          </button>
        </div>
      </div>
    )
  }

  const splitWfDoc = splitLeadingHeading(detail?.body ?? detail?.content ?? '')

  return (
    <div className="lry-split">
      <aside className="lry-rail">
        <div className="lry-rail-head">
          <div className="lry-rail-toolbar">
            <div className="lry-search-box">
              <Search size={13} className="lry-search-icon" />
              <input
                className="lry-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr('settingsOps.lry.wf.searchPlaceholder')}
              />
            </div>
            <button type="button" className="lry-icon-btn" onClick={onOpenCreate} title={tr('settingsOps.lry.wf.createBtn')}>
              <Plus size={15} />
            </button>
          </div>
        </div>

        <div className="lry-list">
          {filteredItems.map((item) => (
            <button
              key={item.name}
              type="button"
              className={`lry-row ${selectedName === item.name ? 'is-selected' : ''}`}
              onClick={() => setSelectedName(item.name)}
            >
              <div className="lry-row-top">
                <Terminal size={13} style={{ color: 'var(--lry-brand)', flexShrink: 0 }} />
                <span className="lry-row-title">/{item.name}</span>
              </div>
              {item.description && <div className="lry-row-desc">{item.description}</div>}
              <div className="lry-row-sub no-indent">
                <span className="lry-row-slug">{formatChars(item.chars ?? 0)}</span>
                <span className="lry-row-date">{formatRelativeTime(item.mtime)}</span>
              </div>
            </button>
          ))}
        </div>
      </aside>

      <section className="lry-stage">
        {detailLoading && !detail ? (
          <div className="lry-empty">
            <Loader2 size={18} className="spin" />
          </div>
        ) : !detail ? (
          <div className="lry-empty">
            <span style={{ fontSize: 12.5 }}>{tr('settingsOps.lry.wf.selectPrompt')}</span>
          </div>
        ) : (
          <>
            <header className="lry-doc-header">
              <div className="lry-doc-header-inner">
                <div className="lry-doc-crumb-row">
                  <span className="lry-doc-crumb" style={{ cursor: 'default' }}>
                    .lry/workflows/{detail.name}.md
                  </span>
                  <div className="lry-doc-actions">
                    {!editing && (
                      <>
                        <button
                          type="button"
                          className="lry-btn-ink"
                          onClick={() => {
                            void navigator.clipboard.writeText(`/${detail.name} `)
                            setCopiedCmd(true)
                            window.setTimeout(() => setCopiedCmd(false), 1600)
                            showToast({ message: tr('settingsOps.lry.wf.copiedCmd', { name: detail.name }) })
                          }}
                        >
                          {copiedCmd ? <Check size={12.5} /> : <Copy size={12.5} />}
                          {tr('settingsOps.lry.wf.copyCmd', { name: detail.name })}
                        </button>
                        <button
                          type="button"
                          className="lry-btn-ghost"
                          onClick={() => {
                            setDraft(detail.content)
                            setEditing(true)
                          }}
                        >
                          <Edit3 size={12.5} />
                          {tr('settingsOps.common.edit')}
                        </button>
                        <button
                          type="button"
                          className="lry-btn-ghost lry-btn-danger-ghost"
                          onClick={() => void handleArchive()}
                        >
                          <Archive size={12.5} />
                          {tr('settingsOps.lry.audit.action.archived')}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <h2 className="lry-doc-title">{detail.title || detail.name}</h2>

                <div className="lry-meta-strip">
                  <span className="lry-badge lry-badge-indigo">{tr('settingsOps.lry.wf.indexBadge')}</span>
                  {detail.frontmatter?.description && (
                    <span>{detail.frontmatter.description}</span>
                  )}
                  <span className="lry-meta-sep">·</span>
                  <span className="lry-meta-mono">{formatChars(detail.chars ?? detail.content.length)}</span>
                  <span className="lry-meta-sep">·</span>
                  <span>{tr('settingsOps.lry.updatedAt', { time: formatRelativeTime(detail.mtime) })}</span>
                </div>
              </div>
            </header>

            <EditorialBody
              markdown={splitWfDoc.body}
              editing={editing}
              draft={draft}
              onDraftChange={setDraft}
              onSave={handleSave}
              onCancel={() => {
                setDraft(detail.content)
                setEditing(false)
              }}
              saving={saving}
              cacheHint={tr('settingsOps.lry.wf.cacheHint')}
            />
          </>
        )}
      </section>
    </div>
  )
}

/* ============================================================================
   3. 记忆（Memory）主从双栏视图
   ============================================================================ */

interface MemorySelection {
  filename: string
  isPrivate: boolean
}

function MemorySplitView({
  workspace,
  refreshTick,
  focusFilename,
  focusPrivate,
  onFocused,
  onOpenCreate,
  onMutated,
  showToast,
}: {
  workspace: string | null
  refreshTick: number
  focusFilename: string | null
  focusPrivate?: boolean
  onFocused: () => void
  onOpenCreate: () => void
  onMutated: () => void
  showToast: (t: ToastState) => void
}) {
  const { t: tr } = useI18n()
  const [items, setItems] = useState<LryMemoryListItem[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [showPrivate, setShowPrivate] = useState(Boolean(focusPrivate))
  const [selected, setSelected] = useState<MemorySelection | null>(null)
  const [detail, setDetail] = useState<LryMemoryDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (focusPrivate) setShowPrivate(true)
  }, [focusPrivate])

  useEffect(() => {
    let cancelled = false
    setErr(null)
    listLryMemory({ includePrivate: showPrivate, workspace })
      .then((res) => {
        if (cancelled) return
        setItems(res.items)
        if (focusFilename) {
          const hit = res.items.find((x) => x.filename === focusFilename)
          if (hit) {
            setSelected({ filename: hit.filename, isPrivate: Boolean(hit.private) })
            onFocused()
            return
          }
        }
        setSelected((prev) => {
          if (
            prev &&
            res.items.some((x) => x.filename === prev.filename && Boolean(x.private) === prev.isPrivate)
          ) {
            return prev
          }
          const first = res.items[0]
          return first ? { filename: first.filename, isPrivate: Boolean(first.private) } : null
        })
      })
      .catch((e) => {
        if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
    }
  }, [showPrivate, workspace, refreshTick, focusFilename, onFocused])

  useEffect(() => {
    if (!selected) {
      setDetail(null)
      setEditing(false)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setEditing(false)
    getLryMemoryFile(selected.filename, { isPrivate: selected.isPrivate, workspace })
      .then((d) => {
        if (!cancelled) {
          setDetail(d)
          setDraft(d.content)
        }
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selected, workspace, refreshTick])

  const filteredItems = useMemo(() => {
    if (!items) return []
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter((item) =>
      `${item.filename} ${item.title ?? ''} ${item.topic ?? ''} ${item.kind ?? ''} ${item.preview ?? ''}`
        .toLowerCase()
        .includes(q),
    )
  }, [items, query])

  const handleSave = async () => {
    if (!selected) return
    setSaving(true)
    try {
      const updated = await saveLryMemoryFile(selected.filename, draft, {
        isPrivate: selected.isPrivate,
        workspace,
      })
      setDetail(updated)
      setDraft(updated.content)
      setEditing(false)
      showToast({ message: tr('settingsOps.lry.mem.saved', { filename: selected.filename }) })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.common.saveFailedDetail', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setSaving(false)
    }
  }

  const handleArchive = async () => {
    if (!selected) return
    const filename = selected.filename
    try {
      await archiveLryItem('memory', filename, workspace)
      showToast({
        message: tr('settingsOps.lry.mem.archived', { filename: filename }),
        undo: {
          label: tr('settingsOps.lry.undo'),
          run: async () => {
            await restoreLryItem('memory', filename, workspace)
            onMutated()
          },
        },
      })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.lry.archiveFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    }
  }

  if (err) {
    return (
      <div className="lry-empty">
        <p className="lry-empty-desc" style={{ color: 'var(--lry-critical)' }}>{err}</p>
      </div>
    )
  }
  if (!items) {
    return (
      <div className="lry-empty">
        <Loader2 size={18} className="spin" />
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className="lry-empty">
        <div className="lry-empty-icon">
          <BookOpen size={20} />
        </div>
        <p className="lry-empty-title">
          {showPrivate ? tr('settingsOps.lry.mem.emptyAllTitle') : tr('settingsOps.lry.mem.emptyPublicTitle')}
        </p>
        <p className="lry-empty-desc">
          {tr('settingsOps.lry.mem.emptyDescLead')} <code>.gitignore</code> {tr('settingsOps.lry.mem.emptyDescTail')}
        </p>
        <div className="lry-empty-actions">
          <button type="button" className="lry-btn-ink" onClick={onOpenCreate}>
            <Plus size={13} />
            {tr('settingsOps.lry.mem.createFirst')}
          </button>
          <button
            type="button"
            className="lry-btn-ghost"
            onClick={() => setShowPrivate((v) => !v)}
          >
            {showPrivate ? <EyeOff size={13} /> : <Eye size={13} />}
            {showPrivate ? tr('settingsOps.lry.mem.hidePrivate') : tr('settingsOps.lry.mem.showPrivate')}
          </button>
        </div>
      </div>
    )
  }

  const splitMemDoc = splitLeadingHeading(detail?.body ?? detail?.content ?? '')

  return (
    <div className="lry-split">
      <aside className="lry-rail">
        <div className="lry-rail-head">
          <div className="lry-rail-toolbar">
            <div className="lry-search-box">
              <Search size={13} className="lry-search-icon" />
              <input
                className="lry-search-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={tr('settingsOps.lry.mem.searchPlaceholder')}
              />
            </div>
            <button
              type="button"
              className="lry-icon-btn"
              onClick={() => setShowPrivate((v) => !v)}
              title={showPrivate ? tr('settingsOps.lry.mem.togglePrivateOnTitle') : tr('settingsOps.lry.mem.togglePrivateOffTitle')}
              style={showPrivate ? { color: 'var(--lry-warn)' } : undefined}
            >
              {showPrivate ? <Eye size={14} /> : <EyeOff size={14} />}
            </button>
            <button type="button" className="lry-icon-btn" onClick={onOpenCreate} title={tr('settingsOps.lry.mem.createTitle')}>
              <Plus size={15} />
            </button>
          </div>
        </div>

        <div className="lry-list">
          {filteredItems.map((item) => {
            const isPrivate = Boolean(item.private)
            const isSelected =
              selected?.filename === item.filename && selected?.isPrivate === isPrivate
            return (
              <button
                key={`${isPrivate ? 'p' : 'g'}:${item.filename}`}
                type="button"
                className={`lry-row ${isSelected ? 'is-selected' : ''}`}
                onClick={() => setSelected({ filename: item.filename, isPrivate })}
              >
                <div className="lry-row-top">
                  {isPrivate && <Lock size={12} style={{ color: 'var(--lry-warn)', flexShrink: 0 }} />}
                  <span className="lry-row-title">{item.title || item.topic || item.filename}</span>
                  {item.kind && (
                    <span className="lry-badge lry-badge-neutral">
                      {MEMORY_KIND_LABEL[item.kind] ?? item.kind}
                    </span>
                  )}
                </div>
                <div className="lry-row-sub no-indent">
                  <span className="lry-row-slug">{item.filename}</span>
                  <span className="lry-row-date">
                    {item.added || formatRelativeTime(item.mtime)}
                  </span>
                </div>
              </button>
            )
          })}
        </div>
      </aside>

      <section className="lry-stage">
        {detailLoading && !detail ? (
          <div className="lry-empty">
            <Loader2 size={18} className="spin" />
          </div>
        ) : !detail ? (
          <div className="lry-empty">
            <span style={{ fontSize: 12.5 }}>{tr('settingsOps.lry.mem.selectPrompt')}</span>
          </div>
        ) : (
          <>
            <header className="lry-doc-header">
              <div className="lry-doc-header-inner">
                <div className="lry-doc-crumb-row">
                  <span className="lry-doc-crumb" style={{ cursor: 'default' }}>
                    {detail.private ? '.lry/private/memory/' : '.lry/memory/'}
                    {detail.filename}
                  </span>
                  <div className="lry-doc-actions">
                    {!editing && (
                      <>
                        <button
                          type="button"
                          className="lry-btn-ghost"
                          onClick={() => {
                            setDraft(detail.content)
                            setEditing(true)
                          }}
                        >
                          <Edit3 size={12.5} />
                          {tr('settingsOps.common.edit')}
                        </button>
                        <button
                          type="button"
                          className="lry-btn-ghost lry-btn-danger-ghost"
                          onClick={() => void handleArchive()}
                        >
                          <Archive size={12.5} />
                          {tr('settingsOps.lry.audit.action.archived')}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                <h2 className="lry-doc-title">{detail.title || detail.filename}</h2>

                <div className="lry-meta-strip">
                  {detail.frontmatter?.kind && (
                    <span className="lry-badge lry-badge-neutral">
                      {MEMORY_KIND_LABEL[detail.frontmatter.kind] ?? detail.frontmatter.kind}
                    </span>
                  )}
                  {detail.private && (
                    <span className="lry-badge lry-badge-warn">
                      <Lock size={10} />
                      {tr('settingsOps.lry.mem.privateBadge')}
                    </span>
                  )}
                  <span className="lry-meta-mono">{formatChars(detail.chars ?? detail.content.length)}</span>
                  {detail.frontmatter?.by && (
                    <>
                      <span className="lry-meta-sep">·</span>
                      <span>by {detail.frontmatter.by}</span>
                    </>
                  )}
                  <span className="lry-meta-sep">·</span>
                  <span>{tr('settingsOps.lry.updatedAt', { time: formatRelativeTime(detail.mtime) })}</span>
                </div>
              </div>
            </header>

            <EditorialBody
              markdown={splitMemDoc.body}
              editing={editing}
              draft={draft}
              onDraftChange={setDraft}
              onSave={handleSave}
              onCancel={() => {
                setDraft(detail.content)
                setEditing(false)
              }}
              saving={saving}
              cacheHint={tr('settingsOps.lry.mem.cacheHint')}
            />
          </>
        )}
      </section>
    </div>
  )
}

/* ============================================================================
   4. 单文档精排画布（当下进度 PROJECT_NOTES.md / 代码地图 CODE_MAP.md）
   ============================================================================ */

function SingleDocView({
  kind,
  workspace,
  refreshTick,
  importableSource,
  onMutated,
  showToast,
}: {
  kind: 'notes' | 'codemap'
  workspace: string | null
  refreshTick: number
  importableSource?: string | null
  onMutated: () => void
  showToast: (t: ToastState) => void
}) {
  const { t: tr } = useI18n()
  const [notesData, setNotesData] = useState<LryNotesResponse | null>(null)
  const [mapData, setMapData] = useState<LryCodemapResponse | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    let cancelled = false
    setErr(null)
    setEditing(false)
    if (kind === 'notes') {
      getLryNotes(workspace)
        .then((d) => {
          if (!cancelled) {
            setNotesData(d)
            setDraft(d.content)
          }
        })
        .catch((e) => {
          if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
        })
    } else {
      getLryCodemap(workspace)
        .then((d) => {
          if (!cancelled) {
            setMapData(d)
            setDraft(d.content)
          }
        })
        .catch((e) => {
          if (!cancelled) setErr(e instanceof Error ? e.message : String(e))
        })
    }
    return () => {
      cancelled = true
    }
  }, [kind, workspace, refreshTick])

  const data = kind === 'notes' ? notesData : mapData

  const handleSave = async () => {
    setSaving(true)
    try {
      if (kind === 'notes') {
        const res = await saveLryNotes(draft, workspace)
        setNotesData(res)
        setDraft(res.content)
      } else {
        const res = await saveLryCodemap(draft, workspace)
        setMapData(res)
        setDraft(res.content)
      }
      setEditing(false)
      showToast({
        message: kind === 'notes' ? tr('settingsOps.lry.doc.savedNotes') : tr('settingsOps.lry.doc.savedCodemap'),
      })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.common.saveFailedDetail', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setSaving(false)
    }
  }

  const handleImportCodemap = async () => {
    setImporting(true)
    try {
      await fixLryHealth('import_codemap', workspace)
      showToast({ message: tr('settingsOps.lry.doc.importedCodemap') })
      onMutated()
    } catch (e) {
      showToast({ message: tr('settingsOps.lry.doc.importFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setImporting(false)
    }
  }

  if (err) {
    return (
      <div className="lry-empty">
        <p className="lry-empty-desc" style={{ color: 'var(--lry-critical)' }}>{err}</p>
      </div>
    )
  }
  if (!data) {
    return (
      <div className="lry-empty">
        <Loader2 size={18} className="spin" />
      </div>
    )
  }

  if (!data.exists && !editing) {
    const resolvedImportSource =
      kind === 'codemap' ? mapData?.importable_source || importableSource : null
    return (
      <div className="lry-empty">
        <div className="lry-empty-icon">
          {kind === 'notes' ? <FileText size={20} /> : <MapIcon size={20} />}
        </div>
        <p className="lry-empty-title">
          {kind === 'notes' ? tr('settingsOps.lry.doc.emptyNotesTitle') : tr('settingsOps.lry.doc.emptyCodemapTitle')}
        </p>
        <p className="lry-empty-desc">
          {kind === 'notes'
            ? tr('settingsOps.lry.doc.emptyNotesDesc')
            : tr('settingsOps.lry.doc.emptyCodemapDesc')}
        </p>
        <div className="lry-empty-actions">
          {resolvedImportSource && (
            <button
              type="button"
              className="lry-btn-ink"
              disabled={importing}
              onClick={() => void handleImportCodemap()}
            >
              {importing ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
              {tr('settingsOps.lry.doc.importFrom', { source: resolvedImportSource })}
            </button>
          )}
          <button
            type="button"
            className={resolvedImportSource ? 'lry-btn-ghost' : 'lry-btn-ink'}
            onClick={() => {
              setDraft(
                kind === 'notes'
                  ? `# 项目当下进度\n\n## 当前目标\n\n- \n\n## 进行中\n\n- \n\n## 待确认 / 风险\n\n- \n`
                  : `# 项目代码地图\n\n## 核心目录\n\n- \`backend/\` — 服务端与核心运行时\n- \`frontend/\` — 桌面端界面\n\n## 关键入口与黄金路径\n\n- \n`,
              )
              setEditing(true)
            }}
          >
            <Plus size={13} />
            {kind === 'notes' ? tr('settingsOps.lry.doc.createNotes') : tr('settingsOps.lry.doc.createCodemap')}
          </button>
        </div>
      </div>
    )
  }

  const chars = data.chars ?? data.content.length
  const maxNotesChars = notesData?.max_chars ?? 8000
  const isNotesTruncated = kind === 'notes' && Boolean(notesData?.truncated)
  const splitSingleDoc = splitLeadingHeading(data.body ?? data.content)

  return (
    <section className="lry-stage">
      <header className="lry-doc-header is-centered">
        <div className="lry-doc-header-inner">
          <div className="lry-doc-crumb-row">
            <span className="lry-doc-crumb" style={{ cursor: 'default' }}>
              .lry/{kind === 'notes' ? 'PROJECT_NOTES.md' : 'CODE_MAP.md'}
            </span>
            <div className="lry-doc-actions">
              {!editing && (
                <button
                  type="button"
                  className="lry-btn-ghost"
                  onClick={() => {
                    setDraft(data.content)
                    setEditing(true)
                  }}
                >
                  <Edit3 size={12.5} />
                  {tr('settingsOps.common.edit')}
                </button>
              )}
            </div>
          </div>

          <h2 className="lry-doc-title">
            {splitSingleDoc.heading || data.title || (kind === 'notes' ? tr('settingsOps.lry.tab.notes') : tr('settingsOps.lry.doc.defaultCodemapTitle'))}
          </h2>

          <div className="lry-meta-strip">
            {kind === 'notes' ? (
              <span className={`lry-badge ${isNotesTruncated ? 'lry-badge-high' : 'lry-badge-ok'}`}>
                {tr('settingsOps.lry.doc.notesBadge', { chars: formatChars(chars), max: formatChars(maxNotesChars) })}
              </span>
            ) : (
              <span className="lry-badge lry-badge-indigo">
                {tr('settingsOps.lry.doc.codemapBadge', { chars: formatChars(chars) })}
              </span>
            )}
            <span className="lry-meta-mono">{formatApproxTokens(chars)}</span>
            {data.mtime && (
              <>
                <span className="lry-meta-sep">·</span>
                <span>{tr('settingsOps.lry.updatedAt', { time: formatRelativeTime(data.mtime) })}</span>
              </>
            )}
          </div>
        </div>
      </header>

      {isNotesTruncated && !editing && (
        <div className="lry-inline-alert" style={{ alignSelf: 'center', width: '100%' }}>
          <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
          <span>
            {tr('settingsOps.lry.doc.notesTruncated', { max: formatChars(maxNotesChars) })}
          </span>
        </div>
      )}

      <EditorialBody
        markdown={splitSingleDoc.body}
        editing={editing}
        draft={draft}
        onDraftChange={setDraft}
        onSave={handleSave}
        onCancel={() => {
          setDraft(data.content)
          setEditing(false)
        }}
        saving={saving}
        cacheHint={
          kind === 'notes'
            ? tr('settingsOps.lry.doc.notesCacheHint', { max: formatChars(maxNotesChars) })
            : tr('settingsOps.lry.doc.codemapCacheHint')
        }
        centered
      />
    </section>
  )
}

/* ============================================================================
   5. 已归档回收站（.lry/archive/ 可逆恢复）
   ============================================================================ */

function ArchiveSplitView({
  workspace,
  refreshTick,
  onRestored,
  showToast,
}: {
  workspace: string | null
  refreshTick: number
  onRestored: (kind: LryArchiveKind) => void
  showToast: (t: ToastState) => void
}) {
  const { t: tr } = useI18n()
  const [items, setItems] = useState<LryArchiveListItem[] | null>(null)
  const [selected, setSelected] = useState<LryArchiveListItem | null>(null)
  const [detail, setDetail] = useState<LryArchiveDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [restoring, setRestoring] = useState(false)

  useEffect(() => {
    let cancelled = false
    listLryArchive(workspace)
      .then((res) => {
        if (cancelled) return
        setItems(res.items)
        setSelected((prev) =>
          prev && res.items.some((x) => x.kind === prev.kind && x.filename === prev.filename && x.private === prev.private)
            ? prev
            : res.items[0] ?? null,
        )
      })
      .catch(() => {
        if (!cancelled) setItems([])
      })
    return () => {
      cancelled = true
    }
  }, [workspace, refreshTick])

  useEffect(() => {
    if (!selected) {
      setDetail(null)
      return
    }
    let cancelled = false
    setDetailLoading(true)
    getLryArchivedFile(selected.kind, selected.filename, {
      isPrivate: selected.private,
      workspace,
    })
      .then((d) => {
        if (!cancelled) setDetail(d)
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selected, workspace, refreshTick])

  const handleRestore = async () => {
    if (!selected) return
    setRestoring(true)
    try {
      await restoreLryItem(selected.kind, selected.filename, workspace)
      showToast({ message: tr('settingsOps.lry.arch.restored', { name: selected.original_name }) })
      onRestored(selected.kind)
    } catch (e) {
      showToast({ message: tr('settingsOps.lry.arch.restoreFailed', { err: String(e instanceof Error ? e.message : String(e) ?? '') }) })
    } finally {
      setRestoring(false)
    }
  }

  if (!items) {
    return (
      <div className="lry-empty">
        <Loader2 size={18} className="spin" />
      </div>
    )
  }

  if (items.length === 0) {
    return (
      <div className="lry-empty">
        <div className="lry-empty-icon">
          <Archive size={20} />
        </div>
        <p className="lry-empty-title">{tr('settingsOps.lry.arch.emptyTitle')}</p>
        <p className="lry-empty-desc">
          {tr('settingsOps.lry.arch.emptyDescLead')} <code>.lry/archive/</code>{tr('settingsOps.lry.arch.emptyDescTail')}
        </p>
      </div>
    )
  }

  return (
    <div className="lry-split">
      <aside className="lry-rail">
        <div className="lry-list">
          {items.map((item) => {
            const key = `${item.kind}:${item.private ? 'p' : 'g'}:${item.filename}`
            const isSelected =
              selected?.kind === item.kind &&
              selected?.filename === item.filename &&
              selected?.private === item.private
            return (
              <button
                key={key}
                type="button"
                className={`lry-row ${isSelected ? 'is-selected' : ''}`}
                onClick={() => setSelected(item)}
              >
                <div className="lry-row-top">
                  <span className="lry-badge lry-badge-neutral">
                    {ARCHIVE_KIND_LABEL[item.kind]}
                  </span>
                  {item.private && <Lock size={11} style={{ color: 'var(--lry-warn)' }} />}
                  <span className="lry-row-title">{item.title}</span>
                </div>
                <div className="lry-row-sub no-indent">
                  <span className="lry-row-slug">{item.original_name}</span>
                  <span className="lry-row-date">{formatRelativeTime(item.mtime)}</span>
                </div>
              </button>
            )
          })}
        </div>
      </aside>

      <section className="lry-stage">
        {detailLoading && !detail ? (
          <div className="lry-empty">
            <Loader2 size={18} className="spin" />
          </div>
        ) : !detail ? (
          <div className="lry-empty">
            <span style={{ fontSize: 12.5 }}>{tr('settingsOps.lry.arch.selectPrompt')}</span>
          </div>
        ) : (
          (() => {
            const splitArch = splitLeadingHeading(detail.body || detail.content)
            return (
              <>
                <header className="lry-doc-header">
                  <div className="lry-doc-header-inner">
                    <div className="lry-doc-crumb-row">
                      <span className="lry-doc-crumb" style={{ cursor: 'default' }}>
                        .lry/archive/{detail.kind === 'rule' ? 'rules' : detail.kind === 'workflow' ? 'workflows' : detail.private ? 'private/memory' : 'memory'}/{detail.filename}
                      </span>
                      <div className="lry-doc-actions">
                        <button
                          type="button"
                          className="lry-btn-ink"
                          disabled={restoring}
                          onClick={() => void handleRestore()}
                        >
                          {restoring ? <Loader2 size={12.5} className="spin" /> : <RotateCcw size={12.5} />}
                          {tr('settingsOps.lry.arch.restoreBtn')}
                        </button>
                      </div>
                    </div>
                    <h2 className="lry-doc-title">{splitArch.heading || detail.title}</h2>
                    <div className="lry-meta-strip">
                      <span className="lry-badge lry-badge-neutral">{tr('settingsOps.lry.arch.disabledBadge')}</span>
                      <span className="lry-meta-mono">{formatChars(detail.chars)}</span>
                      <span className="lry-meta-sep">·</span>
                      <span>{tr('settingsOps.lry.arch.archivedAt', { time: formatRelativeTime(detail.mtime) })}</span>
                    </div>
                  </div>
                </header>

                <div className="lry-doc-scroll">
                  <article
                    className="lry-prose"
                    dangerouslySetInnerHTML={{
                      __html: renderChatMarkdown(splitArch.body),
                    }}
                  />
                </div>
              </>
            )
          })()
        )}
      </section>
    </div>
  )
}
