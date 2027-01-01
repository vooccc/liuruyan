import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, RotateCw, Sparkles } from 'lucide-react'
import { useUpdaterContext } from '../context/UpdaterContext'
import { useI18n } from '../i18n'
import { formatReleaseDate } from '../lib/updateFormat'
import { ReleaseNotes } from './ReleaseNotes'

export function TopBarUpdateBadge() {
  const { t } = useI18n()
  const { phase, updateAvailable, updateInfo, downloadProgress, openModal, showModal } = useUpdaterContext()
  const button = useRef<HTMLButtonElement>(null)
  const scroll = useRef<HTMLDivElement>(null)
  const tipId = useId()
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null)
  const visible = updateAvailable && !!updateInfo && !showModal

  useEffect(() => {
    if (!anchor) return
    const close = () => setAnchor(null)
    if (!visible) {
      close()
      return
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('keydown', escape)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('keydown', escape)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [anchor, visible])

  if (!updateAvailable || !updateInfo) return null

  const preview = () => {
    if (!button.current || showModal) return
    const { left, bottom } = button.current.getBoundingClientRect()
    setAnchor({ left, top: Math.floor(bottom) })
  }
  const busy = phase === 'downloading' || phase === 'verifying' || phase === 'installing'
  const ready = phase === 'ready'
  const labels: Partial<Record<typeof phase, string>> = {
    downloading: t('update.badge.downloading', { progress: downloadProgress }),
    verifying: t('update.badge.verifying'),
    installing: t('update.badge.installing'),
    ready: t('update.badge.ready'),
  }
  const label = labels[phase] ?? t('update.badge.available', { version: updateInfo.version })
  const variant = busy ? 'is-downloading' : ready ? 'is-ready' : 'is-available'

  return (
    <div className="update-peek-anchor" data-no-drag onMouseEnter={preview}
      onMouseLeave={() => setAnchor(null)}>
      <button
        ref={button}
        type="button"
        className={`top-bar-update-badge ${variant}`}
        onFocus={preview}
        onBlur={() => setAnchor(null)}
        onKeyDown={(event) => {
          if (!scroll.current) return
          const page = scroll.current.clientHeight
          const distance: Record<string, number> = { ArrowDown: 40, ArrowUp: -40, PageDown: page, PageUp: -page }
          if (typeof distance[event.key] === 'number') {
            event.preventDefault()
            scroll.current.scrollTop += distance[event.key]
          }
        }}
        onClick={(event) => {
          event.stopPropagation()
          setAnchor(null)
          openModal()
        }}
        aria-describedby={anchor && visible ? tipId : undefined}
        data-no-drag
      >
        {busy ? <Loader2 size={11} className="animate-spin" /> : ready ? <RotateCw size={11} /> : <Sparkles size={11} />}
        <span className="top-bar-update-text">{label}</span>
      </button>
      {anchor && visible && createPortal(
        <div
          className="update-peek-bridge"
          data-no-drag
          style={{ left: `clamp(12px, ${anchor.left}px, 100vw - 402px)`, top: anchor.top }}
          onMouseDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div className="update-peek" role="tooltip" id={tipId}>
            <div className="update-peek-heading">
              {t('update.badge.peekHeading')} <span>v{updateInfo.version}</span>
              {updateInfo.date && <time>{formatReleaseDate(updateInfo.date)}</time>}
            </div>
            <div className="update-peek-body" ref={scroll} key={updateInfo.version}
              style={{ maxHeight: `min(440px, 100dvh - ${anchor.top + 76}px)` }}>
              <ReleaseNotes notes={updateInfo.body || ''} />
            </div>
          </div>
        </div>, document.body
      )}
    </div>
  )
}

export default TopBarUpdateBadge
