import { useEffect, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useI18n } from '../i18n'

interface VideoLightboxProps {
  src: string
  caption?: string
  subCaption?: string
  onClose: () => void
}

/**
 * 通用视频弹窗播放器（与 ImageLightbox 同构）：
 *  - 全屏暗背景蒙层，视频 contain 居中播放
 *  - 点击蒙层 / Esc / 右上角 X 关闭
 *  - 点击视频控件本身不关闭
 *  - 通过 React portal 挂到 document.body，规避祖先 stacking context
 */
export default function VideoLightbox({ src, caption, subCaption, onClose }: VideoLightboxProps) {
  const { t } = useI18n()
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [])

  const stop = (e: MouseEvent) => e.stopPropagation()

  const node = (
    <div
      className="lr-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={caption || 'video preview'}
      onClick={onClose}
    >
      <figure className="lr-image-lightbox-figure" onClick={stop}>
        <div className="lr-image-lightbox-img-wrap">
          <video
            src={src}
            controls
            autoPlay
            playsInline
            className="lr-image-lightbox-img lr-video-lightbox-video"
          />
          <button
            type="button"
            className="lr-image-lightbox-close"
            onClick={onClose}
            aria-label={t('chatx.lightbox.closePreviewAria')}
          >
            <X size={14} />
          </button>
        </div>
        {(caption || subCaption) && (
          <figcaption className="lr-image-lightbox-caption">
            {caption && <span className="lr-image-lightbox-caption-title">{caption}</span>}
            {subCaption && <span className="lr-image-lightbox-caption-sub">{subCaption}</span>}
          </figcaption>
        )}
      </figure>
    </div>
  )

  return createPortal(node, document.body)
}
