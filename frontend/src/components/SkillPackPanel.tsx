import './SkillPackPanel.css'
/**
 * Skill Pack Marketplace UI（柳如烟兼容 Anthropic Claude Code Plugin 协议）。
 *
 * 形态：嵌在 SkillPanel 顶部 viewMode 切换的第三个标签页。
 * 主要交互：
 *   - 输入 GitHub repo（owner/repo 或完整 URL）一键安装，支持独立子 venv 与自动依赖安装
 *   - 精选推荐 spotlight / 卡片一键安装
 *   - 查看已安装插件包列表（版本、来源、venv 状态、展开查看内含技能与路径、升级、卸载）
 *
 * 后端：backend/main.py /skill-packs 系列路由
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowUpRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Download,
  FolderGit2,
  Github,
  HardDrive,
  Info,
  Layers,
  Loader2,
  Package,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import {
  getSkillPackStatus,
  installSkillPack,
  listSkillPacks,
  uninstallSkillPack,
  updateSkillPack,
  type SkillPackInstalled,
  type SkillPackStatus,
} from '../api/skillPack'
import { useConfirmDialog } from './ConfirmDialog'
import { useI18n, t as tGlobal } from '../i18n'

// ────────────────────────────────────────────────────────────────────────────
// Props
// ────────────────────────────────────────────────────────────────────────────

export interface SkillPackPanelProps {
  /** 来自 SkillPanel 顶栏搜索框的过滤关键字 */
  searchQuery?: string
  /** 外部递增此值以触发重新拉取已安装列表 */
  refreshNonce?: number
  /** 加载态同步给父级刷新按钮 */
  onLoadingChange?: (loading: boolean) => void
  /** 安装/升级/卸载成功后通知父级刷新技能池 */
  onPacksMutated?: () => void
}

// ────────────────────────────────────────────────────────────────────────────
// 推荐 pack 内置目录
// ────────────────────────────────────────────────────────────────────────────

interface FeaturedPack {
  source: string // owner/repo
  display_name: string
  category: string
  tagline: string
  highlights?: string[]
  install_size_hint?: string
}

const FEATURED_PACKS: FeaturedPack[] = [
  {
    source: 'lingfengQAQ/webnovel-writer',
    get display_name() { return tGlobal('settingsCore.pack.featuredWebnovelName') },
    get category() { return tGlobal('settingsCore.pack.featuredWebnovelCategory') },
    get tagline() { return tGlobal('settingsCore.pack.featuredWebnovelTagline') },
    highlights: ['Skills', 'Agents', 'Data Chain', 'RAG'],
    get install_size_hint() { return tGlobal('settingsCore.pack.featuredWebnovelSize') },
  },
]

// ────────────────────────────────────────────────────────────────────────────
// 工具函数
// ────────────────────────────────────────────────────────────────────────────

interface SourceDisplay {
  label: string
  href: string | null
  isGitHub: boolean
}

function parseSource(source: Record<string, unknown> | undefined | null): SourceDisplay {
  if (!source) {
    return { label: tGlobal('settingsCore.pack.localDir'), href: null, isGitHub: false }
  }
  if (source.source === 'github' && typeof source.repo === 'string' && source.repo.trim()) {
    const repo = source.repo.trim()
    return {
      label: repo,
      href: `https://github.com/${repo}`,
      isGitHub: true,
    }
  }
  if (typeof source.url === 'string' && source.url.trim()) {
    const url = source.url.trim()
    const ghMatch = url.match(/^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i)
    if (ghMatch) {
      return {
        label: ghMatch[1],
        href: `https://github.com/${ghMatch[1]}`,
        isGitHub: true,
      }
    }
    return {
      label: url,
      href: /^https?:\/\//i.test(url) ? url : null,
      isGitHub: false,
    }
  }
  return { label: tGlobal('settingsCore.pack.localDir'), href: null, isGitHub: false }
}

function formatVersion(version: string | null | undefined): string | null {
  if (!version) return null
  const trimmed = version.trim()
  if (!trimmed) return null
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

function formatDateCompact(ts: number | null | undefined): string | null {
  if (!ts) return null
  const d = new Date(ts * 1000)
  if (Number.isNaN(d.getTime())) return null
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}/${m}/${day}`
}

function formatDateFull(ts: number | null | undefined): string | undefined {
  if (!ts) return undefined
  const d = new Date(ts * 1000)
  if (Number.isNaN(d.getTime())) return undefined
  return d.toLocaleString()
}

// ────────────────────────────────────────────────────────────────────────────
// 主组件
// ────────────────────────────────────────────────────────────────────────────

export default function SkillPackPanel({
  searchQuery = '',
  refreshNonce = 0,
  onLoadingChange,
  onPacksMutated,
}: SkillPackPanelProps) {
  const { t } = useI18n()
  const [packs, setPacks] = useState<SkillPackInstalled[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busyPack, setBusyPack] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<'install' | 'update' | 'uninstall' | null>(null)
  const [installSourceInput, setInstallSourceInput] = useState('')
  const [installCreateVenv, setInstallCreateVenv] = useState(true)
  const [installInstallDeps, setInstallInstallDeps] = useState(true)
  const [installResult, setInstallResult] = useState<string | null>(null)

  // 展开查看单个已安装插件包详情（内含技能、venv 与路径）
  const [expandedPacks, setExpandedPacks] = useState<Record<string, boolean>>({})
  const [packStatuses, setPackStatuses] = useState<Record<string, SkillPackStatus>>({})
  const [statusLoading, setStatusLoading] = useState<Record<string, boolean>>({})
  const [statusErrors, setStatusErrors] = useState<Record<string, string>>({})
  const [drawerSearch, setDrawerSearch] = useState<Record<string, string>>({})

  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  const inputRef = useRef<HTMLInputElement | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    onLoadingChange?.(true)
    setError(null)
    try {
      const list = await listSkillPacks()
      setPacks(list)
      setPackStatuses({})
      setStatusErrors({})
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
      onLoadingChange?.(false)
    }
  }, [onLoadingChange])

  useEffect(() => {
    void refresh()
  }, [refresh, refreshNonce])

  useEffect(() => {
    return () => {
      onLoadingChange?.(false)
    }
  }, [onLoadingChange])

  const installedRepoKeys = useMemo(() => {
    const set = new Set<string>()
    for (const p of packs) {
      set.add(p.pack_name.toLowerCase())
      const src = parseSource(p.source)
      if (src.isGitHub) {
        set.add(src.label.toLowerCase())
        const parts = src.label.split('/')
        if (parts[1]) set.add(parts[1].toLowerCase())
      }
    }
    return set
  }, [packs])

  const venvCount = useMemo(() => packs.filter((p) => p.has_venv).length, [packs])

  const normalizedQuery = searchQuery.trim().toLowerCase()

  const filteredFeatured = useMemo(() => {
    if (!normalizedQuery) return FEATURED_PACKS
    return FEATURED_PACKS.filter((p) => {
      const haystack = [
        p.display_name,
        p.source,
        p.category,
        p.tagline,
        ...(p.highlights ?? []),
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [normalizedQuery])

  const filteredPacks = useMemo(() => {
    if (!normalizedQuery) return packs
    return packs.filter((p) => {
      const src = parseSource(p.source)
      const haystack = [
        p.pack_name,
        p.plugin_name ?? '',
        p.plugin_description ?? '',
        src.label,
      ]
        .join(' ')
        .toLowerCase()
      return haystack.includes(normalizedQuery)
    })
  }, [packs, normalizedQuery])

  // ─── 展开详情 ──────────────────────────────────────────────────────────────

  const handleToggleExpand = useCallback(
    async (packName: string) => {
      const nextOpen = !expandedPacks[packName]
      setExpandedPacks((prev) => ({ ...prev, [packName]: nextOpen }))
      if (!nextOpen) return
      if (packStatuses[packName] || statusLoading[packName]) return

      setStatusLoading((prev) => ({ ...prev, [packName]: true }))
      setStatusErrors((prev) => {
        if (!(packName in prev)) return prev
        const copy = { ...prev }
        delete copy[packName]
        return copy
      })
      try {
        const status = await getSkillPackStatus(packName)
        setPackStatuses((prev) => ({ ...prev, [packName]: status }))
      } catch (e) {
        setStatusErrors((prev) => ({
          ...prev,
          [packName]: e instanceof Error ? e.message : String(e),
        }))
      } finally {
        setStatusLoading((prev) => ({ ...prev, [packName]: false }))
      }
    },
    [expandedPacks, packStatuses, statusLoading],
  )

  // ─── 安装 ──────────────────────────────────────────────────────────────────

  const handleInstall = useCallback(
    async (
      source: string,
      opts?: { create_venv?: boolean; install_deps?: boolean; overwrite?: boolean },
    ) => {
      const trimmed = source.trim()
      if (!trimmed) {
        setError(t('settingsCore.pack.errEmptySource'))
        return
      }
      setBusyPack(trimmed)
      setBusyAction('install')
      setError(null)
      setInstallResult(null)
      try {
        const r = await installSkillPack({
          source: trimmed,
          create_venv: opts?.create_venv ?? installCreateVenv,
          install_deps:
            (opts?.create_venv ?? installCreateVenv)
              ? (opts?.install_deps ?? installInstallDeps)
              : false,
          overwrite: opts?.overwrite ?? false,
        })
        setInstallResult(
          t('settingsCore.pack.installSuccessBase', { name: r.plugin_name, version: r.plugin_version, count: r.skills_count }) +
            (r.venv_created ? t('settingsCore.pack.installVenvCreated') : t('settingsCore.pack.installVenvSkipped')) +
            (r.deps_installed ? t('settingsCore.pack.installDepsReady') : ''),
        )
        setInstallSourceInput('')
        await refresh()
        onPacksMutated?.()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (/已存在/.test(msg) && !opts?.overwrite) {
          const yes = await confirm(
            t('settingsCore.pack.overwriteTitle'),
            t('settingsCore.pack.overwriteMessage'),
            'danger',
            t('settingsCore.pack.overwriteConfirm'),
          )
          if (yes) {
            await handleInstall(trimmed, { ...opts, overwrite: true })
            return
          }
        }
        setError(msg)
      } finally {
        setBusyPack(null)
        setBusyAction(null)
      }
    },
    [confirm, installCreateVenv, installInstallDeps, onPacksMutated, refresh],
  )

  // ─── 升级 ──────────────────────────────────────────────────────────────────

  const handleUpdate = useCallback(
    async (packName: string) => {
      setBusyPack(packName)
      setBusyAction('update')
      setError(null)
      setInstallResult(null)
      try {
        const r = await updateSkillPack(packName)
        if (r.changed) {
          setInstallResult(
            t('settingsCore.pack.updatedChanged', { name: packName, before: r.before_version ?? '?', after: r.after_version ?? '?' }),
          )
        } else {
          setInstallResult(t('settingsCore.pack.updatedLatest', { name: packName, version: r.after_version ?? r.before_version ?? '?' }))
        }
        await refresh()
        onPacksMutated?.()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusyPack(null)
        setBusyAction(null)
      }
    },
    [onPacksMutated, refresh],
  )

  // ─── 卸载 ──────────────────────────────────────────────────────────────────

  const handleUninstall = useCallback(
    async (packName: string) => {
      const yes = await confirm(
        t('settingsCore.pack.uninstallTitle', { name: packName }),
        t('settingsCore.pack.uninstallMessage'),
        'danger',
        t('settingsCore.pack.uninstallConfirm'),
      )
      if (!yes) return
      setBusyPack(packName)
      setBusyAction('uninstall')
      setError(null)
      setInstallResult(null)
      try {
        await uninstallSkillPack(packName)
        setExpandedPacks((prev) => {
          const copy = { ...prev }
          delete copy[packName]
          return copy
        })
        setInstallResult(t('settingsCore.pack.uninstalledResult', { name: packName }))
        await refresh()
        onPacksMutated?.()
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusyPack(null)
        setBusyAction(null)
      }
    },
    [confirm, onPacksMutated, refresh],
  )

  // ─── 渲染 ──────────────────────────────────────────────────────────────────

  const isGlobalBusy = busyAction !== null
  const isFormInstalling = busyAction === 'install' && busyPack === installSourceInput.trim()

  return (
    <div className="skp-root">
      {/* ===== 1. 顶部安装工作台（纯哑光卡片） ===== */}
      <section className="skp-workbench" aria-label={t('settingsCore.pack.workbenchAria')}>
        <div className="skp-workbench-inner">
          <div className="skp-workbench-head">
            <div className="skp-workbench-identity">
              <div className="skp-emblem">
                <Package size={18} />
              </div>
              <div className="skp-workbench-copy">
                <div className="skp-workbench-title-row">
                  <h3 className="skp-workbench-title">{t('settingsCore.pack.title')}</h3>
                  <span className="skp-protocol-pill">Claude Code Plugin</span>
                </div>
                <p className="skp-workbench-desc">
                  {t('settingsCore.pack.descPart1')}{' '}
                  <code>&lt;pack&gt;__</code> {t('settingsCore.pack.descPart2')}
                </p>
              </div>
            </div>

            <div className="skp-telemetry" aria-label={t('settingsCore.pack.overviewAria')}>
              <span className="skp-telemetry-item">
                <span className={`skp-dot ${packs.length > 0 ? 'is-ok' : 'is-idle'}`} />
                {t('settingsCore.pack.statInstalled')} <strong className="skp-telemetry-num">{packs.length}</strong>
              </span>
              {venvCount > 0 && (
                <>
                  <span className="skp-telemetry-sep" aria-hidden="true" />
                  <span className="skp-telemetry-item">
                    {t('settingsCore.pack.statVenv')} <strong className="skp-telemetry-num">{venvCount}</strong>
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="skp-command-bar">
            <Github size={16} className="skp-command-icon" />
            <input
              ref={inputRef}
              type="text"
              className="skp-command-input"
              placeholder={t('settingsCore.pack.inputPlaceholder')}
              value={installSourceInput}
              onChange={(e) => setInstallSourceInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && installSourceInput.trim() && !isGlobalBusy) {
                  e.preventDefault()
                  void handleInstall(installSourceInput)
                }
              }}
              disabled={busyAction === 'install'}
            />
            {installSourceInput && busyAction !== 'install' && (
              <button
                type="button"
                className="skp-input-clear"
                onClick={() => {
                  setInstallSourceInput('')
                  inputRef.current?.focus()
                }}
                aria-label={t('settingsCore.pack.clearInput')}
                title={t('settingsCore.pack.clearInput')}
              >
                <X size={13} />
              </button>
            )}
            <button
              type="button"
              className="skp-btn skp-btn-primary"
              disabled={isGlobalBusy || !installSourceInput.trim()}
              onClick={() => void handleInstall(installSourceInput)}
            >
              {isFormInstalling ? (
                <>
                  <Loader2 size={14} className="spin" /> {t('settingsCore.pack.installing')}
                </>
              ) : (
                <>
                  <Download size={14} /> {t('settingsCore.pack.installBtn')}
                </>
              )}
            </button>
          </div>

          <div className="skp-options-row">
            <div className="skp-options-group">
              <label
                className={`skp-check-pill${installCreateVenv ? ' is-checked' : ''}${
                  busyAction === 'install' ? ' is-disabled' : ''
                }`}
              >
                <input
                  type="checkbox"
                  checked={installCreateVenv}
                  onChange={(e) => setInstallCreateVenv(e.target.checked)}
                  disabled={busyAction === 'install'}
                />
                <span className="skp-checkbox-box" aria-hidden="true">
                  {installCreateVenv && <Check size={10} strokeWidth={3} />}
                </span>
                <span>{t('settingsCore.pack.createVenv')}</span>
                <span className="skp-option-badge">{t('settingsCore.pack.recommendedBadge')}</span>
              </label>

              <label
                className={`skp-check-pill${
                  installCreateVenv && installInstallDeps ? ' is-checked' : ''
                }${!installCreateVenv || busyAction === 'install' ? ' is-disabled' : ''}`}
              >
                <input
                  type="checkbox"
                  checked={installCreateVenv && installInstallDeps}
                  onChange={(e) => setInstallInstallDeps(e.target.checked)}
                  disabled={!installCreateVenv || busyAction === 'install'}
                />
                <span className="skp-checkbox-box" aria-hidden="true">
                  {installCreateVenv && installInstallDeps && <Check size={10} strokeWidth={3} />}
                </span>
                <span>{t('settingsCore.pack.autoInstallDeps')}</span>
              </label>
            </div>

            <span className="skp-options-tip">
              <Info size={12} />
              <span>{t('settingsCore.pack.largeDepsTip')}</span>
            </span>
          </div>
        </div>
      </section>

      {/* ===== 状态提示条 ===== */}
      {error && (
        <div className="skp-banner skp-banner--error" role="alert">
          <AlertCircle size={15} className="skp-banner-icon" />
          <span className="skp-banner-text">{error}</span>
          <button
            type="button"
            className="skp-banner-close"
            onClick={() => setError(null)}
            aria-label={t('settingsCore.pack.closeErrorAria')}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {installResult && (
        <div className="skp-banner skp-banner--ok" role="status">
          <CheckCircle2 size={15} className="skp-banner-icon" />
          <span className="skp-banner-text">{installResult}</span>
          <button
            type="button"
            className="skp-banner-close"
            onClick={() => setInstallResult(null)}
            aria-label={t('settingsCore.pack.closeSuccessAria')}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* ===== 2. 精选推荐 ===== */}
      {filteredFeatured.length > 0 && (
        <section className="skp-section" aria-label={t('settingsCore.pack.featuredTitle')}>
          <div className="skp-section-head">
            <div className="skp-section-title">
              <Sparkles size={13} className="skp-section-icon" />
              <span>{t('settingsCore.pack.featuredTitle')}</span>
            </div>
            <span className="skp-section-note">{t('settingsCore.pack.featuredNote')}</span>
          </div>

          <div
            className={`skp-featured-grid${
              filteredFeatured.length === 1 ? ' is-single' : ''
            }`}
          >
            {filteredFeatured.map((p) => {
              const repoSlug = p.source.split('/')[1]?.toLowerCase() ?? ''
              const installed =
                installedRepoKeys.has(p.source.toLowerCase()) ||
                (repoSlug !== '' && installedRepoKeys.has(repoSlug))
              const isInstallingThis = busyPack === p.source && busyAction === 'install'

              return (
                <article key={p.source} className="skp-featured-card">
                  <div className="skp-featured-body">
                    <div className="skp-featured-emblem" aria-hidden="true">
                      <BookOpen size={19} />
                    </div>

                    <div className="skp-featured-content">
                      <div className="skp-featured-title-row">
                        <h4 className="skp-featured-name">{p.display_name}</h4>
                        <span className="skp-category-pill">{p.category}</span>
                      </div>

                      <p className="skp-featured-tagline">{p.tagline}</p>

                      <div className="skp-featured-meta-row">
                        <a
                          className="skp-repo-link"
                          href={`https://github.com/${p.source}`}
                          target="_blank"
                          rel="noreferrer"
                          title={t('settingsCore.pack.viewOnGithubTitle')}
                        >
                          <Github size={12} />
                          <span>{p.source}</span>
                          <ArrowUpRight size={11} className="skp-repo-arrow" />
                        </a>

                        {p.install_size_hint && (
                          <span className="skp-size-hint">
                            <HardDrive size={11} />
                            <span>{p.install_size_hint}</span>
                          </span>
                        )}
                      </div>

                      {p.highlights && p.highlights.length > 0 && (
                        <div className="skp-feature-chips">
                          {p.highlights.map((chip) => (
                            <span key={chip} className="skp-feature-chip">
                              {chip}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="skp-featured-cta">
                    {installed ? (
                      <span className="skp-installed-pill">
                        <Check size={13} /> {t('settingsCore.pack.installedBadge')}
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="skp-btn skp-btn-featured"
                        disabled={isGlobalBusy}
                        onClick={() => void handleInstall(p.source)}
                      >
                        {isInstallingThis ? (
                          <>
                            <Loader2 size={13} className="spin" /> {t('settingsCore.pack.installing')}
                          </>
                        ) : (
                          <>
                            <Download size={13} /> {t('settingsCore.pack.oneClickInstall')}
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </article>
              )
            })}
          </div>
        </section>
      )}

      {/* ===== 3. 已安装列表 ===== */}
      <section className="skp-section" aria-label={t('settingsCore.pack.installedSectionAria')}>
        <div className="skp-section-head">
          <div className="skp-section-title">
            <span>{t('settingsCore.pack.installedBadge')}</span>
            <span className="skp-count-pill">{filteredPacks.length}</span>
            {normalizedQuery && filteredPacks.length !== packs.length && (
              <span className="skp-filter-note">{t('settingsCore.pack.ofTotal', { total: packs.length })}</span>
            )}
          </div>

          <button
            type="button"
            className="skp-ghost-link"
            onClick={() => void refresh()}
            disabled={loading || isGlobalBusy}
            title={t('settingsCore.pack.refreshTitle')}
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
            <span>{t('settingsCore.common.refresh')}</span>
          </button>
        </div>

        {loading && packs.length === 0 ? (
          <div className="skp-skeleton-list" aria-busy="true" aria-label={t('settingsCore.pack.loadingAria')}>
            <div className="skp-skeleton-card" />
            <div className="skp-skeleton-card" />
          </div>
        ) : packs.length === 0 ? (
          <div className="skp-empty-card">
            <div className="skp-empty-emblem">
              <Package size={20} />
            </div>
            <p className="skp-empty-title">{t('settingsCore.pack.emptyTitle')}</p>
            <p className="skp-empty-sub">
              {t('settingsCore.pack.emptySub')}
            </p>
          </div>
        ) : filteredPacks.length === 0 ? (
          <div className="skp-empty-card">
            <div className="skp-empty-emblem">
              <Package size={20} />
            </div>
            <p className="skp-empty-title">{t('settingsCore.pack.noMatchTitle')}</p>
            <p className="skp-empty-sub">
              {t('settingsCore.pack.noMatchSub', { query: searchQuery.trim() })}
            </p>
          </div>
        ) : (
          <ul className="skp-pack-list">
            {filteredPacks.map((p) => {
              const isBusyHere = busyPack === p.pack_name
              const isExpanded = !!expandedPacks[p.pack_name]
              const status = packStatuses[p.pack_name]
              const isLoadingStatus = !!statusLoading[p.pack_name]
              const statusErr = statusErrors[p.pack_name]
              const versionLabel = formatVersion(p.installed_version || p.plugin_version)
              const src = parseSource(p.source)
              const installedDate = formatDateCompact(p.installed_at)
              const updatedDate = formatDateCompact(p.last_updated_at)

              return (
                <li
                  key={p.pack_name}
                  className={`skp-pack-card${isExpanded ? ' is-expanded' : ''}`}
                >
                  <div className="skp-pack-main">
                    <div
                      className="skp-pack-left"
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onClick={() => void handleToggleExpand(p.pack_name)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          void handleToggleExpand(p.pack_name)
                        }
                      }}
                    >
                      <div
                        className={`skp-pack-emblem${
                          p.managed_by_liuruyan ? ' is-managed' : ' is-manual'
                        }`}
                        aria-hidden="true"
                      >
                        {p.managed_by_liuruyan ? (
                          <Package size={18} />
                        ) : (
                          <FolderGit2 size={18} />
                        )}
                      </div>

                      <div className="skp-pack-content">
                        <div className="skp-pack-headline">
                          <span className="skp-pack-name">
                            {p.plugin_name || p.pack_name}
                          </span>

                          {versionLabel && (
                            <span className="skp-version-chip">{versionLabel}</span>
                          )}

                          {p.has_venv && (
                            <span className="skp-status-pill is-ok">
                              <span className="skp-pill-dot" />
                              venv
                            </span>
                          )}

                          {!p.managed_by_liuruyan && (
                            <span className="skp-status-pill is-warn">{t('settingsCore.pack.manualInstall')}</span>
                          )}
                        </div>

                        {p.plugin_description && (
                          <p className="skp-pack-desc">{p.plugin_description}</p>
                        )}

                        <div className="skp-pack-meta">
                          {src.href ? (
                            <a
                              className="skp-meta-link"
                              href={src.href}
                              target="_blank"
                              rel="noreferrer"
                              title={t('settingsCore.pack.openOnGithubTitle')}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Github size={12} />
                              <span>{src.label}</span>
                              <ArrowUpRight size={11} className="skp-repo-arrow" />
                            </a>
                          ) : (
                            <span className="skp-meta-item" title={t('settingsCore.pack.sourceTitle')}>
                              {src.isGitHub ? <Github size={12} /> : <HardDrive size={12} />}
                              <span>{src.label}</span>
                            </span>
                          )}

                          {installedDate && (
                            <span
                              className="skp-meta-item is-tabular"
                              title={formatDateFull(p.installed_at)}
                            >
                              <Clock size={11} />
                              <span>{t('settingsCore.pack.installedAt', { date: installedDate })}</span>
                            </span>
                          )}

                          {updatedDate && (
                            <span
                              className="skp-meta-item is-tabular"
                              title={formatDateFull(p.last_updated_at)}
                            >
                              <RefreshCw size={11} />
                              <span>{t('settingsCore.pack.updatedAt', { date: updatedDate })}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="skp-pack-controls">
                      <button
                        type="button"
                        className={`skp-drawer-trigger${isExpanded ? ' is-open' : ''}`}
                        onClick={() => void handleToggleExpand(p.pack_name)}
                        title={isExpanded ? t('settingsCore.pack.collapseDetail') : t('settingsCore.pack.expandDetail')}
                      >
                        <Layers size={12} />
                        <span>
                          {status ? t('settingsCore.pack.skillsCount', { count: status.skills.length }) : t('settingsCore.pack.detailBtn')}
                        </span>
                        <ChevronDown size={13} className="skp-drawer-chevron" />
                      </button>

                      <span className="skp-controls-sep" aria-hidden="true" />

                      <button
                        type="button"
                        className="skp-btn skp-btn-secondary skp-btn-compact"
                        disabled={isGlobalBusy || !p.managed_by_liuruyan}
                        onClick={() => void handleUpdate(p.pack_name)}
                        title={
                          p.managed_by_liuruyan
                            ? t('settingsCore.pack.updateTitleManaged')
                            : t('settingsCore.pack.updateTitleManual')
                        }
                      >
                        {isBusyHere && busyAction === 'update' ? (
                          <>
                            <Loader2 size={12} className="spin" /> {t('settingsCore.pack.updating')}
                          </>
                        ) : (
                          <>
                            <Upload size={12} /> {t('settingsCore.pack.updateBtn')}
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        className="skp-icon-btn skp-icon-btn-danger"
                        disabled={isGlobalBusy}
                        onClick={() => void handleUninstall(p.pack_name)}
                        title={t('settingsCore.pack.uninstallBtnTitle')}
                        aria-label={t('settingsCore.pack.uninstallAria', { name: p.plugin_name || p.pack_name })}
                      >
                        {isBusyHere && busyAction === 'uninstall' ? (
                          <Loader2 size={14} className="spin" />
                        ) : (
                          <Trash2 size={14} />
                        )}
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="skp-pack-drawer">
                      {isLoadingStatus ? (
                        <div className="skp-drawer-loading">
                          <Loader2 size={13} className="spin" />
                          <span>{t('settingsCore.pack.loadingDetail')}</span>
                        </div>
                      ) : statusErr ? (
                        <div className="skp-drawer-error">
                          <AlertCircle size={13} />
                          <span>{statusErr}</span>
                        </div>
                      ) : status ? (
                        <>
                          <div className="skp-drawer-meta">
                            <div className="skp-drawer-path" title={status.pack_dir}>
                              <code>{status.pack_dir}</code>
                            </div>
                            <div className="skp-drawer-badges">
                              <span className="skp-drawer-badge">
                                {status.is_git_repo ? t('settingsCore.pack.gitManaged') : t('settingsCore.pack.localDir')}
                              </span>
                              <span
                                className={`skp-drawer-badge${
                                  status.venv_python ? ' is-ok' : ''
                                }`}
                              >
                                {status.venv_python ? t('settingsCore.pack.venvReady') : t('settingsCore.pack.sharedEnv')}
                              </span>
                            </div>
                          </div>

                          {status.skills.length > 0 ? (() => {
                            const filterVal = (drawerSearch[p.pack_name] ?? '').trim().toLowerCase()
                            const visibleSkills = filterVal
                              ? status.skills.filter(
                                  (s) =>
                                    s.name.toLowerCase().includes(filterVal) ||
                                    s.fully_qualified.toLowerCase().includes(filterVal),
                                )
                              : status.skills

                            return (
                              <>
                                {status.skills.length > 12 && (
                                  <div className="skp-drawer-skills-bar">
                                    <span className="skp-drawer-skills-count">
                                      包含 {status.skills.length} 个技能
                                      {filterVal ? t('settingsCore.pack.drawerSkillsMatched', { count: visibleSkills.length }) : ''}
                                    </span>
                                    <div className="skp-drawer-search">
                                      <Search size={12} className="skp-drawer-search-icon" />
                                      <input
                                        type="text"
                                        placeholder={t('settingsCore.pack.drawerSearchPlaceholder')}
                                        value={drawerSearch[p.pack_name] ?? ''}
                                        onChange={(e) =>
                                          setDrawerSearch((prev) => ({
                                            ...prev,
                                            [p.pack_name]: e.target.value,
                                          }))
                                        }
                                      />
                                      {drawerSearch[p.pack_name] && (
                                        <button
                                          type="button"
                                          className="skp-drawer-search-clear"
                                          onClick={() =>
                                            setDrawerSearch((prev) => ({
                                              ...prev,
                                              [p.pack_name]: '',
                                            }))
                                          }
                                          aria-label={t('settingsCore.pack.drawerClearSearchAria')}
                                        >
                                          <X size={11} />
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {visibleSkills.length > 0 ? (
                                  <div className="skp-drawer-skills">
                                    {visibleSkills.map((s) => (
                                      <div
                                        key={s.fully_qualified}
                                        className="skp-drawer-skill-chip"
                                        title={s.path}
                                      >
                                        <span className="skp-skill-prefix">{p.pack_name}__</span>
                                        <span className="skp-skill-short">{s.name}</span>
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="skp-drawer-empty">
                                    {t('settingsCore.pack.drawerNoMatch', { query: drawerSearch[p.pack_name]?.trim() })}
                                  </p>
                                )}
                              </>
                            )
                          })() : (
                            <p className="skp-drawer-empty">
                              {t('settingsCore.pack.drawerNoSkills')}
                            </p>
                          )}
                        </>
                      ) : null}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {confirmDialog}
    </div>
  )
}
