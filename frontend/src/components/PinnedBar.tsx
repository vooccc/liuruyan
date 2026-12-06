import { memo, useCallback, useEffect, useRef, useState } from 'react'
import './PinnedBar.css'
import {
  Pin,
  Pencil,
  X,
  Plus,
  Trash2,
  Folder,
  FolderOpen,
  Globe,
  Server,
  ExternalLink,
  Copy,
  Check,
  ChevronDown,
  Terminal,
  RotateCcw,
  Lock,
} from 'lucide-react'
import {
  type ScopeItem,
  type ScopeItemType,
  type SessionPinnedState,
  getSessionPinned,
  updateSessionPinnedGuideline,
  updateSessionPinnedScope,
} from '../api/chat'
import { getLryStatus } from '../api/lry'
import { getRuntime } from '../runtime'
import { API_BASE } from '../api/base'

const SCOPE_TYPE_LABELS: Record<ScopeItemType, string> = {
  file: '文件',
  directory: '目录',
  code_context: 'Symbol',
  rule: '规则',
  code_map: 'Code Map',
}

const SCOPE_TYPES: ScopeItemType[] = ['file', 'directory', 'code_context', 'rule', 'code_map']

const RECENT_WORKSPACES_KEY = 'lry_recent_workspaces'

interface PinnedBarProps {
  sessionId: string | null
  /** 外部递增触发重新拉取（@ mention 选中后通知 PinnedBar 刷新）。 */
  refreshKey?: number
  /** 当前是否有任务在执行中（流式生成或工具调用执行期间锁定工作区切换，避免路径冲突） */
  isBusy?: boolean
  /** 当 sessionId 为空（新会话准备态）时，用户操作（切换工作区/编辑Pin）按需自动创建会话 */
  onEnsureSession?: () => Promise<string>
}

/* ============================================================================
   上拉式工作区列表菜单（支持一键打开本地文件夹、最近使用列表、SSH/WSL 远程连接）
   ============================================================================ */

interface WorkspacePopoverProps {
  currentPath: string
  defaultPath: string
  isCustom: boolean
  isRemote: boolean
  onSelectLocalPath: (path: string) => Promise<void>
  onSelectRemote: (url: string, label: string) => Promise<void>
  onResetDefault: () => Promise<void>
  onClose: () => void
  triggerRef?: React.RefObject<HTMLElement | null>
}

function WorkspacePopover({
  currentPath,
  defaultPath,
  isCustom,
  isRemote,
  onSelectLocalPath,
  onSelectRemote,
  onResetDefault,
  onClose,
  triggerRef,
}: WorkspacePopoverProps) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<'local' | 'remote'>(isRemote ? 'remote' : 'local')
  const [remoteSubTab, setRemoteSubTab] = useState<'ssh' | 'wsl'>(
    currentPath.startsWith('\\\\wsl$') ? 'wsl' : 'ssh'
  )

  // SSH fields
  const [sshHost, setSshHost] = useState('')
  const [sshPort, setSshPort] = useState('22')
  const [sshUser, setSshUser] = useState('root')
  const [sshRemotePath, setSshRemotePath] = useState('/var/www/my-project')

  // WSL fields
  const [wslDistro, setWslDistro] = useState('Ubuntu')
  const [wslPath, setWslPath] = useState('/home/user/project')

  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [recentList, setRecentList] = useState<string[]>([])
  const [manualPath, setManualPath] = useState('')

  const handleApplyManualPath = async () => {
    const trimmed = manualPath.trim().replace(/^["']|["']$/g, '').trim()
    if (!trimmed) {
      setError('请输入项目绝对路径')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onSelectLocalPath(trimmed)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '绑定项目路径失败')
    } finally {
      setBusy(false)
    }
  }

  // 点击外部与 ESC 键监听
  useEffect(() => {
    const handleMousedown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        (!triggerRef?.current || !triggerRef.current.contains(target))
      ) {
        onClose()
      }
    }
    const handleKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', handleMousedown)
    document.addEventListener('keydown', handleKeydown)
    return () => {
      document.removeEventListener('mousedown', handleMousedown)
      document.removeEventListener('keydown', handleKeydown)
    }
  }, [onClose, triggerRef])

  useEffect(() => {
    try {
      const saved = localStorage.getItem(RECENT_WORKSPACES_KEY)
      const list: string[] = saved ? JSON.parse(saved) : []
      if (defaultPath && !list.includes(defaultPath)) {
        list.push(defaultPath)
      }
      setRecentList(list)
    } catch {
      // ignore
    }
  }, [defaultPath])

  const handleCopyPath = () => {
    if (!currentPath) return
    navigator.clipboard.writeText(currentPath)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  const handleOpenFolderInExplorer = async () => {
    if (!currentPath || isRemote) return
    try {
      await fetch(`${API_BASE}/workspace/open-folder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: currentPath }),
      })
    } catch (err) {
      console.warn('打开文件夹失败:', err)
    }
  }

  // 一键呼出系统文件夹选择器（0 多余点击！）
  const handlePickLocalDirectory = async () => {
    setBusy(true)
    setError(null)
    try {
      const runtime = await getRuntime()
      const selected = await runtime.dialog.pickDirectory({
        title: '选择工作区项目文件夹',
        defaultPath: currentPath || defaultPath || undefined,
      })
      if (selected) {
        await onSelectLocalPath(selected)
        onClose()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '选择文件夹失败'
      if (msg.includes('dialog.pickDirectory') || msg.includes('当前运行环境不可用')) {
        setError('当前为浏览器模式，无法调起系统文件夹选择器。请在下方直接输入或粘贴项目绝对路径。')
      } else {
        setError(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  const handleApplySsh = async () => {
    if (!sshHost.trim()) {
      setError('请输入远程服务器主机 IP 或域名')
      return
    }
    const host = sshHost.trim()
    const port = sshPort.trim() || '22'
    const user = sshUser.trim() || 'root'
    const rpath = sshRemotePath.trim() || '/'
    const sshUrl = `ssh://${user}@${host}:${port}${rpath.startsWith('/') ? rpath : `/${rpath}`}`
    const label = `SSH: ${host}${rpath}`
    setBusy(true)
    setError(null)
    try {
      await onSelectRemote(sshUrl, label)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '绑定远程工作区失败')
    } finally {
      setBusy(false)
    }
  }

  const handleApplyWsl = async () => {
    const distro = wslDistro.trim() || 'Ubuntu'
    const subPath = wslPath.trim().replace(/^\//, '').replace(/\//g, '\\')
    const fullWslPath = `\\\\wsl$\\${distro}\\${subPath}`
    setBusy(true)
    setError(null)
    try {
      await onSelectRemote(fullWslPath, `WSL: ${distro}`)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '绑定 WSL 工作区失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="workspace-popover" ref={popoverRef} role="menu">
      {/* 头部摘要与快捷工具 */}
      <div className="ws-popover-header">
        <div className="ws-popover-title">
          <span className={`pinned-workspace-dot ${isRemote ? 'is-remote' : 'is-local'}`} />
          <span className="ws-popover-title-text">
            {isRemote ? '远程连接' : isCustom ? '指定项目' : '默认根目录'}
          </span>
        </div>
        <div className="ws-popover-quick-tools">
          {currentPath && (
            <button
              type="button"
              className="ws-popover-tool-btn"
              onClick={handleCopyPath}
              title={copied ? '已复制！' : '复制完整路径'}
            >
              {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            </button>
          )}
          {!isRemote && currentPath && (
            <button
              type="button"
              className="ws-popover-tool-btn"
              onClick={handleOpenFolderInExplorer}
              title="在系统文件管理器中打开"
            >
              <ExternalLink size={12} />
            </button>
          )}
        </div>
      </div>

      {/* 当前路径预览卡片 */}
      <div className="ws-popover-path-bar" title={currentPath}>
        <span className="ws-popover-path-text">{currentPath || '(未设置工作区路径)'}</span>
      </div>

      {/* 选项卡：本地项目 vs 远程连接 */}
      <div className="ws-popover-tabs">
        <button
          type="button"
          className={`ws-popover-tab-btn ${tab === 'local' ? 'is-active' : ''}`}
          onClick={() => setTab('local')}
        >
          <Folder size={12} />
          <span>本地项目</span>
        </button>
        <button
          type="button"
          className={`ws-popover-tab-btn ${tab === 'remote' ? 'is-active' : ''}`}
          onClick={() => setTab('remote')}
        >
          <Globe size={12} />
          <span>远程连接</span>
        </button>
      </div>

      {/* 选项卡内容区 */}
      <div className="ws-popover-body">
        {tab === 'local' ? (
          <div className="ws-popover-local-pane">
            {/* 一键打开本地文件夹（直接呼出系统弹窗，0多余点击！） */}
            <button
              type="button"
              className="ws-popover-action-row"
              onClick={handlePickLocalDirectory}
              disabled={busy}
            >
              <div className="ws-popover-action-icon">
                <FolderOpen size={15} />
              </div>
              <div className="ws-popover-action-meta">
                <span className="ws-popover-action-main">打开本地文件夹…</span>
                <span className="ws-popover-action-sub">唤起系统资源管理器挑选项目</span>
              </div>
            </button>

            {/* 手动输入绝对路径（支持纯 Web 模式或快速粘贴路径） */}
            <div className="ws-popover-manual-block">
              <div className="ws-popover-section-label">手动指定项目路径</div>
              <div className="ws-popover-manual-row">
                <input
                  type="text"
                  className="ws-popover-manual-input"
                  placeholder="输入绝对路径，如 ."
                  value={manualPath}
                  onChange={(e) => setManualPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      handleApplyManualPath()
                    }
                  }}
                  disabled={busy}
                />
                <button
                  type="button"
                  className="ws-popover-manual-btn"
                  onClick={handleApplyManualPath}
                  disabled={busy || !manualPath.trim()}
                >
                  确定
                </button>
              </div>
            </div>

            {/* 最近使用项目列表 */}
            {recentList.length > 0 && (
              <div className="ws-popover-recent-block">
                <div className="ws-popover-section-label">最近使用</div>
                <div className="ws-popover-items-list">
                  {recentList.map((recentPath) => {
                    const isSelected =
                      recentPath.toLowerCase() === (currentPath || '').toLowerCase()
                    const leaf = recentPath.split(/[\\/]/).filter(Boolean).pop() || recentPath
                    const isDefault =
                      defaultPath && recentPath.toLowerCase() === defaultPath.toLowerCase()
                    return (
                      <button
                        key={recentPath}
                        type="button"
                        className={`ws-popover-item ${isSelected ? 'is-active' : ''}`}
                        onClick={async () => {
                          await onSelectLocalPath(recentPath)
                          onClose()
                        }}
                        title={recentPath}
                      >
                        <Folder size={13} className="ws-popover-item-icon" />
                        <div className="ws-popover-item-info">
                          <div className="ws-popover-item-name">
                            <span>{leaf}</span>
                            {isDefault && <span className="ws-item-tag">默认</span>}
                          </div>
                          <div className="ws-popover-item-path">{recentPath}</div>
                        </div>
                        {isSelected && <Check size={13} className="ws-popover-item-check" />}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* 恢复默认工程目录（仅在指定了自定义路径且非默认时显示） */}
            {isCustom && !isRemote && (
              <button
                type="button"
                className="ws-popover-reset-row"
                onClick={async () => {
                  await onResetDefault()
                  onClose()
                }}
                disabled={busy}
              >
                <RotateCcw size={12} />
                <span>恢复为工程默认根目录</span>
              </button>
            )}
          </div>
        ) : (
          <div className="ws-popover-remote-pane">
            <div className="ws-popover-remote-notice">
              💡 远程工作区当前处于实验性阶段，建议优先在本地检出代码以享受完整工具链支持。
            </div>

            {/* 子选项卡：SSH vs WSL */}
            <div className="ws-popover-subtabs">
              <button
                type="button"
                className={`ws-popover-subtab-btn ${remoteSubTab === 'ssh' ? 'is-active' : ''}`}
                onClick={() => setRemoteSubTab('ssh')}
              >
                <Server size={11} />
                <span>SSH 主机</span>
              </button>
              <button
                type="button"
                className={`ws-popover-subtab-btn ${remoteSubTab === 'wsl' ? 'is-active' : ''}`}
                onClick={() => setRemoteSubTab('wsl')}
              >
                <Terminal size={11} />
                <span>WSL 子系统</span>
              </button>
            </div>

            {remoteSubTab === 'ssh' ? (
              <div className="ws-popover-form">
                <div className="ws-form-grid-2">
                  <div className="ws-form-field">
                    <label>主机 / IP</label>
                    <input
                      type="text"
                      className="ws-form-input"
                      placeholder="192.168.1.100"
                      value={sshHost}
                      onChange={(e) => setSshHost(e.target.value)}
                    />
                  </div>
                  <div className="ws-form-field" style={{ width: '70px' }}>
                    <label>端口</label>
                    <input
                      type="text"
                      className="ws-form-input"
                      placeholder="22"
                      value={sshPort}
                      onChange={(e) => setSshPort(e.target.value)}
                    />
                  </div>
                </div>

                <div className="ws-form-field">
                  <label>用户名</label>
                  <input
                    type="text"
                    className="ws-form-input"
                    placeholder="root / ubuntu"
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                  />
                </div>

                <div className="ws-form-field">
                  <label>远程项目目录</label>
                  <input
                    type="text"
                    className="ws-form-input"
                    placeholder="/var/www/my-project"
                    value={sshRemotePath}
                    onChange={(e) => setSshRemotePath(e.target.value)}
                  />
                </div>

                <div className="ws-remote-preview">
                  <code>
                    ssh://{sshUser || 'user'}@{sshHost || 'host'}:{sshPort || '22'}
                    {sshRemotePath.startsWith('/') ? sshRemotePath : `/${sshRemotePath}`}
                  </code>
                </div>

                <button
                  type="button"
                  className="ws-submit-btn"
                  onClick={handleApplySsh}
                  disabled={busy || !sshHost.trim()}
                >
                  连接并绑定远程工作区
                </button>
              </div>
            ) : (
              <div className="ws-popover-form">
                <div className="ws-form-field">
                  <label>WSL 发行版名称</label>
                  <div className="ws-distro-presets">
                    {['Ubuntu', 'Debian', 'openSUSE'].map((d) => (
                      <button
                        key={d}
                        type="button"
                        className={`ws-distro-pill ${wslDistro === d ? 'is-active' : ''}`}
                        onClick={() => setWslDistro(d)}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="ws-form-field">
                  <label>Linux 内部路径</label>
                  <input
                    type="text"
                    className="ws-form-input"
                    placeholder="/home/user/project"
                    value={wslPath}
                    onChange={(e) => setWslPath(e.target.value)}
                  />
                </div>

                <div className="ws-remote-preview">
                  <code>
                    \\wsl$\{wslDistro}\{wslPath.replace(/^\//, '').replace(/\//g, '\\')}
                  </code>
                </div>

                <button
                  type="button"
                  className="ws-submit-btn"
                  onClick={handleApplyWsl}
                  disabled={busy}
                >
                  绑定 WSL 工作区
                </button>
              </div>
            )}
          </div>
        )}

        {error && <div className="ws-popover-error">{error}</div>}
      </div>
    </div>
  )
}

/* ============================================================================
   上下文编辑器上拉浮层（风格完全对齐 WorkspacePopover）
   ============================================================================ */

interface PinnedEditorProps {
  initialGuideline: string | null
  initialScope: ScopeItem[]
  onSave: (guideline: string | null, scope: ScopeItem[]) => Promise<void>
  onClose: () => void
  triggerRef?: React.RefObject<HTMLElement | null>
}

function PinnedPopover({ initialGuideline, initialScope, onSave, onClose, triggerRef }: PinnedEditorProps) {
  const popoverRef = useRef<HTMLDivElement>(null)
  const [tab, setTab] = useState<'scope' | 'guideline'>('scope')
  const [guideline, setGuideline] = useState<string>(initialGuideline || '')
  const [scope, setScope] = useState<ScopeItem[]>(() => initialScope.map((it) => ({ ...it })))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // 点击外部与 ESC 键监听
  useEffect(() => {
    const handleMousedown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        popoverRef.current &&
        !popoverRef.current.contains(target) &&
        (!triggerRef?.current || !triggerRef.current.contains(target))
      ) {
        onClose()
      }
    }
    const handleKeydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', handleMousedown)
    document.addEventListener('keydown', handleKeydown)
    return () => {
      document.removeEventListener('mousedown', handleMousedown)
      document.removeEventListener('keydown', handleKeydown)
    }
  }, [onClose, triggerRef])

  const updateItem = useCallback((idx: number, patch: Partial<ScopeItem>) => {
    setScope((prev) => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)))
  }, [])

  const removeItem = useCallback((idx: number) => {
    setScope((prev) => prev.filter((_, i) => i !== idx))
  }, [])

  const addItem = useCallback(() => {
    setScope((prev) => [...prev, { type: 'file', path: '' }])
    setTab('scope')
  }, [])

  const handleClearAll = useCallback(() => {
    setGuideline('')
    setScope([])
  }, [])

  const handleSave = useCallback(async () => {
    setSaving(true)
    setError(null)
    try {
      const cleanedScope = scope
        .map((it) => ({ ...it, path: it.path.trim(), label: it.label?.trim() || undefined }))
        .filter((it) => it.type === 'code_map' || it.path.length > 0)
      const cleanedGuideline = guideline.trim() ? guideline : null
      await onSave(cleanedGuideline, cleanedScope)
      onClose()
    } catch (exc) {
      setError(exc instanceof Error ? exc.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }, [guideline, scope, onSave, onClose])

  const totalCount = scope.length + (guideline.trim() ? 1 : 0)

  return (
    <div className="pinned-popover" ref={popoverRef} role="menu">
      {/* 头部摘要与快捷工具 */}
      <div className="ws-popover-header">
        <div className="ws-popover-title">
          <span
            className="pinned-workspace-dot"
            style={
              totalCount > 0
                ? { background: '#6366f1', boxShadow: '0 0 5px rgba(99, 102, 241, 0.55)' }
                : { background: '#94a3b8' }
            }
          />
          <span className="ws-popover-title-text">Pinned Context</span>
          {totalCount > 0 && <span className="pinned-custom-badge">{totalCount} 项</span>}
        </div>
        <div className="ws-popover-quick-tools">
          {totalCount > 0 && (
            <button
              type="button"
              className="ws-popover-tool-btn"
              onClick={handleClearAll}
              title="清空所有 Pin 项与指令"
            >
              <Trash2 size={12} />
            </button>
          )}
          <button
            type="button"
            className="ws-popover-tool-btn"
            onClick={onClose}
            title="关闭"
          >
            <X size={12} />
          </button>
        </div>
      </div>

      {/* 当前 Context 概览卡片 */}
      <div className="ws-popover-path-bar" title={guideline || '未设置指令'}>
        <span className="ws-popover-path-text">
          {guideline.trim()
            ? `Guideline: ${guideline.trim()}`
            : scope.length > 0
            ? `已关注 ${scope.length} 项（${scope.map((s) => s.path || s.type).slice(0, 3).join(', ')}${scope.length > 3 ? '…' : ''}）`
            : '(未设置置顶规则或关注文件)'}
        </span>
      </div>

      {/* 选项卡：关注范围 vs 提示指令 */}
      <div className="ws-popover-tabs">
        <button
          type="button"
          className={`ws-popover-tab-btn ${tab === 'scope' ? 'is-active' : ''}`}
          onClick={() => setTab('scope')}
        >
          <Folder size={12} />
          <span>关注范围 ({scope.length})</span>
        </button>
        <button
          type="button"
          className={`ws-popover-tab-btn ${tab === 'guideline' ? 'is-active' : ''}`}
          onClick={() => setTab('guideline')}
        >
          <Pin size={12} />
          <span>提示指令 {guideline.trim() ? '(已设)' : ''}</span>
        </button>
      </div>

      {/* 选项卡内容区 */}
      <div className="ws-popover-body pinned-popover-body">
        {tab === 'scope' ? (
          <div className="pinned-popover-scope-pane">
            {/* 一键添加关注项（与打开本地文件夹风格一致的高质感卡片） */}
            <button
              type="button"
              className="ws-popover-action-row"
              onClick={addItem}
            >
              <div className="ws-popover-action-icon">
                <Plus size={15} />
              </div>
              <div className="ws-popover-action-meta">
                <span className="ws-popover-action-main">添加关注项…</span>
                <span className="ws-popover-action-sub">关注文件、目录、规则、Symbol 或 Code Map</span>
              </div>
            </button>

            {/* Scope 列表 */}
            {scope.length === 0 ? (
              <div className="pinned-empty-hint">还没有置顶任何文件或范围。点击上方「添加关注项」开始。</div>
            ) : (
              <div className="pinned-popover-items-list">
                {scope.map((item, idx) => (
                  <div key={idx} className="pinned-popover-scope-row">
                    <select
                      className="pinned-scope-type"
                      value={item.type}
                      onChange={(e) => updateItem(idx, { type: e.target.value as ScopeItemType })}
                    >
                      {SCOPE_TYPES.map((t) => (
                        <option key={t} value={t}>
                          {SCOPE_TYPE_LABELS[t]}
                        </option>
                      ))}
                    </select>
                    <input
                      className="pinned-scope-path"
                      type="text"
                      placeholder={
                        item.type === 'code_context'
                          ? 'symbol 名（如 SessionManager）'
                          : item.type === 'code_map'
                          ? '可留空，默认 CODE_MAP.md'
                          : '相对路径（如 backend/main.py）'
                      }
                      value={item.path}
                      onChange={(e) => updateItem(idx, { path: e.target.value })}
                    />
                    <input
                      className="pinned-scope-label"
                      type="text"
                      placeholder="显示名（可选）"
                      value={item.label || ''}
                      onChange={(e) => updateItem(idx, { label: e.target.value })}
                    />
                    <button
                      type="button"
                      className="pinned-icon-btn"
                      onClick={() => removeItem(idx)}
                      aria-label="删除"
                      title="删除此项"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="pinned-popover-guideline-pane">
            <div className="ws-popover-section-label">会话级 Guideline 指令</div>
            <div className="pinned-popover-guideline-hint">
              💡 每轮对话将自动注入到 System Prompt 末尾，用于指导 AI 回复原则与编码纪律。
            </div>
            <textarea
              className="pinned-guideline-input"
              value={guideline}
              onChange={(e) => setGuideline(e.target.value)}
              placeholder="例：始终用中文回复；优先改上游不要 workaround；禁止重构超出本次需求的代码"
              rows={5}
            />
          </div>
        )}

        {error && <div className="ws-popover-error">{error}</div>}
      </div>

      {/* 底部操作栏 */}
      <div className="pinned-popover-footer">
        <button
          type="button"
          className="pinned-btn-secondary pinned-popover-footer-btn"
          onClick={onClose}
          disabled={saving}
        >
          取消
        </button>
        <button
          type="button"
          className="pinned-btn-primary pinned-popover-footer-btn"
          onClick={handleSave}
          disabled={saving}
        >
          {saving ? '保存中…' : '保存变更'}
        </button>
      </div>
    </div>
  )
}

/* ============================================================================
   PinnedBar 主组件
   ============================================================================ */

function PinnedBar({ sessionId, refreshKey = 0, isBusy = false, onEnsureSession }: PinnedBarProps) {
  const [state, setState] = useState<SessionPinnedState | null>(null)
  const [editorOpen, setEditorOpen] = useState(false)
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false)
  const [busyToast, setBusyToast] = useState(false)
  const [defaultWorkspaceRoot, setDefaultWorkspaceRoot] = useState<string>('')

  const workspaceTriggerRef = useRef<HTMLButtonElement>(null)
  const pinTriggerRef = useRef<HTMLButtonElement>(null)

  // 1. 初始化拉取后端默认工作区根目录
  useEffect(() => {
    getLryStatus()
      .then((st) => {
        if (st?.workspace_root) {
          setDefaultWorkspaceRoot(st.workspace_root)
        }
      })
      .catch(() => {
        // ignore
      })
  }, [])

  // 2. 刷新当前会话的 pinned 状态
  const refresh = useCallback(async (sid: string) => {
    try {
      const data = await getSessionPinned(sid)
      setState(data)
    } catch {
      setState(null)
    }
  }, [])

  useEffect(() => {
    if (!sessionId) {
      setState(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const data = await getSessionPinned(sessionId)
        if (!cancelled) setState(data)
      } catch {
        if (!cancelled) setState(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sessionId, refreshKey])

  // 识别当前会话是否指定了专属工作区
  const workspaceScopeIdx =
    state?.scope?.findIndex(
      (it) =>
        it.type === 'directory' &&
        (it.label?.includes('工作区') ||
          it.label?.includes('远程') ||
          it.label?.includes('WSL') ||
          it.label?.includes('SSH') ||
          it.path.startsWith('ssh://') ||
          it.path.startsWith('\\\\wsl$'))
    ) ?? -1

  const activeWorkspaceItem = workspaceScopeIdx >= 0 ? state!.scope[workspaceScopeIdx] : null
  const isCustomWorkspace = !!activeWorkspaceItem
  const currentWorkspacePath = activeWorkspaceItem ? activeWorkspaceItem.path : defaultWorkspaceRoot

  // 远程判定
  const isRemoteWorkspace =
    currentWorkspacePath.startsWith('ssh://') ||
    currentWorkspacePath.startsWith('\\\\wsl$') ||
    currentWorkspacePath.includes('@')

  const remoteKind = currentWorkspacePath.startsWith('\\\\wsl$') ? 'WSL' : 'SSH'

  // 短名称提取
  let workspaceShortName = '指定工作区'
  if (currentWorkspacePath) {
    if (isRemoteWorkspace) {
      if (currentWorkspacePath.startsWith('ssh://')) {
        const afterProtocol = currentWorkspacePath.replace(/^ssh:\/\//, '')
        const hostPart = afterProtocol.split('/')[0] || ''
        const lastLeaf = afterProtocol.split('/').filter(Boolean).pop() || ''
        workspaceShortName = `${hostPart}:${lastLeaf}`
      } else {
        workspaceShortName = currentWorkspacePath.split(/[\\/]/).filter(Boolean).pop() || '远程'
      }
    } else {
      workspaceShortName = currentWorkspacePath.split(/[\\/]/).filter(Boolean).pop() || currentWorkspacePath
    }
  }

  // 切换工作区逻辑
  const handleSelectLocalWorkspace = useCallback(
    async (newPath: string) => {
      let targetSid = sessionId
      if (!targetSid) {
        if (!onEnsureSession) return
        targetSid = await onEnsureSession()
        if (!targetSid) return
      }
      const short = newPath.split(/[\\/]/).filter(Boolean).pop() || newPath
      const filteredScope = (state?.scope ?? []).filter((_, idx) => idx !== workspaceScopeIdx)
      const newScopeItem: ScopeItem = {
        type: 'directory',
        path: newPath,
        label: `工作区: ${short}`,
      }
      const nextScope = [newScopeItem, ...filteredScope]

      // 记入 localStorage
      try {
        const raw = localStorage.getItem(RECENT_WORKSPACES_KEY)
        const recents: string[] = raw ? JSON.parse(raw) : []
        const updated = [newPath, ...recents.filter((p) => p !== newPath)].slice(0, 6)
        localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(updated))
      } catch {
        // ignore
      }

      const result = await updateSessionPinnedScope(targetSid, nextScope)
      setState((prev) => (prev ? { ...prev, session_id: targetSid!, scope: result.scope } : { session_id: targetSid!, guideline: null, scope: result.scope }))
    },
    [sessionId, state, workspaceScopeIdx, onEnsureSession]
  )

  const handleSelectRemoteWorkspace = useCallback(
    async (remoteUrl: string, label: string) => {
      let targetSid = sessionId
      if (!targetSid) {
        if (!onEnsureSession) return
        targetSid = await onEnsureSession()
        if (!targetSid) return
      }
      const filteredScope = (state?.scope ?? []).filter((_, idx) => idx !== workspaceScopeIdx)
      const newScopeItem: ScopeItem = {
        type: 'directory',
        path: remoteUrl,
        label: label,
      }
      const nextScope = [newScopeItem, ...filteredScope]

      const result = await updateSessionPinnedScope(targetSid, nextScope)
      setState((prev) => (prev ? { ...prev, session_id: targetSid!, scope: result.scope } : { session_id: targetSid!, guideline: null, scope: result.scope }))
    },
    [sessionId, state, workspaceScopeIdx, onEnsureSession]
  )

  const handleResetDefaultWorkspace = useCallback(async () => {
    if (!sessionId || !state || workspaceScopeIdx < 0) return
    const nextScope = state.scope.filter((_, idx) => idx !== workspaceScopeIdx)
    const result = await updateSessionPinnedScope(sessionId, nextScope)
    setState((prev) => (prev ? { ...prev, scope: result.scope } : prev))
  }, [sessionId, state, workspaceScopeIdx])

  const handleRemoveItem = useCallback(
    async (idx: number) => {
      if (!sessionId || !state) return
      const next = state.scope.filter((_, i) => i !== idx)
      try {
        const result = await updateSessionPinnedScope(sessionId, next)
        setState((prev) => (prev ? { ...prev, scope: result.scope } : prev))
      } catch {
        void refresh(sessionId)
      }
    },
    [sessionId, state, refresh]
  )

  const handleSaveEditor = useCallback(
    async (guideline: string | null, scope: ScopeItem[]) => {
      let targetSid = sessionId
      if (!targetSid) {
        if (!onEnsureSession) return
        targetSid = await onEnsureSession()
        if (!targetSid) return
      }
      await updateSessionPinnedGuideline(targetSid, guideline)
      const result = await updateSessionPinnedScope(targetSid, scope)
      setState({
        session_id: targetSid,
        guideline,
        scope: result.scope,
      })
    },
    [sessionId, onEnsureSession]
  )

  if (!sessionId && !onEnsureSession) return null

  const hasGuideline = !!state?.guideline?.trim()
  // 过滤掉已经在最左侧工作区胶囊展示的工作区项，防止中间重复渲染
  const otherScopeItems = (state?.scope ?? []).filter((_, idx) => idx !== workspaceScopeIdx)
  const hasOtherScope = otherScopeItems.length > 0
  const hasAnyContext = hasGuideline || hasOtherScope

  return (
    <>
      <div className={`pinned-bar ${hasAnyContext || currentWorkspacePath ? '' : 'pinned-bar--empty'}`}>
        {/* 最左侧：专属工作区胶囊 + 上拉式浮层菜单 */}
        <div className="pinned-workspace-wrapper">
          <button
            ref={workspaceTriggerRef}
            type="button"
            className={`pinned-workspace-pill ${isRemoteWorkspace ? 'is-remote' : ''} ${
              isCustomWorkspace ? 'is-custom' : ''
            } ${isBusy ? 'is-busy' : ''} ${workspacePopoverOpen ? 'is-open' : ''}`}
            onClick={() => {
              if (isBusy) {
                setBusyToast(true)
                setTimeout(() => setBusyToast(false), 2400)
                return
              }
              setWorkspacePopoverOpen(!workspacePopoverOpen)
            }}
            title={
              isBusy
                ? '任务正在执行中，已锁定当前工作区以防文件读写冲突'
                : `当前工作区: ${currentWorkspacePath || '未指定'}\n点击快速切换项目或连接远程`
            }
          >
            <span className="pinned-ws-status-slot">
              {isBusy ? (
                <Lock size={12} className="pinned-ws-lock-icon" />
              ) : (
                <span className={`pinned-workspace-dot ${isRemoteWorkspace ? 'is-remote' : 'is-local'}`} />
              )}
            </span>
            {isRemoteWorkspace ? (
              <Globe size={13} className="pinned-ws-icon" />
            ) : (
              <Folder size={13} className="pinned-ws-icon" />
            )}
            <span className="pinned-ws-label">{workspaceShortName}</span>
            {isRemoteWorkspace && <span className="pinned-remote-badge">{remoteKind}</span>}
            {isCustomWorkspace && !isRemoteWorkspace && <span className="pinned-custom-badge">指定</span>}
            <ChevronDown
              size={11}
              className={`pinned-ws-arrow ${workspacePopoverOpen ? 'is-open' : ''}`}
            />
          </button>

          {/* 任务执行中锁定提示浮层 */}
          {busyToast && (
            <div className="pinned-busy-toast">
              <Lock size={12} />
              <span>任务执行中，已锁定工作区以防冲突</span>
            </div>
          )}

          {/* 上拉式工作区切换浮层 */}
          {workspacePopoverOpen && (
            <WorkspacePopover
              currentPath={currentWorkspacePath}
              defaultPath={defaultWorkspaceRoot}
              isCustom={isCustomWorkspace}
              isRemote={isRemoteWorkspace}
              onSelectLocalPath={handleSelectLocalWorkspace}
              onSelectRemote={handleSelectRemoteWorkspace}
              onResetDefault={handleResetDefaultWorkspace}
              onClose={() => setWorkspacePopoverOpen(false)}
              triggerRef={workspaceTriggerRef}
            />
          )}
        </div>

        {/* Guideline Chip */}
        {hasGuideline && (
          <div className="pinned-guideline-chip" title={state!.guideline || ''}>
            <Pin size={12} />
            <span className="pinned-guideline-chip-text">
              {(state!.guideline || '').length > 50
                ? `${(state!.guideline || '').slice(0, 50)}…`
                : state!.guideline}
            </span>
          </div>
        )}

        {/* 其它已 Pin 的文件 / 规则 / Code Map */}
        {hasOtherScope &&
          otherScopeItems.map((item, originalIdx) => {
            const actualIdx = state!.scope.indexOf(item)
            const label =
              item.label ||
              (item.type === 'code_context'
                ? item.path
                : item.path.split(/[\\/]/).pop() || item.path)
            return (
              <div
                key={`${item.type}:${item.path}:${originalIdx}`}
                className="pinned-scope-chip"
                title={`${SCOPE_TYPE_LABELS[item.type]}: ${item.path}`}
              >
                <span className="pinned-scope-chip-type">{SCOPE_TYPE_LABELS[item.type]}</span>
                <span className="pinned-scope-chip-label">{label || '(default)'}</span>
                <button
                  type="button"
                  className="pinned-scope-chip-remove"
                  onClick={() => handleRemoveItem(actualIdx)}
                  aria-label={`移除 ${label}`}
                >
                  <X size={11} />
                </button>
              </div>
            )
          })}

        {/* Pin 上下文编辑按钮与上拉浮层 */}
        <div className="pinned-popover-wrapper">
          <button
            ref={pinTriggerRef}
            type="button"
            className={`pinned-edit-btn ${editorOpen ? 'is-open' : ''} ${hasAnyContext ? 'has-context' : ''}`}
            onClick={() => setEditorOpen(!editorOpen)}
            title="编辑 Pinned Context（Guideline 与关注文件）"
          >
            {hasAnyContext ? (
              <>
                <Pencil size={12} />
                <span>Pin</span>
              </>
            ) : (
              <>
                <Pin size={12} />
                <span>Pin</span>
              </>
            )}
            <ChevronDown
              size={11}
              className={`pinned-edit-arrow ${editorOpen ? 'is-open' : ''}`}
            />
          </button>

          {/* 规则与 Scope 上拉浮层 */}
          {editorOpen && (
            <PinnedPopover
              initialGuideline={state?.guideline ?? null}
              initialScope={state?.scope ?? []}
              onSave={handleSaveEditor}
              onClose={() => setEditorOpen(false)}
              triggerRef={pinTriggerRef}
            />
          )}
        </div>
      </div>

    </>
  )
}

/* ============================================================================
   组件样式（高质感自适配、暗黑兼容）
   ============================================================================ */

export default memo(PinnedBar)
