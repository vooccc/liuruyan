import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Code2,
  Columns,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FolderOpen,
  Loader2,
  MessageSquareQuote,
  Monitor,
  MoreHorizontal,
  RefreshCcw,
  Smartphone,
  Square,
  Tablet,
} from 'lucide-react'
import {
  createEphemeralPreview,
  createSessionCanvasToken,
  fetchSessionCanvasText,
  probeCanvasPreviewUrl,
  resolveCanvasPreviewUrl,
  resolveSessionCanvasFile,
} from '../../api/canvas'
import { useI18n } from '../../i18n'
import { openExternal, openLocalFile, revealLocalFile } from '../../lib/externalLinks'
import {
  buildStructuredCanvasQuote,
  type CanvasArtifact,
  type CanvasArtifactVersion,
  type CanvasComposerQuote,
  type CanvasViewport,
} from '../../stores/canvasStore'
import { highlightCodeHtml } from '../chatMarkdown'
import {
  copyTextToClipboard,
  getDisplaySourcePathHint,
  getShortFileNameFromPath,
  hasCopyableCanvasSource,
  resolveCanvasSourceTarget,
  type ResolvedCanvasSourceTarget,
} from './canvasSourcePath'

type HtmlViewMode = 'preview' | 'code' | 'split'

interface CanvasHtmlStageProps {
  artifact: CanvasArtifact
  version: CanvasArtifactVersion
  sessionId?: string | null
  producerName?: string
  onResolvedPreviewUrl?: (previewUrl: string) => void
  onNotifyCopy?: (target: ResolvedCanvasSourceTarget) => void
  onQuote: (quote: CanvasComposerQuote) => void
}

const VIEWPORT_WIDTH_MAP: Record<CanvasViewport, string> = {
  desktop: '100%',
  tablet: '768px',
  mobile: '390px',
  card: '375px',
}

function stripArtifactPrefix(id: string): string {
  return id.startsWith('cvs:') ? id.slice(4) : id
}

export function CanvasHtmlStage({
  artifact,
  version,
  sessionId,
  producerName,
  onResolvedPreviewUrl,
  onNotifyCopy,
  onQuote,
}: CanvasHtmlStageProps) {
  const { t } = useI18n()
  const [viewMode, setViewMode] = useState<HtmlViewMode>('preview')
  const [viewport, setViewport] = useState<CanvasViewport>(version.viewport || 'desktop')
  // 不在未校验前直接把可能是重启前残留的临时 URL 塞进 iframe，避免闪现 404 JSON
  const [resolvedUrl, setResolvedUrl] = useState<string>('')
  const [fallbackSrcDoc, setFallbackSrcDoc] = useState<string>('')
  const [loadingUrl, setLoadingUrl] = useState<boolean>(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshTick, setRefreshTick] = useState(0)
  const [loadedSource, setLoadedSource] = useState<string>('')
  const [copied, setCopied] = useState(false)
  const [pathCopied, setPathCopied] = useState(false)
  const [resolvedSource, setResolvedSource] = useState<ResolvedCanvasSourceTarget | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const reqSeqRef = useRef(0)
  const pathCopiedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!moreOpen) return undefined
    const onDown = (e: MouseEvent) => {
      if (!moreRef.current?.contains(e.target as Node)) setMoreOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [moreOpen])
  const onResolvedPreviewUrlRef = useRef(onResolvedPreviewUrl)
  onResolvedPreviewUrlRef.current = onResolvedPreviewUrl
  const latestVersionRef = useRef({
    title: artifact.title,
    sessionId,
    format: version.format,
    content: version.content,
    filePath: version.filePath,
    snapshotId: version.snapshotId,
    snapshotEntry: version.snapshotEntry,
    previewUrl: version.previewUrl,
  })
  latestVersionRef.current = {
    title: artifact.title,
    sessionId,
    format: version.format,
    content: version.content,
    filePath: version.filePath,
    snapshotId: version.snapshotId,
    snapshotEntry: version.snapshotEntry,
    previewUrl: version.previewUrl,
  }

  // 仅当作品身份、版本、源码或快照本身变化时才重新准备预览，
  // 打开画布菜单、添加引用、回写 freshUrl 等外层 UI 重渲染绝不触发 iframe 卸载重载。
  const semanticLoadKey = useMemo(
    () =>
      [
        artifact.id,
        version.versionId,
        version.format || 'html',
        version.snapshotId || '',
        version.snapshotEntry || '',
        version.filePath || '',
        version.content || '',
        sessionId || '',
      ].join('\u0000'),
    [
      artifact.id,
      sessionId,
      version.content,
      version.filePath,
      version.format,
      version.snapshotEntry,
      version.snapshotId,
      version.versionId,
    ],
  )

  useEffect(() => {
    if (version.viewport) {
      setViewport(version.viewport)
    }
  }, [version.versionId, version.viewport])

  // 预解析当前页面的真实本机磁盘路径（点击复制时 0ms 同步落剪贴板，同时用于悬停提示与源码路径条）
  useEffect(() => {
    setPathCopied(false)
    if (!hasCopyableCanvasSource(artifact, version)) {
      setResolvedSource(null)
      return undefined
    }
    let cancelled = false
    void resolveCanvasSourceTarget({ artifact, version, sessionId }).then((target) => {
      if (!cancelled) setResolvedSource(target)
    })
    return () => {
      cancelled = true
    }
  }, [
    artifact,
    artifact.id,
    artifact.versions.length,
    sessionId,
    version,
    version.filePath,
    version.snapshotEntry,
    version.snapshotId,
    version.sourceBinding,
    version.sourceRelPath,
    version.sourceRoot,
    version.versionId,
  ])

  useEffect(() => {
    return () => {
      if (pathCopiedTimerRef.current !== null) {
        window.clearTimeout(pathCopiedTimerRef.current)
      }
    }
  }, [])

  // 为 HTML/SVG 准备独立沙盒预览 URL：
  // 1) 若存在已有 previewUrl，先轻量 HEAD 探活；后端重启或缓存过期时自动无感重新签发，无需手动点刷新；
  // 2) 重新签发优先走不可变快照（snapshotId），其次内联源码（ephemeral），最后实时工作文件。
  const preparePreviewUrl = useCallback(async (forceRefresh = false) => {
    const seq = ++reqSeqRef.current
    const snap = latestVersionRef.current
    setLoadError(null)
    setFallbackSrcDoc('')
    setResolvedUrl('')
    setLoadingUrl(true)

    const isStale = () => seq !== reqSeqRef.current

    try {
      const existingUrl = snap.previewUrl ? resolveCanvasPreviewUrl(snap.previewUrl) : ''
      if (!forceRefresh && existingUrl) {
        const alive = await probeCanvasPreviewUrl(existingUrl)
        if (isStale()) return
        if (alive) {
          setResolvedUrl(existingUrl)
          return
        }
      }

      // 1) 不可变版本快照（即使原工作文件被 v2/v3 覆盖、或后端重启，依然精确恢复该历史版本）
      if (snap.snapshotId && snap.sessionId) {
        try {
          const res = await createSessionCanvasToken(snap.sessionId, {
            snapshotId: snap.snapshotId,
            snapshotEntry: snap.snapshotEntry,
          })
          if (isStale()) return
          if (res.entry_url) {
            const fresh = resolveCanvasPreviewUrl(res.entry_url)
            setResolvedUrl(fresh)
            onResolvedPreviewUrlRef.current?.(fresh)
            return
          }
        } catch {
          // 若旧快照目录被手动清理，继续回落到保存的源码或原文件
        }
      }

      // 2) 已保存源码 → 重新签发临时沙盒预览（覆盖后端重启后历史内联 HTML 自动恢复）
      if (snap.content && snap.content.trim()) {
        try {
          const res = await createEphemeralPreview({
            content: snap.content,
            format: snap.format === 'svg' ? 'svg' : 'html',
            title: snap.title,
            sessionId: snap.sessionId,
          })
          if (isStale()) return
          const fresh = resolveCanvasPreviewUrl(res.preview_url)
          setResolvedUrl(fresh)
          onResolvedPreviewUrlRef.current?.(fresh)
          return
        } catch (err) {
          if (isStale()) return
          // 仅在无后端兜底时降级 srcDoc
          setFallbackSrcDoc(snap.content)
          setLoadError(err instanceof Error ? err.message : null)
          return
        }
      }

      // 3) 无快照且无内联源码时，回落到工作文件能力令牌
      if (snap.filePath && snap.sessionId) {
        try {
          const res = await createSessionCanvasToken(snap.sessionId, { filePath: snap.filePath })
          if (isStale()) return
          if (res.entry_url) {
            const fresh = resolveCanvasPreviewUrl(res.entry_url)
            setResolvedUrl(fresh)
            onResolvedPreviewUrlRef.current?.(fresh)
            return
          }
        } catch (err) {
          if (isStale()) return
          setLoadError(err instanceof Error ? err.message : String(err))
        }
      }
    } finally {
      if (!isStale()) {
        setLoadingUrl(false)
      }
    }
  }, [])

  useEffect(() => {
    void preparePreviewUrl(false)
    return () => {
      reqSeqRef.current += 1
    }
  }, [preparePreviewUrl, semanticLoadKey])

  // 当产物仅携带 filePath（例如从 sandbox:/mnt/user-data/outputs/*.html 或本地链接打开）时，
  // 自动懒加载源码文本以完整支持「源码 / 分屏 / 复制 / 下载」。
  useEffect(() => {
    if (version.content || !version.filePath || !sessionId) {
      setLoadedSource('')
      return undefined
    }
    let cancelled = false
    void fetchSessionCanvasText(sessionId, version.filePath).then((txt) => {
      if (!cancelled) setLoadedSource(txt ?? '')
    })
    return () => {
      cancelled = true
    }
  }, [sessionId, version.content, version.filePath, version.versionId, refreshTick])

  const effectiveSource = version.content || loadedSource

  const highlightedCode = useMemo(() => {
    const code = effectiveSource
    if (!code) return ''
    return highlightCodeHtml(code, 'xml')
  }, [effectiveSource])

  const handleRefresh = async () => {
    await preparePreviewUrl(true)
    setRefreshTick((n) => n + 1)
  }

  const handleCopySource = async () => {
    const text = effectiveSource
    if (!text) return
    const ok = await copyTextToClipboard(text)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    }
  }

  const canCopyPath = hasCopyableCanvasSource(artifact, version)
  const displaySourcePath = resolvedSource?.value || getDisplaySourcePathHint(artifact, version)
  const shortPathLabel = getShortFileNameFromPath(displaySourcePath) || t('canvas.common.copyPathShort')
  const isSnapshotPath =
    resolvedSource?.kind === 'snapshot' || (!version.filePath && Boolean(version.snapshotId))
  const canRevealInFolder = Boolean(
    resolvedSource?.isLocalFile || version.filePath || version.snapshotId,
  )

  const handleCopyFilePath = async () => {
    if (!canCopyPath) return
    const target =
      resolvedSource ??
      (await resolveCanvasSourceTarget({
        artifact,
        version,
        sessionId,
      }))
    if (!target?.value) return
    const ok = await copyTextToClipboard(target.value)
    if (!ok) return
    setPathCopied(true)
    if (pathCopiedTimerRef.current !== null) {
      window.clearTimeout(pathCopiedTimerRef.current)
    }
    pathCopiedTimerRef.current = window.setTimeout(() => {
      pathCopiedTimerRef.current = null
      setPathCopied(false)
    }, 1500)
    onNotifyCopy?.(target)
  }

  const handleRevealInFolder = async () => {
    if (!canRevealInFolder) return
    const target =
      resolvedSource?.isLocalFile
        ? resolvedSource
        : await resolveCanvasSourceTarget({
            artifact,
            version,
            sessionId,
          })
    if (target?.isLocalFile && target.value) {
      await revealLocalFile(target.value)
    }
  }

  const handleDownloadSource = () => {
    const text = effectiveSource
    if (!text) return
    const ext = version.format === 'svg' ? 'svg' : 'html'
    const blob = new Blob([text], {
      type: ext === 'svg' ? 'image/svg+xml;charset=utf-8' : 'text/html;charset=utf-8',
    })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${artifact.title.replace(/[^\w\u4e00-\u9fff.-]+/g, '_') || 'preview'}.${ext}`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const handleOpenLocalFile = async () => {
    const fp = version.filePath
    if (!fp) return
    const isVirtual = /^\/mnt\/user-data\/(?:outputs|workspace)\//i.test(fp)
    if (!isVirtual) {
      const opened = await openLocalFile(fp)
      if (opened) return
    }
    if (sessionId) {
      const resolved = await resolveSessionCanvasFile(sessionId, fp)
      if (resolved?.local_path) {
        const opened = await openLocalFile(resolved.local_path)
        if (opened) return
      }
    }
    if (resolvedUrl) {
      await openExternal(resolvedUrl)
    }
  }

  const handleQuote = () => {
    onQuote(
      buildStructuredCanvasQuote({
        artifactId: artifact.id,
        logicalId: stripArtifactPrefix(artifact.id),
        versionId: version.versionId,
        versionNumber: version.versionNumber,
        kind: 'html',
        title: artifact.title,
        producerId: version.agentId,
        producerName: producerName || version.agentName,
        sourceMessageId: version.sourceMessageId,
        filePath: version.filePath,
        sourceRoot: version.sourceRoot,
        sourceRelPath: version.sourceRelPath,
        sourceBinding: version.sourceBinding,
        snapshotId: version.snapshotId,
        snapshotEntry: version.snapshotEntry,
        viewport,
      }),
    )
  }

  const isFramedViewport = viewport !== 'desktop'

  return (
    <div className="canvas-stage canvas-html-stage">
      <div className="canvas-subbar">
        <div className="canvas-segmented" role="tablist" aria-label={t('canvas.html.modeAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'preview'}
            className={`canvas-seg-btn${viewMode === 'preview' ? ' is-active' : ''}`}
            onClick={() => setViewMode('preview')}
          >
            <Eye size={13} />
            <span>{t('canvas.html.preview')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'code'}
            className={`canvas-seg-btn${viewMode === 'code' ? ' is-active' : ''}`}
            onClick={() => setViewMode('code')}
          >
            <Code2 size={13} />
            <span>{t('canvas.html.source')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'split'}
            className={`canvas-seg-btn${viewMode === 'split' ? ' is-active' : ''}`}
            onClick={() => setViewMode('split')}
          >
            <Columns size={13} />
            <span>{t('canvas.html.split')}</span>
          </button>
        </div>

        {canCopyPath && (
          <button
            type="button"
            className={`canvas-path-copy-pill${pathCopied ? ' is-copied' : ''}`}
            onClick={() => { void handleCopyFilePath() }}
            title={
              pathCopied
                ? t('canvas.common.copiedPath')
                : t('canvas.common.copyPathTitle', { path: displaySourcePath || artifact.title })
            }
            aria-label={t('canvas.common.copyPath')}
          >
            {pathCopied ? <Check size={12} /> : <Copy size={12} />}
            <span className="canvas-path-copy-text">
              {pathCopied ? t('canvas.common.copiedPath') : shortPathLabel}
            </span>
          </button>
        )}

        <div className="canvas-subbar-right">
          {viewMode !== 'code' && (
            <div className="canvas-viewport-group" role="group" aria-label={t('canvas.viewport.aria')}>
              <button
                type="button"
                className={`canvas-tool-btn${viewport === 'desktop' ? ' is-active' : ''}`}
                onClick={() => setViewport('desktop')}
                title={t('canvas.viewport.desktop')}
              >
                <Monitor size={13.5} />
              </button>
              <button
                type="button"
                className={`canvas-tool-btn canvas-viewport-secondary${viewport === 'tablet' ? ' is-active' : ''}`}
                onClick={() => setViewport('tablet')}
                title={t('canvas.viewport.tablet')}
              >
                <Tablet size={13.5} />
              </button>
              <button
                type="button"
                className={`canvas-tool-btn${viewport === 'mobile' ? ' is-active' : ''}`}
                onClick={() => setViewport('mobile')}
                title={t('canvas.viewport.mobile')}
              >
                <Smartphone size={13.5} />
              </button>
              <button
                type="button"
                className={`canvas-tool-btn canvas-viewport-secondary${viewport === 'card' ? ' is-active' : ''}`}
                onClick={() => setViewport('card')}
                title={t('canvas.viewport.card')}
              >
                <Square size={12.5} />
              </button>
            </div>
          )}

          <button
            type="button"
            className="canvas-tool-btn"
            onClick={() => { void handleRefresh() }}
            title={t('canvas.common.refresh')}
          >
            <RefreshCcw size={13.5} />
          </button>

          {(effectiveSource || resolvedUrl || version.filePath || canCopyPath || viewMode !== 'code') && (
            <div
              className={`canvas-more-wrap${!effectiveSource && !resolvedUrl && !version.filePath && !canCopyPath ? ' canvas-more-wrap-narrow-only' : ''}`}
              ref={moreRef}
            >
              <button
                type="button"
                className={`canvas-tool-btn${moreOpen ? ' is-active' : ''}`}
                onClick={() => setMoreOpen((v) => !v)}
                title={t('canvas.common.moreActions')}
                aria-label={t('canvas.common.moreActions')}
              >
                <MoreHorizontal size={14} />
              </button>
              {moreOpen && (
                <div className="canvas-popover canvas-more-popover" role="menu">
                  {viewMode !== 'code' && (
                    <div className="canvas-more-narrow-group canvas-more-narrow-html">
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={viewport === 'tablet'}
                        className={`canvas-more-item${viewport === 'tablet' ? ' is-active' : ''}`}
                        onClick={() => {
                          setViewport('tablet')
                          setMoreOpen(false)
                        }}
                      >
                        <Tablet size={13} />
                        <span>{t('canvas.viewport.tablet')}</span>
                      </button>
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={viewport === 'card'}
                        className={`canvas-more-item${viewport === 'card' ? ' is-active' : ''}`}
                        onClick={() => {
                          setViewport('card')
                          setMoreOpen(false)
                        }}
                      >
                        <Square size={12.5} />
                        <span>{t('canvas.viewport.card')}</span>
                      </button>
                      {(effectiveSource || resolvedUrl || version.filePath || canCopyPath) && (
                        <div className="canvas-more-divider" />
                      )}
                    </div>
                  )}
                  {canCopyPath && (
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        void handleCopyFilePath()
                        setMoreOpen(false)
                      }}
                    >
                      {pathCopied ? <Check size={13} /> : <Copy size={13} />}
                      <span>
                        {pathCopied
                          ? t('canvas.common.copiedPath')
                          : isSnapshotPath
                            ? t('canvas.common.copySnapshotPath')
                            : t('canvas.common.copyPath')}
                      </span>
                    </button>
                  )}
                  {canRevealInFolder && (
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        void handleRevealInFolder()
                        setMoreOpen(false)
                      }}
                    >
                      <FolderOpen size={13} />
                      <span>{t('canvas.common.revealInFolder')}</span>
                    </button>
                  )}
                  {(canCopyPath || canRevealInFolder) &&
                    (effectiveSource || resolvedUrl || version.filePath) && (
                      <div className="canvas-more-divider" />
                    )}
                  {effectiveSource && (
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        void handleCopySource()
                        setMoreOpen(false)
                      }}
                    >
                      {copied ? <Check size={13} /> : <Copy size={13} />}
                      <span>{copied ? t('canvas.common.copied') : t('canvas.html.copySource')}</span>
                    </button>
                  )}
                  {effectiveSource && (
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        handleDownloadSource()
                        setMoreOpen(false)
                      }}
                    >
                      <Download size={13} />
                      <span>{t('canvas.common.download')}</span>
                    </button>
                  )}
                  {resolvedUrl && (
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        void openExternal(resolvedUrl)
                        setMoreOpen(false)
                      }}
                    >
                      <ExternalLink size={13} />
                      <span>{t('canvas.common.openExternal')}</span>
                    </button>
                  )}
                  {version.filePath && (
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        void handleOpenLocalFile()
                        setMoreOpen(false)
                      }}
                    >
                      <ExternalLink size={13} />
                      <span>{t('canvas.gallery.openLocalFile')}</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="canvas-quote-btn"
            onClick={handleQuote}
            title={t('canvas.html.quoteTitle')}
          >
            <MessageSquareQuote size={13} />
            <span>{t('canvas.common.quoteToChat')}</span>
          </button>
        </div>
      </div>

      <div className={`canvas-html-body is-${viewMode}`}>
        {viewMode !== 'code' && (
          <div className={`canvas-iframe-stage${isFramedViewport ? ' is-framed' : ''}`}>
            {loadingUrl ? (
              <div className="canvas-empty-stage">
                <Loader2 size={22} className="canvas-spin" />
                <p>{t('canvas.html.preparing')}</p>
              </div>
            ) : resolvedUrl ? (
              <div
                className={`canvas-device-shell${isFramedViewport ? ' is-framed' : ''}${viewport === 'card' ? ' is-card-ratio' : ''}`}
                style={{ width: VIEWPORT_WIDTH_MAP[viewport] }}
              >
                <iframe
                  key={`${version.versionId}-${refreshTick}-${resolvedUrl}`}
                  src={resolvedUrl}
                  title={artifact.title}
                  className="canvas-sandbox-iframe"
                  sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
                  referrerPolicy="origin"
                />
              </div>
            ) : fallbackSrcDoc ? (
              <div
                className={`canvas-device-shell${isFramedViewport ? ' is-framed' : ''}${viewport === 'card' ? ' is-card-ratio' : ''}`}
                style={{ width: VIEWPORT_WIDTH_MAP[viewport] }}
              >
                <iframe
                  key={`${version.versionId}-srcdoc-${refreshTick}`}
                  srcDoc={fallbackSrcDoc}
                  title={artifact.title}
                  className="canvas-sandbox-iframe"
                  sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads"
                />
              </div>
            ) : (
              <div className="canvas-empty-stage">
                <Code2 size={24} />
                <p>{loadError || t('canvas.html.empty')}</p>
              </div>
            )}
          </div>
        )}

        {viewMode !== 'preview' && (
          <div className="canvas-source-pane">
            {displaySourcePath && (
              <div className="canvas-source-path">
                <button
                  type="button"
                  className="canvas-source-path-text"
                  onClick={() => { void handleCopyFilePath() }}
                  title={t('canvas.common.copyPathTitle', { path: displaySourcePath })}
                >
                  {displaySourcePath}
                </button>
                <div className="canvas-source-path-actions">
                  <button
                    type="button"
                    className={`canvas-source-path-btn${pathCopied ? ' is-copied' : ''}`}
                    onClick={() => { void handleCopyFilePath() }}
                    title={pathCopied ? t('canvas.common.copiedPath') : t('canvas.common.copyPath')}
                    aria-label={t('canvas.common.copyPath')}
                  >
                    {pathCopied ? <Check size={11.5} /> : <Copy size={11.5} />}
                    <span>{pathCopied ? t('canvas.common.copied') : t('canvas.common.copyPathShort')}</span>
                  </button>
                  {canRevealInFolder && (
                    <button
                      type="button"
                      className="canvas-source-path-btn"
                      onClick={() => { void handleRevealInFolder() }}
                      title={t('canvas.common.revealInFolder')}
                      aria-label={t('canvas.common.revealInFolder')}
                    >
                      <FolderOpen size={11.5} />
                    </button>
                  )}
                </div>
              </div>
            )}
            <pre className="canvas-source-pre">
              <code
                className="hljs"
                dangerouslySetInnerHTML={{ __html: highlightedCode }}
              />
            </pre>
          </div>
        )}
      </div>
    </div>
  )
}
