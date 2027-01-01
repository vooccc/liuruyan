import './CoCreationCanvas.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent,
} from 'react'
import {
  Check,
  ChevronDown,
  Code2,
  Copy,
  FileText,
  FolderOpen,
  Globe,
  Image as ImagesIcon,
  Layers,
  PanelRightClose,
  Plus,
  RotateCcw,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react'
import type { Agent } from '../../api/chat'
import { useI18n } from '../../i18n'
import { revealLocalFile } from '../../lib/externalLinks'
import {
  EMPTY_CANVAS_SCOPE,
  useCanvasStore,
  type CanvasArtifact,
  type CanvasArtifactKind,
  type CanvasComposerQuote,
} from '../../stores/canvasStore'
import AgentAvatar from '../AgentAvatar'
import { getAvatarFallback, getAvatarSrc } from '../avatarUtils'
import { ResizeHandle, useResizableWidth } from '../useResizableWidth'
import { CanvasGalleryStage } from './CanvasGalleryStage'
import { CanvasHtmlStage } from './CanvasHtmlStage'
import { CanvasMarkdownStage } from './CanvasMarkdownStage'
import { CanvasWebStage } from './CanvasWebStage'
import {
  copyTextToClipboard,
  getDisplaySourcePathHint,
  getShortFileNameFromPath,
  hasCopyableCanvasSource,
  resolveCanvasSourceTarget,
  type ResolvedCanvasSourceTarget,
} from './canvasSourcePath'

interface CoCreationCanvasProps {
  scopeKey: string | null
  sessionId?: string | null
  agents?: Agent[]
  isCouncil?: boolean
  sidebarOpen?: boolean
  /** 外部顶栏已提供对称的收起/展开开关按钮时，并排态下画布内不再重复渲染第二个收起按钮 */
  hasExternalToggle?: boolean
}

function ArtifactKindIcon({ kind, size = 13.5 }: { kind: CanvasArtifactKind; size?: number }) {
  switch (kind) {
    case 'gallery':
      return <ImagesIcon size={size} />
    case 'html':
      return <Code2 size={size} />
    case 'web':
      return <Globe size={size} />
    default:
      return <FileText size={size} />
  }
}

function normalizeQuickUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let candidate = trimmed
  if (!/^https?:\/\//i.test(candidate)) {
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/|$)/i.test(candidate)
    candidate = `${isLocal ? 'http' : 'https'}://${candidate}`
  }
  try {
    const parsed = new URL(candidate)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

const DEFAULT_QUICK_URL = 'http://localhost:5173'
const MIN_CANVAS_WIDTH = 340
const MAX_CANVAS_WIDTH = 960
const MIN_CHAT_WIDTH = 340

interface CanvasLayoutMetrics {
  hasSiblingChat: boolean
  parentWidth: number
  sidebarOccupied: number
}

function collectFlowSiblings(parent: HTMLElement, canvasEl: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  for (const child of Array.from(parent.children)) {
    if (!(child instanceof HTMLElement) || child === canvasEl) continue
    const style = window.getComputedStyle(child)
    if (style.display === 'none') continue
    if (style.display === 'contents') {
      out.push(...collectFlowSiblings(child, canvasEl))
      continue
    }
    if (style.position === 'fixed' || style.position === 'absolute') continue
    out.push(child)
  }
  return out
}

export default function CoCreationCanvas({
  scopeKey,
  sessionId,
  agents = [],
  isCouncil = false,
  sidebarOpen = false,
  hasExternalToggle = false,
}: CoCreationCanvasProps) {
  const { t } = useI18n()
  const scope = useCanvasStore((s) =>
    scopeKey ? (s.scopes[scopeKey] ?? EMPTY_CANVAS_SCOPE) : EMPTY_CANVAS_SCOPE,
  )
  const closeCanvas = useCanvasStore((s) => s.closeCanvas)
  const selectArtifact = useCanvasStore((s) => s.selectArtifact)
  const closeArtifactTab = useCanvasStore((s) => s.closeArtifactTab)
  const reopenArtifactTab = useCanvasStore((s) => s.reopenArtifactTab)
  const selectVersion = useCanvasStore((s) => s.selectVersion)
  const setGalleryActiveIndex = useCanvasStore((s) => s.setGalleryActiveIndex)
  const setVersionPreviewUrl = useCanvasStore((s) => s.setVersionPreviewUrl)
  const upsertArtifact = useCanvasStore((s) => s.upsertArtifact)
  const updateWebArtifactUrl = useCanvasStore((s) => s.updateWebArtifactUrl)
  const removeArtifact = useCanvasStore((s) => s.removeArtifact)
  const requestComposerQuote = useCanvasStore((s) => s.requestComposerQuote)

  const [switcherOpen, setSwitcherOpen] = useState(false)
  const [quickUrlOpen, setQuickUrlOpen] = useState(false)
  const [quickUrlDraft, setQuickUrlDraft] = useState(DEFAULT_QUICK_URL)
  const [tabContextMenu, setTabContextMenu] = useState<{
    artifactId: string
    left: number
    top: number
  } | null>(null)
  const [copiedArtifactId, setCopiedArtifactId] = useState<string | null>(null)
  const [copiedAllCount, setCopiedAllCount] = useState<number | null>(null)
  const [copyToast, setCopyToast] = useState<string | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )
  const [layoutMetrics, setLayoutMetrics] = useState<CanvasLayoutMetrics>(() => ({
    hasSiblingChat: false,
    parentWidth: typeof window !== 'undefined' ? window.innerWidth : 1280,
    sidebarOccupied: 0,
  }))

  const canvasRef = useRef<HTMLElement | null>(null)
  const switcherRef = useRef<HTMLDivElement | null>(null)
  const quickUrlRef = useRef<HTMLDivElement | null>(null)
  const tabMenuRef = useRef<HTMLDivElement | null>(null)
  const tabsScrollRef = useRef<HTMLDivElement | null>(null)
  const tabNodeMapRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const activeTabVisibleRef = useRef(true)
  const lastTabsWidthRef = useRef(0)
  const copyToastTimerRef = useRef<number | null>(null)
  const copiedRowTimerRef = useRef<number | null>(null)
  const copiedAllTimerRef = useRef<number | null>(null)

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const isOpen = Boolean(scopeKey && scope.open)
  const [stageMounted, setStageMounted] = useState(isOpen)
  const prevScopeKeyRef = useRef(scopeKey)
  const closeTimerRef = useRef<number | null>(null)
  const scopeChangedWhileClosed = prevScopeKeyRef.current !== scopeKey && !isOpen
  const shouldRenderContent = isOpen || (stageMounted && !scopeChangedWhileClosed)

  // 同会话收起时保留内容 260ms 走完滑出动画后再卸载舞台；跨会话切到已关闭会话时立刻卸载，避免旧画面残留
  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== scopeKey
    prevScopeKeyRef.current = scopeKey
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    if (isOpen) {
      setStageMounted(true)
      return undefined
    }
    if (scopeChanged) {
      setStageMounted(false)
      return undefined
    }
    if (stageMounted) {
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null
        setStageMounted(false)
      }, 260)
    }
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
    }
  }, [isOpen, scopeKey, stageMounted])

  // 切换会话时收起弹层并重置未提交网址草稿，杜绝跨会话残留
  useEffect(() => {
    setQuickUrlOpen(false)
    setSwitcherOpen(false)
    setTabContextMenu(null)
    setQuickUrlDraft(DEFAULT_QUICK_URL)
    setCopyToast(null)
  }, [scopeKey])

  useEffect(() => {
    return () => {
      if (copyToastTimerRef.current !== null) window.clearTimeout(copyToastTimerRef.current)
      if (copiedRowTimerRef.current !== null) window.clearTimeout(copiedRowTimerRef.current)
      if (copiedAllTimerRef.current !== null) window.clearTimeout(copiedAllTimerRef.current)
    }
  }, [])

  // 用真实 DOM 测量父容器与左侧栏实际占用宽度（折叠期亦保持测量，保证展开首帧即命中正确宽度与模式）
  useEffect(() => {
    if (!scopeKey) return undefined
    const canvasEl = canvasRef.current
    const parent = canvasEl?.parentElement
    if (!canvasEl || !parent) return undefined

    const measure = () => {
      const parentStyle = window.getComputedStyle(parent)
      const isRowFlex =
        (parentStyle.display === 'flex' || parentStyle.display === 'inline-flex') &&
        parentStyle.flexDirection.startsWith('row')
      const parentWidth = parent.getBoundingClientRect().width || viewportWidth

      if (!isRowFlex) {
        setLayoutMetrics((prev) =>
          !prev.hasSiblingChat &&
          Math.abs(prev.parentWidth - parentWidth) < 1 &&
          prev.sidebarOccupied === 0
            ? prev
            : { hasSiblingChat: false, parentWidth, sidebarOccupied: 0 },
        )
        return
      }

      const siblings = collectFlowSiblings(parent, canvasEl)
      const chatPane =
        siblings.find((el) => el.classList.contains('main-area')) ||
        siblings.find((el) => parseFloat(window.getComputedStyle(el).flexGrow) > 0) ||
        null

      if (!chatPane) {
        setLayoutMetrics((prev) =>
          !prev.hasSiblingChat &&
          Math.abs(prev.parentWidth - parentWidth) < 1 &&
          prev.sidebarOccupied === 0
            ? prev
            : { hasSiblingChat: false, parentWidth, sidebarOccupied: 0 },
        )
        return
      }

      let sidebarOccupied = 0
      for (const el of siblings) {
        if (el === chatPane) continue
        const wrapper = el.closest('.sidebar-wrapper')
        if (wrapper && !wrapper.classList.contains('sidebar-open')) continue
        if (!sidebarOpen && (el.classList.contains('sidebar') || el.classList.contains('roundtable-panel'))) {
          continue
        }
        const style = window.getComputedStyle(el)
        const rect = el.getBoundingClientRect()
        const ml = parseFloat(style.marginLeft) || 0
        const mr = parseFloat(style.marginRight) || 0
        sidebarOccupied += Math.max(0, rect.width + ml + mr)
      }

      const next: CanvasLayoutMetrics = {
        hasSiblingChat: true,
        parentWidth,
        sidebarOccupied: Math.round(sidebarOccupied),
      }
      setLayoutMetrics((prev) =>
        prev.hasSiblingChat === next.hasSiblingChat &&
        Math.abs(prev.parentWidth - next.parentWidth) < 1 &&
        Math.abs(prev.sidebarOccupied - next.sidebarOccupied) < 1
          ? prev
          : next,
      )
    }

    measure()

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure)
      ro.observe(parent)
      const siblings = collectFlowSiblings(parent, canvasEl)
      for (const el of siblings) {
        ro.observe(el)
      }
    }
    const timer = window.setTimeout(measure, 280)
    return () => {
      ro?.disconnect()
      window.clearTimeout(timer)
    }
  }, [scopeKey, scope.open, sidebarOpen, viewportWidth])

  const isMobileOverlay = viewportWidth <= 768
  const availableForChatAndCanvas = layoutMetrics.hasSiblingChat
    ? Math.max(0, layoutMetrics.parentWidth - layoutMetrics.sidebarOccupied)
    : Math.max(MIN_CANVAS_WIDTH, layoutMetrics.parentWidth || viewportWidth)

  // 真实剩余空间不足以同时保住聊天区可用底线与画布最小宽时，切换右贴边覆盖层（不强收左栏）
  const isDesktopOverlay =
    !isMobileOverlay &&
    layoutMetrics.hasSiblingChat &&
    availableForChatAndCanvas > 0 &&
    availableForChatAndCanvas < MIN_CHAT_WIDTH + MIN_CANVAS_WIDTH

  const dockedMaxWidth = layoutMetrics.hasSiblingChat
    ? Math.max(MIN_CANVAS_WIDTH, Math.min(MAX_CANVAS_WIDTH, availableForChatAndCanvas - MIN_CHAT_WIDTH))
    : Math.max(MIN_CANVAS_WIDTH, Math.min(MAX_CANVAS_WIDTH, availableForChatAndCanvas))

  const overlayMaxWidth = Math.max(
    MIN_CANVAS_WIDTH,
    Math.min(
      560,
      availableForChatAndCanvas >= MIN_CANVAS_WIDTH + 24
        ? availableForChatAndCanvas - 24
        : Math.max(MIN_CANVAS_WIDTH, layoutMetrics.parentWidth - 24),
    ),
  )

  const dynamicMaxWidth = isDesktopOverlay ? overlayMaxWidth : dockedMaxWidth
  const { width, resizing, handleProps } = useResizableWidth({
    storageKey: 'lr:canvas-panel-width',
    defaultWidth: 480,
    min: MIN_CANVAS_WIDTH,
    max: dynamicMaxWidth,
    side: 'left',
  })
  const effectiveWidth = Math.max(MIN_CANVAS_WIDTH, Math.min(dynamicMaxWidth, width))

  useEffect(() => {
    if (!switcherOpen && !quickUrlOpen && !tabContextMenu) return undefined
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (switcherOpen && !switcherRef.current?.contains(target)) {
        setSwitcherOpen(false)
      }
      if (quickUrlOpen && !quickUrlRef.current?.contains(target)) {
        setQuickUrlOpen(false)
      }
      if (tabContextMenu && !tabMenuRef.current?.contains(target)) {
        setTabContextMenu(null)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSwitcherOpen(false)
        setQuickUrlOpen(false)
        setTabContextMenu(null)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [switcherOpen, quickUrlOpen, tabContextMenu])

  const closedSet = useMemo(() => new Set(scope.closedArtifactIds), [scope.closedArtifactIds])

  const openArtifacts = useMemo(
    () => scope.artifacts.filter((a) => !closedSet.has(a.id)),
    [closedSet, scope.artifacts],
  )

  const closedArtifacts = useMemo(
    () => scope.artifacts.filter((a) => closedSet.has(a.id)),
    [closedSet, scope.artifacts],
  )

  const activeArtifact: CanvasArtifact | null = useMemo(() => {
    if (!openArtifacts.length) return null
    return (
      openArtifacts.find((a) => a.id === scope.activeArtifactId) ||
      openArtifacts[openArtifacts.length - 1]
    )
  }, [openArtifacts, scope.activeArtifactId])

  const activeVersion = useMemo(() => {
    if (!activeArtifact || !activeArtifact.versions.length) return null
    const idx = Math.max(
      0,
      Math.min(activeArtifact.versions.length - 1, activeArtifact.activeVersionIndex),
    )
    return activeArtifact.versions[idx]
  }, [activeArtifact])

  const agentById = useMemo(() => {
    const map = new Map<string, Agent>()
    for (const a of agents) map.set(a.id, a)
    return map
  }, [agents])

  const producerAgent = activeVersion?.agentId ? (agentById.get(activeVersion.agentId) ?? null) : null
  const producerName = producerAgent?.name || activeVersion?.agentName || ''

  const activeArtifactIdForCb = activeArtifact?.id || ''
  const activeVersionIdForCb = activeVersion?.versionId || ''
  const handleResolvedPreviewUrl = useCallback(
    (freshUrl: string) => {
      if (!scopeKey || !activeArtifactIdForCb || !activeVersionIdForCb) return
      setVersionPreviewUrl(scopeKey, activeArtifactIdForCb, activeVersionIdForCb, freshUrl)
    },
    [activeArtifactIdForCb, activeVersionIdForCb, scopeKey, setVersionPreviewUrl],
  )

  const isTabVisibleInContainer = useCallback((container: HTMLElement, tabEl: HTMLElement): boolean => {
    const tol = 2
    const cRect = container.getBoundingClientRect()
    const tRect = tabEl.getBoundingClientRect()
    if (cRect.width > 0 && tRect.width > 0) {
      return tRect.left >= cRect.left - tol && tRect.right <= cRect.right + tol
    }
    if (container.clientWidth > 0) {
      const tabLeft = tabEl.offsetLeft
      const tabRight = tabLeft + tabEl.offsetWidth
      return (
        tabLeft >= container.scrollLeft - tol &&
        tabRight <= container.scrollLeft + container.clientWidth + tol
      )
    }
    return true
  }, [])

  const alignActiveTabIntoView = useCallback((artifactId: string) => {
    const container = tabsScrollRef.current
    const tabEl = tabNodeMapRef.current.get(artifactId)
    if (!container || !tabEl) return
    const pad = 6
    const cRect = container.getBoundingClientRect()
    const tRect = tabEl.getBoundingClientRect()
    if (cRect.width > 0 && tRect.width > 0) {
      if (tRect.left < cRect.left) {
        container.scrollLeft = Math.max(0, container.scrollLeft + (tRect.left - cRect.left) - pad)
      } else if (tRect.right > cRect.right) {
        container.scrollLeft = Math.max(0, container.scrollLeft + (tRect.right - cRect.right) + pad)
      }
    } else if (container.clientWidth > 0) {
      const tabLeft = tabEl.offsetLeft
      const tabRight = tabLeft + tabEl.offsetWidth
      if (tabLeft < container.scrollLeft) {
        container.scrollLeft = Math.max(0, tabLeft - pad)
      } else if (tabRight > container.scrollLeft + container.clientWidth) {
        container.scrollLeft = Math.max(0, tabRight - container.clientWidth + pad)
      }
    }
    lastTabsWidthRef.current = container.clientWidth
    activeTabVisibleRef.current = true
  }, [])

  // 1) 激活标签变更或画布打开时，将不可见的激活标签滚入视野
  useEffect(() => {
    if (!scope.open || !activeArtifactIdForCb) return undefined
    const run = () => alignActiveTabIntoView(activeArtifactIdForCb)
    run()
    const rafId =
      typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
        ? window.requestAnimationFrame(run)
        : null
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId)
    }
  }, [activeArtifactIdForCb, alignActiveTabIntoView, scope.open, scopeKey])

  // 2) 画布/标签栏缩窄时：仅当激活标签原先在视野内、因尺寸变化被挤出时才自动跟进，绝不抢占用户手动滚轮浏览
  useEffect(() => {
    if (!scope.open || !activeArtifactIdForCb) return undefined
    const container = tabsScrollRef.current
    if (!container || typeof ResizeObserver === 'undefined') return undefined

    lastTabsWidthRef.current = container.clientWidth
    const ro = new ResizeObserver(() => {
      const nextWidth = container.clientWidth
      const prevWidth = lastTabsWidthRef.current
      if (nextWidth <= 0) return
      lastTabsWidthRef.current = nextWidth
      if (prevWidth > 0 && Math.abs(nextWidth - prevWidth) >= 1 && activeTabVisibleRef.current) {
        alignActiveTabIntoView(activeArtifactIdForCb)
      }
    })
    ro.observe(container)
    return () => ro.disconnect()
  }, [activeArtifactIdForCb, alignActiveTabIntoView, scope.open, scopeKey])

  const handleTabsScroll = useCallback(() => {
    const container = tabsScrollRef.current
    const tabEl = activeArtifactIdForCb ? tabNodeMapRef.current.get(activeArtifactIdForCb) : null
    if (!container || !tabEl) return
    // 若宽度刚发生变化（浏览器缩窄夹紧 scrollLeft 触发的被动滚动），不要误把原本可见的激活标签标成不可见
    if (lastTabsWidthRef.current > 0 && Math.abs(container.clientWidth - lastTabsWidthRef.current) >= 1) {
      return
    }
    activeTabVisibleRef.current = isTabVisibleInContainer(container, tabEl)
  }, [activeArtifactIdForCb, isTabVisibleInContainer])

  const handleTabsWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = tabsScrollRef.current
    if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return
    if (el.scrollWidth > el.clientWidth) {
      el.scrollLeft += e.deltaY
    }
  }

  if (!scopeKey) {
    return null
  }

  const isCollapsed = !isOpen
  const isSettledClosed = isCollapsed && !shouldRenderContent
  const showInlineCollapseBtn = !hasExternalToggle || isDesktopOverlay || isMobileOverlay
  const canvasStyle = isMobileOverlay
    ? undefined
    : ({
        width: effectiveWidth,
        ['--canvas-width' as string]: `${effectiveWidth}px`,
      } as CSSProperties)

  const handleOpenQuickUrl = (e: FormEvent) => {
    e.preventDefault()
    const normalized = normalizeQuickUrl(quickUrlDraft)
    if (!normalized) return
    let hostLabel = normalized
    let isLocal = false
    try {
      const parsed = new URL(normalized)
      hostLabel = `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ''}${parsed.pathname === '/' ? '' : parsed.pathname}`
      isLocal = ['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(parsed.hostname)
    } catch {
      /* ignore */
    }
    upsertArtifact(
      scopeKey,
      {
        id: `manual-web:${hostLabel.slice(0, 48)}`,
        kind: 'web',
        title: hostLabel.slice(0, 48),
        sourceOrigin: 'manual',
        version: {
          versionId: `manual-web-${Date.now()}`,
          createdAt: Date.now(),
          url: normalized,
          isLocalhost: isLocal,
        },
      },
      { open: true, focus: true },
    )
    setQuickUrlOpen(false)
  }

  const handleQuote = (quote: CanvasComposerQuote) => {
    requestComposerQuote(scopeKey, {
      text: quote.text,
      displayLabel: quote.displayLabel,
      ref: quote.ref,
    })
  }

  const showCopyToastMessage = useCallback((message: string) => {
    setCopyToast(message)
    if (copyToastTimerRef.current !== null) {
      window.clearTimeout(copyToastTimerRef.current)
    }
    copyToastTimerRef.current = window.setTimeout(() => {
      copyToastTimerRef.current = null
      setCopyToast(null)
    }, 2200)
  }, [])

  const handleNotifyCopy = useCallback(
    (target: ResolvedCanvasSourceTarget) => {
      const msg =
        target.kind === 'url'
          ? t('canvas.common.urlCopiedToast', { path: target.value })
          : t('canvas.common.pathCopiedToast', { path: target.value })
      showCopyToastMessage(msg)
    },
    [showCopyToastMessage, t],
  )

  const getArtifactCopyContext = useCallback(
    (art: CanvasArtifact) => {
      const ver = art.versions[art.activeVersionIndex] ?? art.versions[art.versions.length - 1] ?? null
      const imgIdx = scope.galleryActiveIndexByArtifact[art.id] ?? 0
      const activeImg =
        art.kind === 'gallery' ? (ver?.images?.[imgIdx] ?? ver?.images?.[0] ?? null) : null
      return { ver, activeImg }
    },
    [scope.galleryActiveIndexByArtifact],
  )

  const handleCopyArtifactPath = useCallback(
    async (art: CanvasArtifact) => {
      const { ver, activeImg } = getArtifactCopyContext(art)
      if (!ver || !hasCopyableCanvasSource(art, ver, activeImg)) return
      const target = await resolveCanvasSourceTarget({
        artifact: art,
        version: ver,
        sessionId,
        activeImage: activeImg,
      })
      if (!target?.value) return
      const ok = await copyTextToClipboard(target.value)
      if (!ok) return
      setCopiedArtifactId(art.id)
      if (copiedRowTimerRef.current !== null) {
        window.clearTimeout(copiedRowTimerRef.current)
      }
      copiedRowTimerRef.current = window.setTimeout(() => {
        copiedRowTimerRef.current = null
        setCopiedArtifactId(null)
      }, 1500)
      handleNotifyCopy(target)
    },
    [getArtifactCopyContext, handleNotifyCopy, sessionId],
  )

  const handleRevealArtifactInFolder = useCallback(
    async (art: CanvasArtifact) => {
      const { ver, activeImg } = getArtifactCopyContext(art)
      if (!ver) return
      const target = await resolveCanvasSourceTarget({
        artifact: art,
        version: ver,
        sessionId,
        activeImage: activeImg,
      })
      if (target?.isLocalFile && target.value) {
        await revealLocalFile(target.value)
      }
    },
    [getArtifactCopyContext, sessionId],
  )

  const copyableArtifactsCount = useMemo(() => {
    let count = 0
    for (const art of scope.artifacts) {
      const { ver, activeImg } = getArtifactCopyContext(art)
      if (ver && hasCopyableCanvasSource(art, ver, activeImg)) count += 1
    }
    return count
  }, [getArtifactCopyContext, scope.artifacts])

  const handleCopyAllArtifactPaths = useCallback(async () => {
    const ordered = [...openArtifacts, ...closedArtifacts]
    const resolvedList = await Promise.all(
      ordered.map(async (art) => {
        const { ver, activeImg } = getArtifactCopyContext(art)
        if (!ver || !hasCopyableCanvasSource(art, ver, activeImg)) return null
        const target = await resolveCanvasSourceTarget({
          artifact: art,
          version: ver,
          sessionId,
          activeImage: activeImg,
        })
        if (!target?.value) return null
        return { title: art.title, value: target.value }
      }),
    )
    const valid = resolvedList.filter((item): item is { title: string; value: string } => Boolean(item))
    if (valid.length === 0) return
    const text =
      valid.length === 1
        ? valid[0].value
        : valid.map((item) => `- ${item.title}: ${item.value}`).join('\n')
    const ok = await copyTextToClipboard(text)
    if (!ok) return
    setCopiedAllCount(valid.length)
    if (copiedAllTimerRef.current !== null) {
      window.clearTimeout(copiedAllTimerRef.current)
    }
    copiedAllTimerRef.current = window.setTimeout(() => {
      copiedAllTimerRef.current = null
      setCopiedAllCount(null)
    }, 1600)
    showCopyToastMessage(t('canvas.common.copiedAllPaths', { count: valid.length }))
  }, [closedArtifacts, getArtifactCopyContext, openArtifacts, sessionId, showCopyToastMessage, t])

  const handleTabContextMenu = useCallback((e: ReactMouseEvent<HTMLDivElement>, artifactId: string) => {
    e.preventDefault()
    e.stopPropagation()
    const rect = canvasRef.current?.getBoundingClientRect()
    const menuWidth = 196
    const rawLeft = rect ? e.clientX - rect.left : 12
    const rawTop = rect ? e.clientY - rect.top : 36
    const maxLeft = rect && rect.width > menuWidth + 16 ? rect.width - menuWidth - 8 : 8
    setSwitcherOpen(false)
    setQuickUrlOpen(false)
    setTabContextMenu({
      artifactId,
      left: Math.max(8, Math.min(rawLeft, maxLeft)),
      top: Math.max(30, rawTop),
    })
  }, [])

  const contextMenuArtifact = useMemo(
    () => (tabContextMenu ? openArtifacts.find((a) => a.id === tabContextMenu.artifactId) ?? null : null),
    [openArtifacts, tabContextMenu],
  )

  return (
    <aside
      ref={canvasRef}
      className={`co-creation-canvas${resizing ? ' is-resizing' : ''}${isCouncil ? ' is-council' : ''}${isDesktopOverlay ? ' is-overlay' : ''}${isCollapsed ? ' is-collapsed' : ''}${isSettledClosed ? ' is-settled-closed' : ''}`}
      data-layout-mode={isMobileOverlay ? 'mobile-overlay' : isDesktopOverlay ? 'overlay' : 'docked'}
      aria-hidden={isCollapsed || undefined}
      style={canvasStyle}
      aria-label={t('canvas.panel.aria')}
    >
      {shouldRenderContent && (
        <>
          {!isMobileOverlay && <ResizeHandle {...handleProps} />}

      {/* 顶部横向标签栏（38px，与单聊 .main-header / 议事厅 CollabHeaderBar 齐平） */}
      <header className="canvas-header canvas-tabbar">
        <div
          ref={tabsScrollRef}
          className="canvas-tabs-scroll"
          role="tablist"
          aria-label={t('canvas.switcher.heading')}
          onScroll={handleTabsScroll}
          onWheel={handleTabsWheel}
        >
          {openArtifacts.map((art) => {
            const isSelected = art.id === activeArtifact?.id
            const { ver, activeImg } = getArtifactCopyContext(art)
            const tabAgent = ver?.agentId ? agentById.get(ver.agentId) : null
            const tabProducerName = tabAgent?.name || ver?.agentName || ''
            const tabProducerAvatarSrc = tabAgent ? getAvatarSrc(tabAgent) : null
            const tabPathHint = getDisplaySourcePathHint(art, ver, activeImg)
            const tabTitleParts = [tabProducerName ? `${art.title} · ${tabProducerName}` : art.title]
            if (tabPathHint) tabTitleParts.push(tabPathHint)

            return (
              <div
                key={art.id}
                ref={(node) => {
                  if (node) tabNodeMapRef.current.set(art.id, node)
                  else tabNodeMapRef.current.delete(art.id)
                }}
                role="tab"
                tabIndex={0}
                aria-selected={isSelected}
                className={`canvas-tab${isSelected ? ' is-active' : ''}`}
                onClick={() => selectArtifact(scopeKey, art.id)}
                onContextMenu={(e) => handleTabContextMenu(e, art.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    selectArtifact(scopeKey, art.id)
                  }
                }}
                title={tabTitleParts.join('\n')}
              >
                {isCouncil && tabProducerName ? (
                  <span className="canvas-tab-avatar" title={t('canvas.header.producerTitle', { name: tabProducerName })}>
                    <AgentAvatar
                      name={tabProducerName}
                      src={tabProducerAvatarSrc}
                      avatar={tabAgent ? getAvatarFallback(tabAgent, '') : ver?.agentAvatar}
                      fallbackAvatar={tabProducerName[0] || 'A'}
                      imageClassName="canvas-tab-avatar-img"
                      plainClassName="canvas-tab-avatar-fallback"
                    />
                  </span>
                ) : (
                  <span className="canvas-tab-icon" aria-hidden="true">
                    <ArtifactKindIcon kind={art.kind} size={13} />
                  </span>
                )}
                <span className="canvas-tab-title">{art.title}</span>
                <button
                  type="button"
                  className="canvas-tab-close"
                  onClick={(e) => {
                    e.stopPropagation()
                    closeArtifactTab(scopeKey, art.id)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.stopPropagation()
                    }
                  }}
                  title={t('canvas.switcher.closeTab')}
                  aria-label={t('canvas.switcher.closeTab')}
                >
                  <X size={11.5} />
                </button>
              </div>
            )
          })}

          {openArtifacts.length === 0 && (
            <div className="canvas-tabbar-placeholder">
              <Layers size={13.5} />
              <span>{t('canvas.panel.title')}</span>
            </div>
          )}
        </div>

        {/* 右侧精简控件组：紧凑版本切换 + 警告胶囊 + 新建网址 + 全部产出清单 + 收起画布 */}
        <div className="canvas-header-right">
          {activeArtifact && activeArtifact.versions.length > 1 && activeVersion && (
            <div
              className="canvas-version-wrap"
              title={
                activeVersion.agentName
                  ? `${t('canvas.header.versionTitle')} · v${activeVersion.versionNumber} · ${activeVersion.agentName}`
                  : `${t('canvas.header.versionTitle')} · v${activeVersion.versionNumber}`
              }
            >
              <span className="canvas-version-pill" aria-hidden="true">
                <span>v{activeVersion.versionNumber}</span>
                <ChevronDown size={11} className="canvas-version-caret" />
              </span>
              <select
                className="canvas-version-select"
                value={activeArtifact.activeVersionIndex}
                onChange={(e) => selectVersion(scopeKey, activeArtifact.id, Number(e.target.value))}
                aria-label={t('canvas.header.versionAria')}
                title={t('canvas.header.versionTitle')}
              >
                {activeArtifact.versions.map((ver, idx) => (
                  <option key={ver.versionId} value={idx}>
                    v{ver.versionNumber}
                    {ver.agentName ? ` · ${ver.agentName}` : ''}
                  </option>
                ))}
              </select>
            </div>
          )}

          {activeVersion?.snapshotWarnings && activeVersion.snapshotWarnings.length > 0 && (
            <span
              className="canvas-snapshot-warn-pill"
              role="status"
              title={`${t('canvas.header.snapshotWarningTitle')}\n${activeVersion.snapshotWarnings.join('\n')}`}
            >
              <ShieldAlert size={12.5} />
              <span className="canvas-snapshot-warn-text">{t('canvas.header.snapshotWarningLabel')}</span>
            </span>
          )}

          <div className="canvas-quick-url-wrap" ref={quickUrlRef}>
            <button
              type="button"
              className={`canvas-header-icon-btn${quickUrlOpen ? ' is-active' : ''}`}
              onClick={() => setQuickUrlOpen((v) => !v)}
              title={t('canvas.header.openUrlTitle')}
              aria-label={t('canvas.header.openUrlTitle')}
            >
              <Plus size={14} />
            </button>

            {quickUrlOpen && (
              <form className="canvas-popover canvas-quick-url-popover" onSubmit={handleOpenQuickUrl}>
                <div className="canvas-popover-head">
                  <span>{t('canvas.header.quickUrlHeading')}</span>
                </div>
                <div className="canvas-quick-url-row">
                  <input
                    type="text"
                    value={quickUrlDraft}
                    onChange={(e) => setQuickUrlDraft(e.target.value)}
                    placeholder={DEFAULT_QUICK_URL}
                    autoFocus
                  />
                  <button type="submit" className="canvas-quote-btn">
                    {t('canvas.header.quickUrlGo')}
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="canvas-switcher-wrap" ref={switcherRef}>
            <button
              type="button"
              className={`canvas-header-list-btn${switcherOpen ? ' is-open' : ''}`}
              onClick={() => setSwitcherOpen((v) => !v)}
              disabled={scope.artifacts.length === 0}
              title={t('canvas.switcher.allTitle')}
              aria-label={t('canvas.switcher.allTitle')}
            >
              <Layers size={11.5} className="canvas-switcher-layers-ic" aria-hidden="true" />
              <span className="canvas-switcher-title">
                {scope.artifacts.length}
              </span>
              <ChevronDown size={12} className="canvas-switcher-caret" />
            </button>

            {switcherOpen && scope.artifacts.length > 0 && (
              <div className="canvas-popover canvas-switcher-popover" role="listbox">
                <div className="canvas-popover-head">
                  <span>{t('canvas.switcher.heading')}</span>
                  <div className="canvas-switcher-head-actions">
                    {copyableArtifactsCount >= 2 && (
                      <button
                        type="button"
                        className={`canvas-switcher-copy-all-btn${copiedAllCount !== null ? ' is-copied' : ''}`}
                        onClick={() => { void handleCopyAllArtifactPaths() }}
                        title={t('canvas.common.copyAllPaths')}
                      >
                        {copiedAllCount !== null ? <Check size={11} /> : <Copy size={11} />}
                        <span>
                          {copiedAllCount !== null
                            ? t('canvas.common.copiedAllPaths', { count: copiedAllCount })
                            : t('canvas.common.copyAllPaths')}
                        </span>
                      </button>
                    )}
                    <span>{scope.artifacts.length}</span>
                  </div>
                </div>
                <div className="canvas-switcher-list">
                  {[...openArtifacts].reverse().map((art) => {
                    const { ver: activeVer, activeImg } = getArtifactCopyContext(art)
                    const latest = activeVer ?? art.versions[art.versions.length - 1]
                    const isSelected = art.id === activeArtifact?.id
                    const rowCanCopy = hasCopyableCanvasSource(art, latest, activeImg)
                    const rowPathHint = getDisplaySourcePathHint(art, latest, activeImg)
                    const rowShortPath = getShortFileNameFromPath(rowPathHint)
                    const isRowCopied = copiedArtifactId === art.id
                    return (
                      <div
                        key={art.id}
                        role="option"
                        aria-selected={isSelected}
                        className={`canvas-switcher-row${isSelected ? ' is-selected' : ''}`}
                        onClick={() => {
                          selectArtifact(scopeKey, art.id)
                          setSwitcherOpen(false)
                        }}
                      >
                        <span className={`canvas-switcher-row-icon is-${art.kind}`}>
                          <ArtifactKindIcon kind={art.kind} size={13.5} />
                        </span>
                        <div className="canvas-switcher-row-body">
                          <div className="canvas-switcher-row-title">{art.title}</div>
                          <div className="canvas-switcher-row-meta">
                            <span>{art.kind === 'gallery' ? `${latest?.images?.length ?? 0}p` : art.kind.toUpperCase()}</span>
                            {art.versions.length > 1 && <span>v{art.versions.length}</span>}
                            {latest?.agentName && <span>{latest.agentName}</span>}
                            {rowShortPath && (
                              <span className="canvas-switcher-row-path" title={rowPathHint}>
                                {rowShortPath}
                              </span>
                            )}
                          </div>
                        </div>
                        {rowCanCopy && (
                          <button
                            type="button"
                            className={`canvas-switcher-row-copy${isRowCopied ? ' is-copied' : ''}`}
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleCopyArtifactPath(art)
                            }}
                            title={
                              isRowCopied
                                ? t('canvas.common.copiedPath')
                                : art.kind === 'web'
                                  ? t('canvas.web.copyUrl')
                                  : t('canvas.common.copyPathTitle', { path: rowPathHint || art.title })
                            }
                            aria-label={art.kind === 'web' ? t('canvas.web.copyUrl') : t('canvas.common.copyPath')}
                          >
                            {isRowCopied ? <Check size={12.5} /> : <Copy size={12.5} />}
                          </button>
                        )}
                        {art.sourceOrigin === 'manual' && (
                          <button
                            type="button"
                            className="canvas-switcher-row-del"
                            onClick={(e) => {
                              e.stopPropagation()
                              removeArtifact(scopeKey, art.id)
                            }}
                            title={t('canvas.common.remove')}
                            aria-label={t('canvas.common.remove')}
                          >
                            <Trash2 size={12.5} />
                          </button>
                        )}
                      </div>
                    )
                  })}

                  {closedArtifacts.length > 0 && (
                    <>
                      <div className="canvas-switcher-section-label">
                        {t('canvas.switcher.closedSection')}
                      </div>
                      {[...closedArtifacts].reverse().map((art) => {
                        const { ver: activeVer, activeImg } = getArtifactCopyContext(art)
                        const latest = activeVer ?? art.versions[art.versions.length - 1]
                        const rowCanCopy = hasCopyableCanvasSource(art, latest, activeImg)
                        const rowPathHint = getDisplaySourcePathHint(art, latest, activeImg)
                        const rowShortPath = getShortFileNameFromPath(rowPathHint)
                        const isRowCopied = copiedArtifactId === art.id
                        return (
                          <div
                            key={art.id}
                            role="option"
                            aria-selected={false}
                            className="canvas-switcher-row is-closed"
                            onClick={() => {
                              reopenArtifactTab(scopeKey, art.id)
                              setSwitcherOpen(false)
                            }}
                          >
                            <span className={`canvas-switcher-row-icon is-${art.kind}`}>
                              <ArtifactKindIcon kind={art.kind} size={13.5} />
                            </span>
                            <div className="canvas-switcher-row-body">
                              <div className="canvas-switcher-row-title">{art.title}</div>
                              <div className="canvas-switcher-row-meta">
                                <span>{art.kind === 'gallery' ? `${latest?.images?.length ?? 0}p` : art.kind.toUpperCase()}</span>
                                {art.versions.length > 1 && <span>v{art.versions.length}</span>}
                                {latest?.agentName && <span>{latest.agentName}</span>}
                                {rowShortPath && (
                                  <span className="canvas-switcher-row-path" title={rowPathHint}>
                                    {rowShortPath}
                                  </span>
                                )}
                              </div>
                            </div>
                            {rowCanCopy && (
                              <button
                                type="button"
                                className={`canvas-switcher-row-copy${isRowCopied ? ' is-copied' : ''}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void handleCopyArtifactPath(art)
                                }}
                                title={
                                  isRowCopied
                                    ? t('canvas.common.copiedPath')
                                    : art.kind === 'web'
                                      ? t('canvas.web.copyUrl')
                                      : t('canvas.common.copyPathTitle', { path: rowPathHint || art.title })
                                }
                                aria-label={art.kind === 'web' ? t('canvas.web.copyUrl') : t('canvas.common.copyPath')}
                              >
                                {isRowCopied ? <Check size={12.5} /> : <Copy size={12.5} />}
                              </button>
                            )}
                            <RotateCcw size={12} className="canvas-switcher-reopen-ic" />
                          </div>
                        )
                      })}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          {showInlineCollapseBtn && (
            <button
              type="button"
              className="canvas-header-icon-btn canvas-collapse-btn"
              onClick={() => closeCanvas(scopeKey)}
              title={t('canvas.header.collapse')}
              aria-label={t('canvas.header.collapse')}
            >
              <PanelRightClose size={15} />
            </button>
          )}
        </div>
      </header>

      {/* 主舞台区 */}
      <div className="canvas-body">
        {!activeArtifact || !activeVersion ? (
          <div className="canvas-empty-panel">
            <div className="canvas-empty-mark" aria-hidden="true">
              <Layers size={28} strokeWidth={1.6} />
            </div>
            <h3 className="canvas-empty-title">{t('canvas.empty.title')}</h3>
            <p className="canvas-empty-desc">{t('canvas.empty.desc')}</p>
            <form className="canvas-empty-url-form" onSubmit={handleOpenQuickUrl}>
              <Globe size={14} />
              <input
                type="text"
                value={quickUrlDraft}
                onChange={(e) => setQuickUrlDraft(e.target.value)}
                placeholder="http://localhost:5173"
                aria-label={t('canvas.web.urlAria')}
              />
              <button type="submit">{t('canvas.header.quickUrlGo')}</button>
            </form>
          </div>
        ) : activeArtifact.kind === 'gallery' ? (
          <CanvasGalleryStage
            artifact={activeArtifact}
            version={activeVersion}
            sessionId={sessionId}
            activeIndex={scope.galleryActiveIndexByArtifact[activeArtifact.id] ?? 0}
            producerName={producerName}
            onSelectIndex={(idx) => setGalleryActiveIndex(scopeKey, activeArtifact.id, idx)}
            onNotifyCopy={handleNotifyCopy}
            onQuote={handleQuote}
          />
        ) : activeArtifact.kind === 'html' ? (
          <CanvasHtmlStage
            artifact={activeArtifact}
            version={activeVersion}
            sessionId={sessionId}
            producerName={producerName}
            onResolvedPreviewUrl={handleResolvedPreviewUrl}
            onNotifyCopy={handleNotifyCopy}
            onQuote={handleQuote}
          />
        ) : activeArtifact.kind === 'web' ? (
          <CanvasWebStage
            artifact={activeArtifact}
            version={activeVersion}
            producerName={producerName}
            onNavigateUrl={(nextUrl) => updateWebArtifactUrl(scopeKey, activeArtifact.id, nextUrl)}
            onNotifyCopy={handleNotifyCopy}
            onQuote={handleQuote}
          />
        ) : (
          <CanvasMarkdownStage
            artifact={activeArtifact}
            version={activeVersion}
            sessionId={sessionId}
            producerName={producerName}
            onNotifyCopy={handleNotifyCopy}
            onQuote={handleQuote}
          />
        )}
      </div>

      {/* 标签页右键菜单：随时复制任意页（含未激活标签）的源文件路径或定位文件夹 */}
      {tabContextMenu && contextMenuArtifact && (() => {
        const { ver: menuVer, activeImg: menuImg } = getArtifactCopyContext(contextMenuArtifact)
        const menuCanCopy = hasCopyableCanvasSource(contextMenuArtifact, menuVer, menuImg)
        const menuIsLocalCandidate =
          contextMenuArtifact.kind !== 'web' &&
          Boolean(
            menuVer?.filePath ||
              menuVer?.snapshotId ||
              menuImg?.localPath ||
              menuImg?.assetPath ||
              menuImg?.snapshotBlob,
          )
        return (
          <div
            ref={tabMenuRef}
            role="menu"
            className="canvas-popover canvas-more-popover canvas-tab-context-menu"
            style={{ left: tabContextMenu.left, top: tabContextMenu.top }}
          >
            <button
              type="button"
              role="menuitem"
              className="canvas-more-item"
              disabled={!menuCanCopy}
              title={!menuCanCopy ? t('canvas.common.noSourcePath') : undefined}
              onClick={() => {
                void handleCopyArtifactPath(contextMenuArtifact)
                setTabContextMenu(null)
              }}
            >
              <Copy size={13} />
              <span>
                {contextMenuArtifact.kind === 'web'
                  ? t('canvas.web.copyUrl')
                  : t('canvas.common.copyPath')}
              </span>
            </button>
            {menuIsLocalCandidate && (
              <button
                type="button"
                role="menuitem"
                className="canvas-more-item"
                onClick={() => {
                  void handleRevealArtifactInFolder(contextMenuArtifact)
                  setTabContextMenu(null)
                }}
              >
                <FolderOpen size={13} />
                <span>{t('canvas.common.revealInFolder')}</span>
              </button>
            )}
            <div className="canvas-more-divider" />
            <button
              type="button"
              role="menuitem"
              className="canvas-more-item"
              onClick={() => {
                closeArtifactTab(scopeKey, contextMenuArtifact.id)
                setTabContextMenu(null)
              }}
            >
              <X size={13} />
              <span>{t('canvas.switcher.closeTab')}</span>
            </button>
          </div>
        )
      })()}

      {/* 画布底部轻提示条：复制路径后清晰回显完整本机路径 */}
      {copyToast && (
        <div className="canvas-copy-toast" role="status" aria-live="polite" title={copyToast}>
          <Check size={13} className="canvas-copy-toast-ic" />
          <span className="canvas-copy-toast-text">{copyToast}</span>
        </div>
      )}
        </>
      )}
    </aside>
  )
}
