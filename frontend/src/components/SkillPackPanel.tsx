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
    display_name: '网文创作系统',
    category: '写作',
    tagline: '长篇网文创作工作流，内置多角色协同、设定数据链与 RAG 记忆检索',
    highlights: ['Skills', 'Agents', 'Data Chain', 'RAG'],
    install_size_hint: '~600MB · 含向量模型',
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
    return { label: '本地目录', href: null, isGitHub: false }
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
  return { label: '本地目录', href: null, isGitHub: false }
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
        setError('请输入 GitHub 仓库（owner/repo 或完整 URL）')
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
          `安装成功：${r.plugin_name}@${r.plugin_version}（${r.skills_count} 个技能）` +
            (r.venv_created ? ' · 已创建子 venv' : ' · 未创建子 venv') +
            (r.deps_installed ? ' · 依赖已就绪' : ''),
        )
        setInstallSourceInput('')
        await refresh()
        onPacksMutated?.()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (/已存在/.test(msg) && !opts?.overwrite) {
          const yes = await confirm(
            '该插件包已安装',
            '是否强制覆盖重装？这会删除原有目录并重新克隆。',
            'danger',
            '覆盖重装',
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
            `${packName} 已升级：${r.before_version ?? '?'} → ${r.after_version ?? '?'}`,
          )
        } else {
          setInstallResult(`${packName} 已是最新版本（${r.after_version ?? r.before_version ?? '?'}）`)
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
        `卸载 ${packName}？`,
        '会删除该插件包目录与子 venv。已装备此插件包技能的角色会自动失去对应技能。',
        'danger',
        '卸载',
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
        setInstallResult(`已卸载插件包 ${packName}`)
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
      <section className="skp-workbench" aria-label="安装插件包">
        <div className="skp-workbench-inner">
          <div className="skp-workbench-head">
            <div className="skp-workbench-identity">
              <div className="skp-emblem">
                <Package size={18} />
              </div>
              <div className="skp-workbench-copy">
                <div className="skp-workbench-title-row">
                  <h3 className="skp-workbench-title">插件包市场</h3>
                  <span className="skp-protocol-pill">Claude Code Plugin</span>
                </div>
                <p className="skp-workbench-desc">
                  从 GitHub 安装独立 venv 隔离的技能包；安装后技能会自动带{' '}
                  <code>&lt;pack&gt;__</code> 前缀出现在「全局技能池」，可按角色自由装备。
                </p>
              </div>
            </div>

            <div className="skp-telemetry" aria-label="插件包概览">
              <span className="skp-telemetry-item">
                <span className={`skp-dot ${packs.length > 0 ? 'is-ok' : 'is-idle'}`} />
                已装 <strong className="skp-telemetry-num">{packs.length}</strong>
              </span>
              {venvCount > 0 && (
                <>
                  <span className="skp-telemetry-sep" aria-hidden="true" />
                  <span className="skp-telemetry-item">
                    隔离环境 <strong className="skp-telemetry-num">{venvCount}</strong>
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
              placeholder="输入 owner/repo 或 https://github.com/owner/repo.git"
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
                aria-label="清空输入"
                title="清空输入"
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
                  <Loader2 size={14} className="spin" /> 安装中…
                </>
              ) : (
                <>
                  <Download size={14} /> 安装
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
                <span>创建子 venv</span>
                <span className="skp-option-badge">推荐</span>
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
                <span>自动安装 requirements.txt</span>
              </label>
            </div>

            <span className="skp-options-tip">
              <Info size={12} />
              <span>含大依赖（如 sentence-transformers）首次安装约需数分钟</span>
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
            aria-label="关闭错误提示"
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
            aria-label="关闭成功提示"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* ===== 2. 精选推荐 ===== */}
      {filteredFeatured.length > 0 && (
        <section className="skp-section" aria-label="精选推荐">
          <div className="skp-section-head">
            <div className="skp-section-title">
              <Sparkles size={13} className="skp-section-icon" />
              <span>精选推荐</span>
            </div>
            <span className="skp-section-note">开箱即用 · 已验证兼容</span>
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
                          title="在 GitHub 查看仓库"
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
                        <Check size={13} /> 已安装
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
                            <Loader2 size={13} className="spin" /> 安装中…
                          </>
                        ) : (
                          <>
                            <Download size={13} /> 一键安装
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
      <section className="skp-section" aria-label="已安装插件包">
        <div className="skp-section-head">
          <div className="skp-section-title">
            <span>已安装</span>
            <span className="skp-count-pill">{filteredPacks.length}</span>
            {normalizedQuery && filteredPacks.length !== packs.length && (
              <span className="skp-filter-note">/ 共 {packs.length}</span>
            )}
          </div>

          <button
            type="button"
            className="skp-ghost-link"
            onClick={() => void refresh()}
            disabled={loading || isGlobalBusy}
            title="刷新已安装插件包"
          >
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
            <span>刷新</span>
          </button>
        </div>

        {loading && packs.length === 0 ? (
          <div className="skp-skeleton-list" aria-busy="true" aria-label="正在加载插件包">
            <div className="skp-skeleton-card" />
            <div className="skp-skeleton-card" />
          </div>
        ) : packs.length === 0 ? (
          <div className="skp-empty-card">
            <div className="skp-empty-emblem">
              <Package size={20} />
            </div>
            <p className="skp-empty-title">还没有安装任何插件包</p>
            <p className="skp-empty-sub">
              在上方输入任意 Claude Code Plugin 兼容的 GitHub 仓库地址，或一键安装精选推荐包即可启用。
            </p>
          </div>
        ) : filteredPacks.length === 0 ? (
          <div className="skp-empty-card">
            <div className="skp-empty-emblem">
              <Package size={20} />
            </div>
            <p className="skp-empty-title">未找到匹配的插件包</p>
            <p className="skp-empty-sub">
              没有与「{searchQuery.trim()}」相关的插件包，试试调整关键词或清空搜索。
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
                            <span className="skp-status-pill is-warn">手动安装</span>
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
                              title="在 GitHub 打开仓库"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Github size={12} />
                              <span>{src.label}</span>
                              <ArrowUpRight size={11} className="skp-repo-arrow" />
                            </a>
                          ) : (
                            <span className="skp-meta-item" title="来源">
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
                              <span>装于 {installedDate}</span>
                            </span>
                          )}

                          {updatedDate && (
                            <span
                              className="skp-meta-item is-tabular"
                              title={formatDateFull(p.last_updated_at)}
                            >
                              <RefreshCw size={11} />
                              <span>升于 {updatedDate}</span>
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
                        title={isExpanded ? '收起详情' : '查看包含的技能与环境'}
                      >
                        <Layers size={12} />
                        <span>
                          {status ? `${status.skills.length} 技能` : '详情'}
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
                            ? '拉取最新代码并同步依赖（git pull）'
                            : '手动安装的插件包不支持自动升级'
                        }
                      >
                        {isBusyHere && busyAction === 'update' ? (
                          <>
                            <Loader2 size={12} className="spin" /> 升级中…
                          </>
                        ) : (
                          <>
                            <Upload size={12} /> 升级
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        className="skp-icon-btn skp-icon-btn-danger"
                        disabled={isGlobalBusy}
                        onClick={() => void handleUninstall(p.pack_name)}
                        title="卸载插件包"
                        aria-label={`卸载 ${p.plugin_name || p.pack_name}`}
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
                          <span>正在读取插件包详情…</span>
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
                                {status.is_git_repo ? 'Git 托管' : '本地目录'}
                              </span>
                              <span
                                className={`skp-drawer-badge${
                                  status.venv_python ? ' is-ok' : ''
                                }`}
                              >
                                {status.venv_python ? '子 venv 就绪' : '共享主环境'}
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
                                      {filterVal ? ` · 匹配 ${visibleSkills.length}` : ''}
                                    </span>
                                    <div className="skp-drawer-search">
                                      <Search size={12} className="skp-drawer-search-icon" />
                                      <input
                                        type="text"
                                        placeholder="筛选此包技能…"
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
                                          aria-label="清空技能筛选"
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
                                    没有匹配「{drawerSearch[p.pack_name]?.trim()}」的技能。
                                  </p>
                                )}
                              </>
                            )
                          })() : (
                            <p className="skp-drawer-empty">
                              此插件包未在 manifest 中声明独立技能目录。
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
