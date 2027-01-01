import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { RotateCcw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { useI18n } from '../i18n'
import {
  formatFileSize,
  getCachedUploadedFileMeta,
  probeLocalFileMeta,
  type UploadedFileMeta,
} from '../api/uploadMeta'

export const LIGHTBOX_MIN_ZOOM = 0.25
export const LIGHTBOX_MAX_ZOOM = 6
export const LIGHTBOX_WHEEL_STEP = 1.15
const LIGHTBOX_BUTTON_STEP = 1.25
const LIGHTBOX_DOUBLE_CLICK_ZOOM = 2

export interface LightboxViewState {
  scale: number
  x: number
  y: number
}

export function clampLightboxZoom(scale: number): number {
  if (!Number.isFinite(scale)) return 1
  const clamped = Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, scale))
  // 滚轮来回微调接近 100% 时吸附到精确 1.0，避免停在 99%/101%
  if (Math.abs(clamped - 1) < 0.015) return 1
  return clamped
}

export function computeWheelZoomFactor(deltaY: number, deltaMode = 0): number {
  const normalizedY = deltaMode === 1
    ? deltaY * 32
    : deltaMode === 2
      ? deltaY * 300
      : deltaY
  if (!Number.isFinite(normalizedY) || normalizedY === 0) return 1
  if (Math.abs(normalizedY) >= 50) {
    return normalizedY < 0 ? LIGHTBOX_WHEEL_STEP : 1 / LIGHTBOX_WHEEL_STEP
  }
  return Math.min(1.35, Math.max(0.74, Math.exp(-normalizedY * 0.005)))
}

export function zoomLightboxAroundPoint(
  prev: LightboxViewState,
  factor: number,
  clientX: number,
  clientY: number,
  stageRect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'> | null,
): LightboxViewState {
  const nextScale = clampLightboxZoom(prev.scale * factor)
  if (nextScale === prev.scale) return prev
  if (!stageRect || stageRect.width <= 0 || stageRect.height <= 0) {
    return { scale: nextScale, x: prev.x, y: prev.y }
  }
  const cx = stageRect.left + stageRect.width / 2
  const cy = stageRect.top + stageRect.height / 2
  const dx = clientX - cx
  const dy = clientY - cy
  const ratio = nextScale / prev.scale
  const nextX = dx - (dx - prev.x) * ratio
  const nextY = dy - (dy - prev.y) * ratio
  return {
    scale: nextScale,
    x: Math.abs(nextX) < 0.01 ? 0 : nextX,
    y: Math.abs(nextY) < 0.01 ? 0 : nextY,
  }
}

interface ImageLightboxProps {
  src: string
  alt?: string
  /** 顶部标题（一般是文件名）。可选。 */
  caption?: string
  /** 副标题（一般是大小 / 路径）。可选。 */
  subCaption?: string
  onClose: () => void
}

/**
 * 通用图片大图预览组件。微信 / Cascade 风格：
 *  - 全屏暗背景蒙层，图片 contain 居中
 *  - 鼠标滚轮以指针为中心平滑放大/缩小（25% ~ 600%），放大后支持拖拽平移
 *  - 双击图片切换 200% / 100%，支持键盘 + / - / 0 与底部缩放工具条
 *  - 点击蒙层 / Esc / 右上角 X 关闭
 *  - 通过 React portal 挂到 document.body，规避祖先 stacking context
 */
export default function ImageLightbox({ src, alt, caption, subCaption, onClose }: ImageLightboxProps) {
  const { t } = useI18n()
  const [view, setView] = useState<LightboxViewState>({ scale: 1, x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [probedMeta, setProbedMeta] = useState<UploadedFileMeta | null>(() =>
    subCaption ? null : getCachedUploadedFileMeta(src),
  )
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)

  const overlayRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const backdropPointerDownRef = useRef(false)
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
  } | null>(null)

  const resetView = useCallback(() => {
    setView({ scale: 1, x: 0, y: 0 })
  }, [])

  const zoomByFactorAtCenter = useCallback((factor: number) => {
    setView((prev) => {
      const nextScale = clampLightboxZoom(prev.scale * factor)
      if (nextScale === prev.scale) return prev
      const ratio = nextScale / prev.scale
      return { scale: nextScale, x: prev.x * ratio, y: prev.y * ratio }
    })
  }, [])

  // 切换图片时重置缩放、平移与元信息
  useEffect(() => {
    resetView()
    setNaturalSize(null)
  }, [src, resetView])

  // 当调用方未显式传 subCaption（例如已发送消息气泡里的图片）时，自动补齐文件大小与 MIME
  useEffect(() => {
    if (subCaption) {
      setProbedMeta(null)
      return
    }
    const cached = getCachedUploadedFileMeta(src)
    setProbedMeta(cached)
    if (cached) return

    let active = true
    void probeLocalFileMeta(src).then((meta) => {
      if (active && meta) setProbedMeta(meta)
    })
    return () => {
      active = false
    }
  }, [src, subCaption])

  // Esc 关闭，+ / - / 0 快捷键缩放与重置
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose()
      } else if (e.key === '+' || e.key === '=') {
        e.preventDefault()
        zoomByFactorAtCenter(LIGHTBOX_BUTTON_STEP)
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault()
        zoomByFactorAtCenter(1 / LIGHTBOX_BUTTON_STEP)
      } else if (e.key === '0') {
        e.preventDefault()
        resetView()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose, resetView, zoomByFactorAtCenter])

  // 弹窗期间锁 body 滚动，避免背景滚走
  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  // 非 passive 滚轮监听：在弹层任意位置滚轮均可围绕指针缩放，且阻止底层页面滚动
  useEffect(() => {
    const el = overlayRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const factor = computeWheelZoomFactor(e.deltaY, e.deltaMode)
      if (factor === 1) return
      const stageRect = stageRef.current?.getBoundingClientRect() ?? null
      setView((prev) => zoomLightboxAroundPoint(prev, factor, e.clientX, e.clientY, stageRect))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // 放大后拖拽平移
  useEffect(() => {
    if (!dragging) return
    const onMove = (e: globalThis.PointerEvent) => {
      const active = dragRef.current
      if (!active || e.pointerId !== active.pointerId) return
      const dx = e.clientX - active.startX
      const dy = e.clientY - active.startY
      setView((prev) => ({ ...prev, x: active.originX + dx, y: active.originY + dy }))
    }
    const onUp = (e: globalThis.PointerEvent) => {
      const active = dragRef.current
      if (!active || e.pointerId !== active.pointerId) return
      dragRef.current = null
      setDragging(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [dragging])

  const handleImgPointerDown = (e: PointerEvent<HTMLImageElement>) => {
    if (e.button !== 0) return
    e.stopPropagation()
    backdropPointerDownRef.current = false
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: view.x,
      originY: view.y,
    }
    setDragging(true)
  }

  const handleImgDoubleClick = (e: MouseEvent<HTMLImageElement>) => {
    e.stopPropagation()
    if (Math.abs(view.scale - 1) > 0.05 || view.x !== 0 || view.y !== 0) {
      resetView()
      return
    }
    const stageRect = stageRef.current?.getBoundingClientRect() ?? null
    setView((prev) => zoomLightboxAroundPoint(prev, LIGHTBOX_DOUBLE_CLICK_ZOOM, e.clientX, e.clientY, stageRect))
  }

  const handleBackdropMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    backdropPointerDownRef.current = e.target === e.currentTarget
  }

  const handleBackdropClick = (e: MouseEvent<HTMLDivElement>) => {
    const shouldClose = e.target === e.currentTarget && backdropPointerDownRef.current
    backdropPointerDownRef.current = false
    if (shouldClose) onClose()
  }

  const handleImgLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    if (img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight })
    }
  }

  const stop = (e: MouseEvent) => e.stopPropagation()
  const isModified = view.scale !== 1 || view.x !== 0 || view.y !== 0
  const zoomPercent = Math.round(view.scale * 100)

  const resolvedBaseSubCaption = subCaption
    || (probedMeta
      ? `${formatFileSize(probedMeta.size)}${probedMeta.mime ? ` · ${probedMeta.mime}` : ''}`
      : '')
  const dimsLabel = naturalSize ? `${naturalSize.width} × ${naturalSize.height}` : ''
  const effectiveSubCaption = [resolvedBaseSubCaption, dimsLabel].filter(Boolean).join(' · ')

  const node = (
    <div
      ref={overlayRef}
      className={`lr-image-lightbox lr-image-lightbox--zoomable${dragging ? ' is-dragging' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={caption || alt || 'image preview'}
      onMouseDown={handleBackdropMouseDown}
      onClick={handleBackdropClick}
    >
      <button
        type="button"
        className="lr-image-lightbox-close lr-image-lightbox-close--fixed"
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
        onMouseDown={stop}
        aria-label={t('chatx.lightbox.closePreviewAria')}
        title={t('chatx.lightbox.closeTitle')}
      >
        <X size={16} />
      </button>

      <div ref={stageRef} className="lr-image-lightbox-stage">
        <img
          src={src}
          alt={alt || caption || ''}
          draggable={false}
          className={`lr-image-lightbox-img lr-image-lightbox-img--zoomable${dragging ? ' is-dragging' : ''}`}
          style={{
            transform: `translate3d(${view.x}px, ${view.y}px, 0) scale(${view.scale})`,
          }}
          onLoad={handleImgLoad}
          onMouseDown={stop}
          onClick={stop}
          onPointerDown={handleImgPointerDown}
          onDoubleClick={handleImgDoubleClick}
        />
      </div>

      <div className="lr-image-lightbox-dock" onMouseDown={stop} onClick={stop}>
        {(caption || effectiveSubCaption) && (
          <div className="lr-image-lightbox-caption">
            {caption && <span className="lr-image-lightbox-caption-title">{caption}</span>}
            {effectiveSubCaption && <span className="lr-image-lightbox-caption-sub">{effectiveSubCaption}</span>}
          </div>
        )}
        <div className="lr-image-lightbox-toolbar" role="toolbar" aria-label={t('chatx.lightbox.zoomToolbarAria')}>
          <button
            type="button"
            className="lr-image-lightbox-tool-btn"
            onClick={() => zoomByFactorAtCenter(1 / LIGHTBOX_BUTTON_STEP)}
            disabled={view.scale <= LIGHTBOX_MIN_ZOOM}
            aria-label={t('chatx.lightbox.zoomOutAria')}
            title={t('chatx.lightbox.zoomOutTitle')}
          >
            <ZoomOut size={14} />
          </button>
          <button
            type="button"
            className="lr-image-lightbox-zoom-readout"
            onClick={resetView}
            title={t('chatx.lightbox.reset100Title')}
            aria-label={t('chatx.lightbox.currentZoomAria', { pct: zoomPercent })}
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className="lr-image-lightbox-tool-btn"
            onClick={() => zoomByFactorAtCenter(LIGHTBOX_BUTTON_STEP)}
            disabled={view.scale >= LIGHTBOX_MAX_ZOOM}
            aria-label={t('chatx.lightbox.zoomInAria')}
            title={t('chatx.lightbox.zoomInTitle')}
          >
            <ZoomIn size={14} />
          </button>
          <button
            type="button"
            className="lr-image-lightbox-tool-btn"
            onClick={resetView}
            disabled={!isModified}
            aria-label={t('chatx.lightbox.resetZoomAria')}
            title={t('chatx.lightbox.resetZoomTitle')}
          >
            <RotateCcw size={13} />
          </button>
        </div>
      </div>
    </div>
  )

  return createPortal(node, document.body)
}
