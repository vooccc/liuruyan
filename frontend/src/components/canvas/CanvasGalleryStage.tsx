import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
} from 'react'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Columns,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Grid2x2,
  Image as ImageIcon,
  Maximize2,
  MessageSquareQuote,
  MoreHorizontal,
  RotateCcw,
  SlidersHorizontal,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { resolveSessionCanvasFile } from '../../api/canvas'
import { useI18n } from '../../i18n'
import { openLocalFile, revealLocalFile } from '../../lib/externalLinks'
import { parseLocalFileHref } from '../../lib/localFileLinks'
import {
  buildStructuredCanvasQuote,
  type CanvasArtifact,
  type CanvasArtifactVersion,
  type CanvasComposerQuote,
  type CanvasGalleryImage,
} from '../../stores/canvasStore'
import {
  copyTextToClipboard,
  getDisplaySourcePathHint,
  hasCopyableCanvasSource,
  resolveCanvasSourceTarget,
  type ResolvedCanvasSourceTarget,
} from './canvasSourcePath'
import ImageLightbox, {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  clampLightboxZoom,
  computeWheelZoomFactor,
  zoomLightboxAroundPoint,
  type LightboxViewState,
} from '../ImageLightbox'

type GalleryViewMode = 'focus' | 'grid' | 'compare'
type CompareLayout = 'side' | 'slider'

interface CanvasGalleryStageProps {
  artifact: CanvasArtifact
  version: CanvasArtifactVersion
  sessionId?: string | null
  activeIndex: number
  producerName?: string
  onSelectIndex: (idx: number) => void
  onNotifyCopy?: (target: ResolvedCanvasSourceTarget) => void
  onQuote: (quote: CanvasComposerQuote) => void
}

interface CompareOption {
  key: string
  label: string
  src: string
  title: string
}

export function CanvasGalleryStage({
  artifact,
  version,
  sessionId,
  activeIndex,
  producerName,
  onSelectIndex,
  onNotifyCopy,
  onQuote,
}: CanvasGalleryStageProps) {
  const { t } = useI18n()
  const images: CanvasGalleryImage[] = version.images ?? []
  const safeIndex = images.length > 0 ? Math.max(0, Math.min(images.length - 1, activeIndex)) : 0
  const activeImage = images[safeIndex] ?? null
  const activeParsed = activeImage?.rawUrl ? parseLocalFileHref(activeImage.rawUrl) : null
  const activeLocalPath =
    activeImage?.localPath ||
    activeParsed?.path ||
    (activeImage?.assetPath && /^\/mnt\/user-data\/(?:outputs|workspace)\//i.test(activeImage.assetPath)
      ? activeImage.assetPath
      : undefined)

  const handleOpenActiveLocal = useCallback(async () => {
    if (!activeLocalPath) return
    const isVirtual = /^\/mnt\/user-data\/(?:outputs|workspace)\//i.test(activeLocalPath)
    if (!isVirtual) {
      const opened = await openLocalFile(activeLocalPath)
      if (opened) return
    }
    if (sessionId) {
      const resolved = await resolveSessionCanvasFile(sessionId, activeLocalPath)
      if (resolved?.local_path) {
        await openLocalFile(resolved.local_path)
      }
    }
  }, [activeLocalPath, sessionId])

  const [viewMode, setViewMode] = useState<GalleryViewMode>(() =>
    images.length >= 4 ? 'grid' : 'focus',
  )
  const [gridCols, setGridCols] = useState<2 | 3 | 4>(images.length >= 6 ? 3 : 2)
  const [compareLayout, setCompareLayout] = useState<CompareLayout>('side')
  const [sliderPercent, setSliderPercent] = useState(50)
  const [zoomView, setZoomView] = useState<LightboxViewState>({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [copied, setCopied] = useState(false)
  const [resolvedSource, setResolvedSource] = useState<ResolvedCanvasSourceTarget | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [brokenSrcs, setBrokenSrcs] = useState<Record<string, boolean>>({})

  const stageRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!moreOpen) return undefined
    const onDown = (e: globalThis.MouseEvent) => {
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
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)

  // 切图或切 artifact 时重置缩放并预解析当前图片真实本地路径
  useEffect(() => {
    setZoomView({ scale: 1, x: 0, y: 0 })
    setCopied(false)
    if (!activeImage || !hasCopyableCanvasSource(artifact, version, activeImage)) {
      setResolvedSource(null)
      return undefined
    }
    const needsBackendResolve = Boolean(
      sessionId &&
        (activeLocalPath ||
          activeImage.assetPath ||
          activeImage.sourceRoot ||
          activeImage.sourceRelPath ||
          activeImage.snapshotBlob),
    )
    if (!needsBackendResolve) {
      const val = (
        activeLocalPath ||
        activeImage.assetPath ||
        activeImage.rawUrl ||
        activeImage.src ||
        ''
      ).trim()
      setResolvedSource(
        val
          ? {
              value: val,
              kind: activeLocalPath ? 'raw' : 'url',
              isLocalFile: Boolean(activeLocalPath),
            }
          : null,
      )
      return undefined
    }
    let cancelled = false
    void resolveCanvasSourceTarget({ artifact, version, sessionId, activeImage }).then((target) => {
      if (!cancelled) setResolvedSource(target)
    })
    return () => {
      cancelled = true
    }
  }, [activeImage, activeLocalPath, artifact, artifact.id, artifact.versions.length, safeIndex, sessionId, version, version.versionId])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  // 若切换到单张图且此前处于 grid 模式，自动切回 focus
  useEffect(() => {
    if (images.length <= 1 && viewMode === 'grid') {
      setViewMode('focus')
    }
  }, [images.length, viewMode])

  // 可对比候选项：多版本时列出同位置不同版本 + 当前版本所有卡片；单版本多图时列出各卡片
  const compareOptions = useMemo<CompareOption[]>(() => {
    const list: CompareOption[] = []
    if (artifact.versions.length > 1) {
      for (const ver of artifact.versions) {
        const imgs = ver.images ?? []
        const picked = imgs[Math.min(safeIndex, Math.max(0, imgs.length - 1))]
        if (!picked) continue
        list.push({
          key: `ver:${ver.versionId}:${picked.id}`,
          label: `v${ver.versionNumber} · ${picked.title || `#${safeIndex + 1}`}`,
          src: picked.src,
          title: `${artifact.title} (v${ver.versionNumber})`,
        })
      }
    }
    images.forEach((img, idx) => {
      const k = `card:${version.versionId}:${img.id}:${idx}`
      list.push({
        key: k,
        label: `#${String(idx + 1).padStart(2, '0')} ${img.title || ''}`.trim(),
        src: img.src,
        title: img.title || `#${idx + 1}`,
      })
    })
    return list
  }, [artifact.title, artifact.versions, images, safeIndex, version.versionId])

  const canCompare = artifact.versions.length > 1 || images.length > 1
  const [compareLeftKey, setCompareLeftKey] = useState<string>('')
  const [compareRightKey, setCompareRightKey] = useState<string>('')

  useEffect(() => {
    if (compareOptions.length < 2) return
    const leftValid = compareOptions.some((o) => o.key === compareLeftKey)
    const rightValid = compareOptions.some((o) => o.key === compareRightKey)
    if (leftValid && rightValid && compareLeftKey !== compareRightKey) return

    if (artifact.versions.length > 1) {
      const verOpts = compareOptions.filter((o) => o.key.startsWith('ver:'))
      if (verOpts.length >= 2) {
        setCompareLeftKey(verOpts[verOpts.length - 2].key)
        setCompareRightKey(verOpts[verOpts.length - 1].key)
        return
      }
    }
    setCompareLeftKey(compareOptions[0].key)
    setCompareRightKey(compareOptions[Math.min(1, compareOptions.length - 1)].key)
  }, [artifact.versions.length, compareLeftKey, compareOptions, compareRightKey])

  const compareLeft = compareOptions.find((o) => o.key === compareLeftKey) ?? compareOptions[0]
  const compareRight = compareOptions.find((o) => o.key === compareRightKey) ?? compareOptions[1]

  // 滚轮缩放（聚焦态原生 non-passive 监听以拦截页面滚动）
  useEffect(() => {
    if (viewMode !== 'focus') return undefined
    const el = stageRef.current
    if (!el) return undefined
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0) return
      e.preventDefault()
      const factor = computeWheelZoomFactor(e.deltaY, e.deltaMode)
      if (factor === 1) return
      const rect = el.getBoundingClientRect()
      setZoomView((prev) => zoomLightboxAroundPoint(prev, factor, e.clientX, e.clientY, rect))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [viewMode])

  const zoomAtCenter = useCallback((factor: number) => {
    setZoomView((prev) => {
      const nextScale = clampLightboxZoom(prev.scale * factor)
      if (nextScale === prev.scale) return prev
      const ratio = nextScale / prev.scale
      return { scale: nextScale, x: prev.x * ratio, y: prev.y * ratio }
    })
  }, [])

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || zoomView.scale <= 1) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: zoomView.x,
      originY: zoomView.y,
    }
    setDragging(true)
  }

  const handlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== e.pointerId) return
    setZoomView((prev) => ({
      ...prev,
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    }))
  }

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current && dragRef.current.pointerId === e.pointerId) {
      dragRef.current = null
      setDragging(false)
    }
  }

  const handleDoubleClick = (e: MouseEvent<HTMLDivElement>) => {
    const rect = stageRef.current?.getBoundingClientRect() ?? null
    setZoomView((prev) => {
      if (prev.scale > 1.05) return { scale: 1, x: 0, y: 0 }
      return zoomLightboxAroundPoint(prev, 2 / prev.scale, e.clientX, e.clientY, rect)
    })
  }

  const canCopyActiveRef = hasCopyableCanvasSource(artifact, version, activeImage)
  const displayActiveRef =
    resolvedSource?.value || getDisplaySourcePathHint(artifact, version, activeImage)
  const canRevealActiveLocal = Boolean(resolvedSource?.isLocalFile || activeLocalPath)

  const handleCopyRef = async () => {
    if (!activeImage) return
    const target =
      resolvedSource ??
      (await resolveCanvasSourceTarget({
        artifact,
        version,
        sessionId,
        activeImage,
      }))
    const fallbackVal = activeImage.localPath || activeImage.assetPath || activeImage.rawUrl || activeImage.src
    const effectiveTarget: ResolvedCanvasSourceTarget | null = target
      ? target
      : fallbackVal
        ? { value: fallbackVal, kind: 'raw', isLocalFile: false }
        : null
    if (!effectiveTarget?.value) return
    const ok = await copyTextToClipboard(effectiveTarget.value)
    if (!ok) return
    setCopied(true)
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
    }
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      setCopied(false)
    }, 1400)
    onNotifyCopy?.(effectiveTarget)
  }

  const handleRevealActiveLocal = useCallback(async () => {
    if (!activeImage) return
    const target =
      resolvedSource?.isLocalFile
        ? resolvedSource
        : await resolveCanvasSourceTarget({
            artifact,
            version,
            sessionId,
            activeImage,
          })
    if (target?.isLocalFile && target.value) {
      await revealLocalFile(target.value)
    }
  }, [activeImage, artifact, resolvedSource, sessionId, version])

  const handleDownload = (img: CanvasGalleryImage | null) => {
    if (!img) return
    const a = document.createElement('a')
    a.href = img.src
    a.download = img.title ? `${img.title.replace(/[^\w\u4e00-\u9fff.-]+/g, '_')}.png` : `canvas-${Date.now()}.png`
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
  }

  const buildQuoteForImage = (img: CanvasGalleryImage, idx: number): CanvasComposerQuote => {
    const logicalId = artifact.id.startsWith('cvs:') ? artifact.id.slice(4) : artifact.id
    return buildStructuredCanvasQuote({
      artifactId: artifact.id,
      logicalId,
      versionId: version.versionId,
      versionNumber: version.versionNumber,
      kind: 'gallery',
      title: artifact.title,
      producerId: version.agentId,
      producerName: producerName || version.agentName,
      sourceMessageId: version.sourceMessageId,
      imageId: img.id,
      imageIndex: idx,
      imageCount: images.length,
      imageTitle: img.title,
      imageSrc: img.src,
      assetPath: img.assetPath,
      sourceRoot: img.sourceRoot,
      sourceRelPath: img.sourceRelPath,
      sourceBinding: img.sourceBinding,
      snapshotBlob: img.snapshotBlob,
    })
  }

  if (images.length === 0) {
    return (
      <div className="canvas-empty-stage">
        <ImageIcon size={28} />
        <p>{t('canvas.gallery.empty')}</p>
      </div>
    )
  }

  const zoomPercent = Math.round(zoomView.scale * 100)

  return (
    <div className="canvas-stage canvas-gallery-stage">
      {/* 二级工具条 */}
      <div className="canvas-subbar">
        <div className="canvas-segmented" role="tablist" aria-label={t('canvas.gallery.modeAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === 'focus'}
            className={`canvas-seg-btn${viewMode === 'focus' ? ' is-active' : ''}`}
            onClick={() => setViewMode('focus')}
          >
            <ImageIcon size={13} />
            <span>{t('canvas.gallery.focus')}</span>
          </button>
          {images.length > 1 && (
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'grid'}
              className={`canvas-seg-btn${viewMode === 'grid' ? ' is-active' : ''}`}
              onClick={() => setViewMode('grid')}
            >
              <Grid2x2 size={13} />
              <span>{t('canvas.gallery.grid')}</span>
            </button>
          )}
          {canCompare && (
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'compare'}
              className={`canvas-seg-btn${viewMode === 'compare' ? ' is-active' : ''}`}
              onClick={() => setViewMode('compare')}
            >
              <Columns size={13} />
              <span>{t('canvas.gallery.compare')}</span>
            </button>
          )}
        </div>

        <div className="canvas-subbar-right">
          {viewMode === 'grid' && (
            <div className="canvas-col-picker" title={t('canvas.gallery.gridColsTitle')}>
              {([2, 3, 4] as const).map((cols) => (
                <button
                  key={cols}
                  type="button"
                  className={`canvas-mini-pill${gridCols === cols ? ' is-active' : ''}`}
                  onClick={() => setGridCols(cols)}
                >
                  {cols}×
                </button>
              ))}
            </div>
          )}

          {viewMode === 'compare' && (
            <div className="canvas-col-picker">
              <button
                type="button"
                className={`canvas-mini-pill${compareLayout === 'side' ? ' is-active' : ''}`}
                onClick={() => setCompareLayout('side')}
                title={t('canvas.gallery.compareSide')}
              >
                <Columns size={12} />
              </button>
              <button
                type="button"
                className={`canvas-mini-pill${compareLayout === 'slider' ? ' is-active' : ''}`}
                onClick={() => setCompareLayout('slider')}
                title={t('canvas.gallery.compareSlider')}
              >
                <SlidersHorizontal size={12} />
              </button>
            </div>
          )}

          {viewMode === 'focus' && activeImage && (
            <>
              <div className="canvas-zoom-controls">
                <button
                  type="button"
                  className="canvas-tool-btn"
                  onClick={() => zoomAtCenter(1 / 1.25)}
                  disabled={zoomView.scale <= LIGHTBOX_MIN_ZOOM + 0.01}
                  title={t('canvas.gallery.zoomOut')}
                >
                  <ZoomOut size={13.5} />
                </button>
                <span className="canvas-zoom-readout">{zoomPercent}%</span>
                <button
                  type="button"
                  className="canvas-tool-btn"
                  onClick={() => zoomAtCenter(1.25)}
                  disabled={zoomView.scale >= LIGHTBOX_MAX_ZOOM - 0.01}
                  title={t('canvas.gallery.zoomIn')}
                >
                  <ZoomIn size={13.5} />
                </button>
                {zoomView.scale !== 1 && (
                  <button
                    type="button"
                    className="canvas-tool-btn"
                    onClick={() => setZoomView({ scale: 1, x: 0, y: 0 })}
                    title={t('canvas.gallery.zoomReset')}
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
              </div>
              <div className="canvas-more-wrap" ref={moreRef}>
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
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        setLightboxOpen(true)
                        setMoreOpen(false)
                      }}
                    >
                      <Maximize2 size={13} />
                      <span>{t('canvas.gallery.fullscreen')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        void handleCopyRef()
                        setMoreOpen(false)
                      }}
                    >
                      <Copy size={13} />
                      <span>{copied ? t('canvas.common.copied') : t('canvas.gallery.copyRef')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="canvas-more-item"
                      onClick={() => {
                        handleDownload(activeImage)
                        setMoreOpen(false)
                      }}
                    >
                      <Download size={13} />
                      <span>{t('canvas.common.download')}</span>
                    </button>
                    {activeLocalPath && (
                      <button
                        type="button"
                        role="menuitem"
                        className="canvas-more-item"
                        onClick={() => {
                          void handleOpenActiveLocal()
                          setMoreOpen(false)
                        }}
                      >
                        <ExternalLink size={13} />
                        <span>{t('canvas.gallery.openLocalFile')}</span>
                      </button>
                    )}
                    {canRevealActiveLocal && (
                      <button
                        type="button"
                        role="menuitem"
                        className="canvas-more-item"
                        onClick={() => {
                          void handleRevealActiveLocal()
                          setMoreOpen(false)
                        }}
                      >
                        <FolderOpen size={13} />
                        <span>{t('canvas.common.revealInFolder')}</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="canvas-quote-btn"
                onClick={() => onQuote(buildQuoteForImage(activeImage, safeIndex))}
                title={t('canvas.gallery.quoteCardTitle')}
              >
                <MessageSquareQuote size={13} />
                <span>{t('canvas.common.quoteToChat')}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {/* 主画布区 */}
      {viewMode === 'focus' && activeImage && (
        <>
          <div
            ref={stageRef}
            className={`canvas-gallery-focus-viewport${zoomView.scale > 1 ? ' is-pannable' : ''}${dragging ? ' is-dragging' : ''}`}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
          >
            {images.length > 1 && (
              <>
                <button
                  type="button"
                  className="canvas-gallery-nav prev"
                  onClick={(e) => {
                    e.stopPropagation()
                    onSelectIndex((safeIndex - 1 + images.length) % images.length)
                  }}
                  aria-label={t('canvas.gallery.prev')}
                >
                  <ChevronLeft size={18} />
                </button>
                <button
                  type="button"
                  className="canvas-gallery-nav next"
                  onClick={(e) => {
                    e.stopPropagation()
                    onSelectIndex((safeIndex + 1) % images.length)
                  }}
                  aria-label={t('canvas.gallery.next')}
                >
                  <ChevronRight size={18} />
                </button>
              </>
            )}

            {brokenSrcs[activeImage.src] ? (
              <div className="canvas-empty-stage">
                <ImageIcon size={28} />
                <p>{t('canvas.gallery.loadError')}</p>
                {activeLocalPath && (
                  <button
                    type="button"
                    className="canvas-quote-btn"
                    onClick={() => void handleOpenActiveLocal()}
                  >
                    <ExternalLink size={13} />
                    <span>{t('canvas.gallery.openLocalFile')}</span>
                  </button>
                )}
              </div>
            ) : (
              <img
                className="canvas-gallery-focus-img"
                src={activeImage.src}
                alt={activeImage.title || artifact.title}
                draggable={false}
                style={{
                  transform: `translate3d(${zoomView.x}px, ${zoomView.y}px, 0) scale(${zoomView.scale})`,
                }}
                onError={() =>
                  setBrokenSrcs((prev) => ({ ...prev, [activeImage.src]: true }))
                }
              />
            )}

            <div className="canvas-gallery-caption-bar">
              <span className="canvas-gallery-counter">
                {String(safeIndex + 1).padStart(2, '0')} / {String(images.length).padStart(2, '0')}
              </span>
              {activeImage.title && (
                <span className="canvas-gallery-caption-title">{activeImage.title}</span>
              )}
              {activeImage.caption && (
                <span className="canvas-gallery-caption-desc" title={activeImage.caption}>
                  {activeImage.caption}
                </span>
              )}
              {canCopyActiveRef && (
                <button
                  type="button"
                  className={`canvas-gallery-caption-copy${copied ? ' is-copied' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    void handleCopyRef()
                  }}
                  title={
                    copied
                      ? t('canvas.common.copiedPath')
                      : t('canvas.common.copyPathTitle', { path: displayActiveRef || activeImage.title || artifact.title })
                  }
                  aria-label={t('canvas.gallery.copyRef')}
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copied ? t('canvas.common.copied') : t('canvas.common.copyPathShort')}</span>
                </button>
              )}
            </div>
          </div>

          {images.length > 1 && (
            <div className="canvas-gallery-filmstrip" role="listbox" aria-label={t('canvas.gallery.filmstripAria')}>
              {images.map((img, idx) => (
                <button
                  key={`${img.id}-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === safeIndex}
                  className={`canvas-filmstrip-item${idx === safeIndex ? ' is-active' : ''}`}
                  onClick={() => onSelectIndex(idx)}
                  title={img.title || `#${idx + 1}`}
                >
                  {brokenSrcs[img.src] ? (
                    <span className="canvas-filmstrip-broken" aria-hidden="true">
                      <ImageIcon size={16} />
                    </span>
                  ) : (
                    <img
                      src={img.src}
                      alt={img.title || `#${idx + 1}`}
                      loading="lazy"
                      onError={() =>
                        setBrokenSrcs((prev) => (prev[img.src] ? prev : { ...prev, [img.src]: true }))
                      }
                    />
                  )}
                  <span className="canvas-filmstrip-num">{String(idx + 1).padStart(2, '0')}</span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {viewMode === 'grid' && (
        <div className="canvas-gallery-grid-scroll">
          <div
            className="canvas-gallery-grid"
            style={{ gridTemplateColumns: `repeat(${gridCols}, minmax(0, 1fr))` }}
          >
            {images.map((img, idx) => (
              <div
                key={`${img.id}-${idx}`}
                className={`canvas-grid-card${idx === safeIndex ? ' is-selected' : ''}`}
                onClick={() => {
                  onSelectIndex(idx)
                  setViewMode('focus')
                }}
              >
                <div className="canvas-grid-card-thumb">
                  {brokenSrcs[img.src] ? (
                    <div className="canvas-grid-card-broken" aria-hidden="true">
                      <ImageIcon size={24} />
                    </div>
                  ) : (
                    <img
                      src={img.src}
                      alt={img.title || `#${idx + 1}`}
                      loading="lazy"
                      onError={() =>
                        setBrokenSrcs((prev) => (prev[img.src] ? prev : { ...prev, [img.src]: true }))
                      }
                    />
                  )}
                  <span className="canvas-grid-card-index">
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  <div
                    className="canvas-grid-card-hover-actions"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="canvas-mini-action"
                      onClick={() => onQuote(buildQuoteForImage(img, idx))}
                      title={t('canvas.gallery.quoteCardTitle')}
                    >
                      <MessageSquareQuote size={12} />
                      <span>{t('canvas.gallery.quoteShort')}</span>
                    </button>
                    <button
                      type="button"
                      className="canvas-mini-action"
                      onClick={() => handleDownload(img)}
                      title={t('canvas.common.download')}
                    >
                      <Download size={12} />
                    </button>
                  </div>
                </div>
                <div className="canvas-grid-card-meta">
                  <span className="canvas-grid-card-title" title={img.title || `#${idx + 1}`}>
                    {img.title || `#${idx + 1}`}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {viewMode === 'compare' && compareLeft && compareRight && (
        <div className="canvas-compare-wrap">
          <div className="canvas-compare-pickers">
            <label className="canvas-compare-select-label">
              <span>A</span>
              <select
                value={compareLeft.key}
                onChange={(e) => setCompareLeftKey(e.target.value)}
              >
                {compareOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="canvas-compare-select-label">
              <span>B</span>
              <select
                value={compareRight.key}
                onChange={(e) => setCompareRightKey(e.target.value)}
              >
                {compareOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {compareLayout === 'side' ? (
            <div className="canvas-compare-side">
              <div className="canvas-compare-pane">
                <div className="canvas-compare-tag">A · {compareLeft.label}</div>
                <img src={compareLeft.src} alt={compareLeft.title} />
              </div>
              <div className="canvas-compare-pane">
                <div className="canvas-compare-tag">B · {compareRight.label}</div>
                <img src={compareRight.src} alt={compareRight.title} />
              </div>
            </div>
          ) : (
            <div className="canvas-compare-slider-stage">
              <div className="canvas-compare-slider-frame">
                <img className="canvas-compare-base-img" src={compareRight.src} alt={compareRight.title} />
                <div
                  className="canvas-compare-overlay-clip"
                  style={{ clipPath: `inset(0 ${100 - sliderPercent}% 0 0)` }}
                >
                  <img className="canvas-compare-base-img" src={compareLeft.src} alt={compareLeft.title} />
                </div>
                <div
                  className="canvas-compare-divider"
                  style={{ left: `${sliderPercent}%` }}
                  aria-hidden="true"
                />
                <span className="canvas-compare-corner left">A · {compareLeft.label}</span>
                <span className="canvas-compare-corner right">B · {compareRight.label}</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={sliderPercent}
                onChange={(e) => setSliderPercent(Number(e.target.value))}
                className="canvas-compare-range"
                aria-label={t('canvas.gallery.compareSlider')}
              />
            </div>
          )}
        </div>
      )}

      {lightboxOpen && activeImage && (
        <ImageLightbox
          src={activeImage.src}
          alt={activeImage.title || artifact.title}
          caption={activeImage.title || artifact.title}
          subCaption={activeImage.assetPath || activeImage.caption}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </div>
  )
}
