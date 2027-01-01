import { memo, useCallback, useEffect, useRef, useState } from 'react'
import './WorkspaceBar.css'
import {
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
  getSessionWorkspace,
  updateSessionWorkspace,
} from '../api/chat'
import { getLryStatus } from '../api/lry'
import { getRuntime } from '../runtime'
import { API_BASE } from '../api/base'
import { useI18n } from '../i18n'
import GitBranchSwitcher from './GitBranchSwitcher'

const RECENT_WORKSPACES_KEY = 'lry_recent_workspaces'

interface WorkspaceBarProps {
  sessionId: string | null
  /** 当前是否有任务在执行中（流式生成或工具调用执行期间锁定工作区切换，避免路径冲突） */
  isBusy?: boolean
  /** 当 sessionId 为空（新会话准备态）时，用户切换工作区按需自动创建会话 */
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
  onSelectRemote: (url: string) => Promise<void>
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
  const { t } = useI18n()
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
      setError(t('workspace.err.emptyPath'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onSelectLocalPath(trimmed)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('workspace.err.bindLocal'))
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
        title: t('workspace.pickDialogTitle'),
        defaultPath: currentPath || defaultPath || undefined,
      })
      if (selected) {
        await onSelectLocalPath(selected)
        onClose()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('workspace.err.pickDir')
      if (msg.includes('dialog.pickDirectory') || msg.includes('当前运行环境不可用')) {
        setError(t('workspace.err.webNoPicker'))
      } else {
        setError(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  const handleApplySsh = async () => {
    if (!sshHost.trim()) {
      setError(t('workspace.err.emptySshHost'))
      return
    }
    const host = sshHost.trim()
    const port = sshPort.trim() || '22'
    const user = sshUser.trim() || 'root'
    const rpath = sshRemotePath.trim() || '/'
    const sshUrl = `ssh://${user}@${host}:${port}${rpath.startsWith('/') ? rpath : `/${rpath}`}`
    setBusy(true)
    setError(null)
    try {
      await onSelectRemote(sshUrl)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('workspace.err.bindRemote'))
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
      await onSelectRemote(fullWslPath)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : t('workspace.err.bindWsl'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="workspace-popover" ref={popoverRef} role="menu">
      {/* 头部摘要与快捷工具 */}
      <div className="ws-popover-header">
        <div className="ws-popover-title">
          <span className={`ws-status-dot ${isRemote ? 'is-remote' : 'is-local'}`} />
          <span className="ws-popover-title-text">
            {isRemote
              ? t('workspace.status.remote')
              : isCustom
                ? t('workspace.status.custom')
                : t('workspace.status.default')}
          </span>
        </div>
        <div className="ws-popover-quick-tools">
          {currentPath && (
            <button
              type="button"
              className="ws-popover-tool-btn"
              onClick={handleCopyPath}
              title={copied ? t('workspace.copiedBang') : t('workspace.copyPath')}
            >
              {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            </button>
          )}
          {!isRemote && currentPath && (
            <button
              type="button"
              className="ws-popover-tool-btn"
              onClick={handleOpenFolderInExplorer}
              title={t('workspace.openExplorer')}
            >
              <ExternalLink size={12} />
            </button>
          )}
        </div>
      </div>

      {/* 当前路径预览卡片 */}
      <div className="ws-popover-path-bar" title={currentPath}>
        <span className="ws-popover-path-text">{currentPath || t('workspace.unsetPath')}</span>
      </div>

      {/* 选项卡：本地项目 vs 远程连接 */}
      <div className="ws-popover-tabs">
        <button
          type="button"
          className={`ws-popover-tab-btn ${tab === 'local' ? 'is-active' : ''}`}
          onClick={() => setTab('local')}
        >
          <Folder size={12} />
          <span>{t('workspace.tab.local')}</span>
        </button>
        <button
          type="button"
          className={`ws-popover-tab-btn ${tab === 'remote' ? 'is-active' : ''}`}
          onClick={() => setTab('remote')}
        >
          <Globe size={12} />
          <span>{t('workspace.tab.remote')}</span>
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
                <span className="ws-popover-action-main">{t('workspace.pickLocalMain')}</span>
                <span className="ws-popover-action-sub">{t('workspace.pickLocalSub')}</span>
              </div>
            </button>

            {/* 手动输入绝对路径（支持纯 Web 模式或快速粘贴路径） */}
            <div className="ws-popover-manual-block">
              <div className="ws-popover-section-label">{t('workspace.manualSection')}</div>
              <div className="ws-popover-manual-row">
                <input
                  type="text"
                  className="ws-popover-manual-input"
                  placeholder={t('workspace.manualPlaceholder')}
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
                  {t('workspace.apply')}
                </button>
              </div>
            </div>

            {/* 最近使用项目列表 */}
            {recentList.length > 0 && (
              <div className="ws-popover-recent-block">
                <div className="ws-popover-section-label">{t('workspace.recentSection')}</div>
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
                            {isDefault && <span className="ws-item-tag">{t('workspace.defaultBadge')}</span>}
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
                <span>{t('workspace.resetDefault')}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="ws-popover-remote-pane">
            <div className="ws-popover-remote-notice">
              {t('workspace.remoteNotice')}
            </div>

            {/* 子选项卡：SSH vs WSL */}
            <div className="ws-popover-subtabs">
              <button
                type="button"
                className={`ws-popover-subtab-btn ${remoteSubTab === 'ssh' ? 'is-active' : ''}`}
                onClick={() => setRemoteSubTab('ssh')}
              >
                <Server size={11} />
                <span>{t('workspace.subtab.ssh')}</span>
              </button>
              <button
                type="button"
                className={`ws-popover-subtab-btn ${remoteSubTab === 'wsl' ? 'is-active' : ''}`}
                onClick={() => setRemoteSubTab('wsl')}
              >
                <Terminal size={11} />
                <span>{t('workspace.subtab.wsl')}</span>
              </button>
            </div>

            {remoteSubTab === 'ssh' ? (
              <div className="ws-popover-form">
                <div className="ws-form-grid-2">
                  <div className="ws-form-field">
                    <label>{t('workspace.ssh.host')}</label>
                    <input
                      type="text"
                      className="ws-form-input"
                      placeholder="192.168.1.100"
                      value={sshHost}
                      onChange={(e) => setSshHost(e.target.value)}
                    />
                  </div>
                  <div className="ws-form-field" style={{ width: '70px' }}>
                    <label>{t('workspace.ssh.port')}</label>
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
                  <label>{t('workspace.ssh.user')}</label>
                  <input
                    type="text"
                    className="ws-form-input"
                    placeholder="root / ubuntu"
                    value={sshUser}
                    onChange={(e) => setSshUser(e.target.value)}
                  />
                </div>

                <div className="ws-form-field">
                  <label>{t('workspace.ssh.remotePath')}</label>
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
                  {t('workspace.ssh.submit')}
                </button>
              </div>
            ) : (
              <div className="ws-popover-form">
                <div className="ws-form-field">
                  <label>{t('workspace.wsl.distro')}</label>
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
                  <label>{t('workspace.wsl.linuxPath')}</label>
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
                  {t('workspace.wsl.submit')}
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
   工作区栏主组件（会话级工作区绑定，右侧预留后续 Git 分支/Worktree 切换槽位）
   ============================================================================ */

function WorkspaceBar({ sessionId, isBusy = false, onEnsureSession }: WorkspaceBarProps) {
  const { t } = useI18n()
  const [customWorkspacePath, setCustomWorkspacePath] = useState<string | null>(null)
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false)
  const [busyToast, setBusyToast] = useState(false)
  const [defaultWorkspaceRoot, setDefaultWorkspaceRoot] = useState<string>('')

  const workspaceTriggerRef = useRef<HTMLButtonElement>(null)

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

  // 2. 拉取当前会话绑定的工作区路径
  useEffect(() => {
    if (!sessionId) {
      setCustomWorkspacePath(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const data = await getSessionWorkspace(sessionId)
        if (!cancelled) setCustomWorkspacePath(data.workspace_path || null)
      } catch {
        if (!cancelled) setCustomWorkspacePath(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [sessionId])

  const isCustomWorkspace = !!customWorkspacePath
  const currentWorkspacePath = customWorkspacePath || defaultWorkspaceRoot

  // 远程判定
  const isRemoteWorkspace =
    currentWorkspacePath.startsWith('ssh://') ||
    currentWorkspacePath.startsWith('\\\\wsl$') ||
    currentWorkspacePath.includes('@')

  const remoteKind = currentWorkspacePath.startsWith('\\\\wsl$') ? 'WSL' : 'SSH'

  // 短名称提取
  let workspaceShortName = t('workspace.shortDefault')
  if (currentWorkspacePath) {
    if (isRemoteWorkspace) {
      if (currentWorkspacePath.startsWith('ssh://')) {
        const afterProtocol = currentWorkspacePath.replace(/^ssh:\/\//, '')
        const hostPart = afterProtocol.split('/')[0] || ''
        const lastLeaf = afterProtocol.split('/').filter(Boolean).pop() || ''
        workspaceShortName = `${hostPart}:${lastLeaf}`
      } else {
        workspaceShortName =
          currentWorkspacePath.split(/[\\/]/).filter(Boolean).pop() || t('workspace.shortRemote')
      }
    } else {
      workspaceShortName = currentWorkspacePath.split(/[\\/]/).filter(Boolean).pop() || currentWorkspacePath
    }
  }

  // 切换本地工作区
  const handleSelectLocalWorkspace = useCallback(
    async (newPath: string) => {
      let targetSid = sessionId
      if (!targetSid) {
        if (!onEnsureSession) return
        targetSid = await onEnsureSession()
        if (!targetSid) return
      }

      // 切回默认工作区时直接清空会话覆盖，不留多余「指定」徽标
      const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase()
      if (defaultWorkspaceRoot && norm(newPath) === norm(defaultWorkspaceRoot)) {
        const result = await updateSessionWorkspace(targetSid, null)
        setCustomWorkspacePath(result.workspace_path)
        return
      }

      // 记入 localStorage 最近使用列表
      try {
        const raw = localStorage.getItem(RECENT_WORKSPACES_KEY)
        const recents: string[] = raw ? JSON.parse(raw) : []
        const updated = [newPath, ...recents.filter((p) => p !== newPath)].slice(0, 6)
        localStorage.setItem(RECENT_WORKSPACES_KEY, JSON.stringify(updated))
      } catch {
        // ignore
      }

      const result = await updateSessionWorkspace(targetSid, newPath)
      setCustomWorkspacePath(result.workspace_path)
    },
    [sessionId, onEnsureSession, defaultWorkspaceRoot]
  )

  const handleSelectRemoteWorkspace = useCallback(
    async (remoteUrl: string) => {
      let targetSid = sessionId
      if (!targetSid) {
        if (!onEnsureSession) return
        targetSid = await onEnsureSession()
        if (!targetSid) return
      }
      const result = await updateSessionWorkspace(targetSid, remoteUrl)
      setCustomWorkspacePath(result.workspace_path)
    },
    [sessionId, onEnsureSession]
  )

  const handleResetDefaultWorkspace = useCallback(async () => {
    if (!sessionId || !customWorkspacePath) return
    const result = await updateSessionWorkspace(sessionId, null)
    setCustomWorkspacePath(result.workspace_path)
  }, [sessionId, customWorkspacePath])

  const handleBusyBlocked = useCallback(() => {
    setBusyToast(true)
    setTimeout(() => setBusyToast(false), 2400)
  }, [])

  if (!sessionId && !onEnsureSession) return null

  return (
    <div className={`workspace-bar ${currentWorkspacePath ? '' : 'workspace-bar--empty'}`}>
      {/* 最左侧：专属工作区切换 + 上拉式浮层菜单 */}
      <div className="ws-trigger-wrapper">
        <button
          ref={workspaceTriggerRef}
          type="button"
          className={`ws-trigger-pill ${isRemoteWorkspace ? 'is-remote' : ''} ${
            isCustomWorkspace ? 'is-custom' : ''
          } ${isBusy ? 'is-busy' : ''} ${workspacePopoverOpen ? 'is-open' : ''}`}
          aria-disabled={isBusy || undefined}
          onClick={() => {
            if (isBusy) {
              handleBusyBlocked()
              return
            }
            setWorkspacePopoverOpen(!workspacePopoverOpen)
          }}
          title={
            isBusy
              ? t('workspace.triggerBusyTitle')
              : t('workspace.triggerTitle', { path: currentWorkspacePath || t('workspace.unsetShort') })
          }
        >
          {isRemoteWorkspace ? (
            <Globe size={14} className="ws-icon is-remote" />
          ) : (
            <Folder size={14} className="ws-icon is-local" />
          )}
          <span className="ws-label">{workspaceShortName}</span>
          {isRemoteWorkspace && <span className="ws-remote-badge">{remoteKind}</span>}
          {isCustomWorkspace && !isRemoteWorkspace && (
            <span className="ws-custom-badge">{t('workspace.customBadge')}</span>
          )}
          {isBusy ? (
            <Lock size={11} className="ws-lock-icon" aria-hidden="true" />
          ) : (
            <ChevronDown
              size={12}
              className={`ws-arrow ${workspacePopoverOpen ? 'is-open' : ''}`}
            />
          )}
        </button>

        {/* 任务执行中锁定提示浮层 */}
        {busyToast && (
          <div className="ws-busy-toast">
            <Lock size={12} className="ws-busy-toast-icon" aria-hidden="true" />
            <span>{t('workspace.busyToast')}</span>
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

      {/* 紧邻工作区：Git 分支 / Worktree 切换器（非 Git 目录自动隐藏） */}
      <GitBranchSwitcher
        workspacePath={currentWorkspacePath}
        isRemote={isRemoteWorkspace}
        isBusy={isBusy}
        onBusyBlocked={handleBusyBlocked}
        onSwitchWorkspace={handleSelectLocalWorkspace}
      />
    </div>
  )
}

export default memo(WorkspaceBar)
